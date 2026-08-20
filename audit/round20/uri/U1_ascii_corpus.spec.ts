// R20-6 — THE TEP-64 URI IS ASCII, AND IT STILL FITS EVERY LEGITIMATE NAME.
//
// R19/T2 measured 8 of the 40 bytes of a `🚀🌙` item's metadata URI at >= 0x80.
// TEP-64 §"Off-chain content layout" says the URI "is encoded as ASCII", and the
// individual content is IMMUTABLE per item — there is no edit op on any path for
// any principal — so a name minted with a raw UTF-8 URI has broken metadata on a
// strict reader forever.
//
// The fix is full percent-encoding, and the reason it was refused for nine rounds
// is arithmetic: `MAX_NAME_BYTES` is 111, encoding is 3 bytes for 1, and a cell
// holds 127 bytes. The old note in `uriSuffixCell` said so explicitly ("111 bytes
// percent-encoded is 2,664 bits against a 1,023-bit ceiling"). What it missed is
// that TEP-64's snake format is a REF CHAIN and `get_nft_content` already returns
// the individual content as a ref, so the ceiling is 3 cells, not 1.
//
// THE ACCEPTANCE CRITERION IS THE CORPUS, exactly as it was for R17-29's VS-16
// clauses and R17-4's binding: a URI rule that refuses one legitimate name puts
// an unmintable entry inside the frozen, policy-hashed table, which is strictly
// worse than the defect it closes. Every assertion below is driven against all
// 2,055 frozen units and a generated multi-unit spread, and the breakage count
// must be 0.
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'fs';
import { Cell } from '@ton/core';
import {
    deployStack, Stack, GRAM, nameCell, regNameHash, uriSuffixCell, sigUntil,
    signAttestationV2, ATT_PURPOSE, exitOf, MIN_AUCTION_START_BID,
} from '../../round18/registrar/_r18r';
import {
    encodeUriSuffix, decodeUriSuffix, uriSuffixBytes, uriSuffixCellFromBytes,
    URI_BYTES_PER_CELL, URI_MAX_CELLS, startAuctionBody,
} from '../../../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName } from '../../../wrappers/normalization';

const toStr = (e: string) =>
    String.fromCodePoint(...e.replace(/U\+/gi, '').split('-').map(h => parseInt(h, 16)));
const esc = (s: string) => [...s].map(c => 'U+' + c.codePointAt(0)!.toString(16)).join(' ');

let s: Stack;
let UNITS: string[] = [];
/** every canonical name this file drives: 2,055 singles + a multi-unit spread */
let CORPUS: { name: string; units: number }[] = [];

beforeAll(async () => {
    s = await deployStack({ fund: '900000' });
    const raw = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
    UNITS = [...raw.codepoints, ...raw.sequences].map(toStr);
    const seen = new Set<string>();
    const add = (n: string) => {
        const norm = normalizeEmojiName(n);
        if (!norm.ok || seen.has(norm.canonical)) return;
        seen.add(norm.canonical);
        CORPUS.push({ name: norm.canonical, units: norm.emojiCount });
    };
    for (const u of UNITS) add(u);
    // the multi-unit spread, same stride as R18-E2 so the two rounds are comparable
    for (let len = 2; len <= 7; len++)
        for (let start = 0; start < UNITS.length; start += 97) {
            const parts: string[] = [];
            for (let k = 0; k < len; k++) parts.push(UNITS[(start + k * 313) % UNITS.length]);
            add(parts.join(''));
        }
    // and the measured worst cases, named explicitly so they can never stride away
    add('\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'
      + '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'
      + '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}');   // 84 raw -> 252 enc
    add('#️⃣'.repeat(7));                                          // the `#` expansion
    add('\u{1F680}'.repeat(7));                                              // the ordinary shape
});

/** What the contract's `checkContentBindsName` recomputes, transcribed. */
function contractEncoding(name: string): Buffer {
    const out: number[] = [];
    const hex = (v: number) => (v < 10 ? 0x30 + v : 0x41 + v - 10);
    for (const b of Buffer.from(name, 'utf-8')) {
        if (b === 0x23 || b === 0x3f || b >= 0x80) out.push(0x25, hex(b >> 4), hex(b & 0xf));
        else out.push(b);
    }
    return Buffer.from(out);
}

function cellChain(c: Cell): Cell[] {
    const out: Cell[] = [];
    let cur: Cell | null = c;
    while (cur) {
        out.push(cur);
        const sl = cur.beginParse();
        sl.loadBuffer(sl.remainingBits / 8);
        cur = sl.remainingRefs > 0 ? sl.loadRef() : null;
    }
    return out;
}

describe('U1 — the encoder', () => {
    it('CORPUS: every suffix is pure ASCII', () => {
        const bad: string[] = [];
        for (const { name } of CORPUS) {
            for (const b of encodeUriSuffix(name)) if (b >= 0x80) { bad.push(esc(name)); break; }
        }
        console.log(`\n  ${CORPUS.length} canonical names (2,055 frozen units + multi-unit spread)`);
        expect(bad, `${bad.length} names still carry a byte >= 0x80`).toEqual([]);
    });

    it('CORPUS: every suffix round-trips through decodeUriSuffix', () => {
        const broken: string[] = [];
        for (const { name } of CORPUS) {
            const back = decodeUriSuffix(encodeUriSuffix(name).toString('ascii'));
            if (back !== name) broken.push(`${esc(name)} -> ${esc(back)}`);
        }
        expect(broken, `${broken.length} names do not round-trip`).toEqual([]);
    });

    it('CORPUS: the wrapper and the on-chain recompute agree byte for byte', () => {
        const mismatched: string[] = [];
        for (const { name } of CORPUS) {
            if (!encodeUriSuffix(name).equals(contractEncoding(name))) mismatched.push(esc(name));
        }
        expect(mismatched, `${mismatched.length} names where the two encoders differ`).toEqual([]);
    });

    it('CORPUS: the snake chain round-trips and never exceeds URI_MAX_CELLS', () => {
        const over: string[] = [];
        const broken: string[] = [];
        const byCells = [0, 0, 0, 0, 0];
        let worst = { name: '', raw: 0, enc: 0, cells: 0 };
        for (const { name } of CORPUS) {
            const enc = encodeUriSuffix(name);
            const cell = uriSuffixCell(name);
            const chain = cellChain(cell);
            byCells[chain.length] += 1;
            if (chain.length > URI_MAX_CELLS) over.push(`${esc(name)} (${chain.length} cells)`);
            if (!uriSuffixBytes(cell).equals(enc)) broken.push(esc(name));
            // every cell byte-aligned, and every non-terminal cell FULL — the
            // canonical shape checkUriSuffix pins so one name has one content cell
            for (let i = 0; i < chain.length; i++) {
                const sl = chain[i].beginParse();
                if (sl.remainingBits % 8 !== 0) broken.push(`${esc(name)} ragged cell ${i}`);
                if (i < chain.length - 1 && sl.remainingBits !== URI_BYTES_PER_CELL * 8)
                    broken.push(`${esc(name)} non-terminal cell ${i} is ${sl.remainingBits} bits`);
            }
            if (enc.length > worst.enc) {
                worst = { name, raw: Buffer.byteLength(name, 'utf8'), enc: enc.length, cells: chain.length };
            }
        }
        console.log(`  cells per suffix: 1 -> ${byCells[1]}   2 -> ${byCells[2]}   3 -> ${byCells[3]}`);
        console.log(`  worst name: ${esc(worst.name)}`);
        console.log(`    ${worst.raw} raw bytes -> ${worst.enc} encoded -> ${worst.cells} cells `
                  + `(ceiling ${URI_BYTES_PER_CELL * URI_MAX_CELLS} bytes / ${URI_MAX_CELLS} cells)`);
        expect(over, 'names over the 3-cell ceiling').toEqual([]);
        expect(broken, 'names whose chain does not round-trip or is mis-shaped').toEqual([]);
    });

    it('the theoretical ceiling — MAX_NAME_BYTES fully encoded — still fits', () => {
        // 111 raw bytes with every byte >= 0x80 is 333 encoded, the largest the
        // namespace can ever produce. Built synthetically because no real name
        // reaches it (the corpus tops out at 252).
        const bytes = Buffer.alloc(111 * 3);
        for (let i = 0; i < 111; i++) bytes.write('%C3', i * 3, 'ascii');
        const chain = cellChain(uriSuffixCellFromBytes(bytes));
        console.log(`  MAX_NAME_BYTES(111) fully encoded = ${bytes.length} bytes -> ${chain.length} cells`);
        expect(chain.length).toBeLessThanOrEqual(URI_MAX_CELLS);
        expect(uriSuffixBytes(uriSuffixCellFromBytes(bytes)).equals(bytes)).toBe(true);
        // one byte more than the chain can hold is a THROW in the wrapper, not a
        // silently truncated URI baked into an item
        expect(() => uriSuffixCellFromBytes(Buffer.alloc(URI_BYTES_PER_CELL * URI_MAX_CELLS + 1)))
            .toThrow(/ceiling/);
    });
});

describe('U2 — the on-chain oracle and the on-chain binding', () => {
    /** the published pre-payment oracle: same walk Reveal runs, minus the payment */
    async function check(name: string, units: number): Promise<number> {
        try {
            const r = await s.bc.runGetMethod(s.registrar, 'checkName',
                [{ type: 'cell', cell: nameCell(name) } as any,
                 { type: 'int', value: BigInt(units) } as any]);
            return r.exitCode;
        } catch (e: any) {
            const m = /exit_code: (-?\d+)/.exec(e.message ?? '');
            return e.exitCode ?? (m ? +m[1] : -999);
        }
    }

    it('CORPUS: checkName still accepts every legitimate name at the 3-cell ceiling', async () => {
        // R11-4's purpose, re-verified after the ceiling moved 1023 -> 3048 bits:
        // a name whose suffix cannot be BUILT must be refused BEFORE the user pays
        // for a Commit whose Reveal can never be constructed. Under the old
        // one-cell ceiling, full encoding would have refused every name over 42
        // raw bytes — including any two tag-sequence flags.
        const rejected: { name: string; exit: number }[] = [];
        for (const { name, units } of CORPUS) {
            const exit = await check(name, units);
            if (exit !== 0) rejected.push({ name: esc(name), exit });
        }
        expect(rejected, `${rejected.length}/${CORPUS.length} names refused by the oracle`).toEqual([]);
    }, 1_800_000);

    /**
     * StartAuction is the cheapest on-chain path that runs BOTH halves of the
     * issuance floor — `assertCanonicalName` and `assertUriSuffix`, i.e.
     * `checkUriSuffix` (the byte filter and the chain walk) AND
     * `checkContentBindsName` (the byte-for-byte recompute) — in ONE message,
     * with no commit/reveal round trip and no item deploy. It is an admin path,
     * so a refusal throws rather than refunding, which is what we want to see.
     */
    async function startAuction(name: string, units: number) {
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const until = sigUntil(s.bc);
        const sig = signAttestationV2(h, units, content, s.signer.secretKey, until,
                                      s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
        return s.admin.send({
            to: s.registrar, value: GRAM('1'),
            body: startAuctionBody({ nameHash: h, emojiCount: units, numYears: 1,
                startBid: MIN_AUCTION_START_BID, duration: 86400, sigValidUntil: until,
                name, content, signature: sig }),
        });
    }

    it('CORPUS: the on-chain binding accepts the shipping encoder for every legitimate name', async () => {
        // Every CORPUS entry is a distinct canonical name, so every nameHash is
        // distinct and every lot is independent. The hash cannot be perturbed to
        // make them so: `assertCanonicalName` runs FIRST and binds
        // sha256(rawName) == nameHash (439), which is the guard that makes
        // `checkContentBindsName` mean anything at all.
        const refused: { name: string; exit: number | undefined }[] = [];
        for (const { name, units } of CORPUS) {
            const r = await startAuction(name, units);
            const e = exitOf(r, s.registrar);
            if (e !== 0) refused.push({ name: esc(name), exit: e });
        }
        console.log(`  ${CORPUS.length} names through StartAuction on chain: `
                  + `${CORPUS.length - refused.length} bound, ${refused.length} refused`);
        expect(refused, `${refused.length} legitimate names the on-chain binding refuses`).toEqual([]);
    }, 1_800_000);

    it('the RAW UTF-8 suffix — what shipped before R20-6 — is now unrepresentable', async () => {
        // The old encoder, verbatim: only `#` and `?` expanded.
        const name = '\u{1F680}\u{1F319}';
        const old: number[] = [];
        for (const b of Buffer.from(name, 'utf-8')) {
            if (b === 0x23 || b === 0x3f) old.push(0x25, 0x32, 0x33); else old.push(b);
        }
        const r = await (async () => {
            const h = regNameHash(name);
            const content = uriSuffixCellFromBytes(Buffer.from(old));
            const until = sigUntil(s.bc);
            const sig = signAttestationV2(h, 2, content, s.signer.secretKey, until,
                                          s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
            return s.admin.send({
                to: s.registrar, value: GRAM('1'),
                body: startAuctionBody({ nameHash: h, emojiCount: 2, numYears: 1,
                    startBid: MIN_AUCTION_START_BID, duration: 86400, sigValidUntil: until,
                    name, content, signature: sig }),
            });
        })();
        // 472 ERR_CONTENT_NOT_BOUND. R20-6b took the per-byte filter off the
        // bound paths — it walked the same tripled bytes the binding walks and
        // measured 263,144 gas, a quarter of basechain's limit — so a raw-UTF-8
        // suffix is now refused as "not the encoding of this name", which it
        // also is. SHAPE failures are still 460; see `checkUriShape`.
        expect(exitOf(r, s.registrar)).toBe(472);
        console.log('  a raw-UTF-8 suffix (the pre-R20-6 shipping shape) -> exit 472 ERR_CONTENT_NOT_BOUND');
    });

    it('a chain that breaks early is refused, so one name has exactly one content cell', async () => {
        // Same decoded URI, different shape: split the suffix after 8 bytes
        // instead of filling the first cell. Without the full-cell rule this
        // would be a second, equally valid content cell for the same name — a
        // different cell hash on an immutable field, i.e. two "canonical" URIs.
        const name = '\u{1F984}\u{1F438}\u{1F98A}';
        const enc = encodeUriSuffix(name);
        expect(enc.length).toBeLessThanOrEqual(URI_BYTES_PER_CELL);   // fits one cell honestly
        const split = (() => {
            const tail = enc.subarray(8);
            const t = uriSuffixCellFromBytes(tail);
            const { beginCell } = require('@ton/core');
            return beginCell().storeBuffer(enc.subarray(0, 8)).storeRef(t).endCell() as Cell;
        })();
        expect(uriSuffixBytes(split).equals(enc)).toBe(true);         // same bytes
        const h = regNameHash(name);
        const until = sigUntil(s.bc);
        const sig = signAttestationV2(h, 3, split, s.signer.secretKey, until,
                                      s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
        const r = await s.admin.send({
            to: s.registrar, value: GRAM('1'),
            body: startAuctionBody({ nameHash: h, emojiCount: 3, numYears: 1,
                startBid: MIN_AUCTION_START_BID, duration: 86400, sigValidUntil: until,
                name, content: split, signature: sig }),
        });
        expect(exitOf(r, s.registrar)).toBe(460);
        console.log('  a short-split chain carrying identical bytes -> exit 460; the shape is canonical');
        console.log('  (460 and not 472: this IS the right bytes — it is the SHAPE that is refused,');
        console.log('   which is exactly the split R20-6b made between the two codes)');
    });
});
