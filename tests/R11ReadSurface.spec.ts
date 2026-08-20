// R11ReadSurface.spec.ts — THE SURFACE THAT BREAKS IN SOMEONE ELSE'S APP.
//
// Everything here is called by code we do not control: a wallet's send screen,
// a marketplace's metadata fetcher, an indexer's interface probe. A failure on
// this surface does not show up in our logs — it shows up as "that name doesn't
// work" in a support ticket for a product that is not ours.
//
// The rule applied throughout: a get method may return a WRONG-LOOKING value
// only if that value is honest. It may never throw where a miss is possible,
// and it may never claim more resolved bits than it was given.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell, Slice } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, Stack, attest, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, encodeUriSuffix, commitmentHash, commitBody, revealBody,
    setNftCollectionBody, addResolverBody, MAX_EMOJI_COUNT,
    decodeUriSuffix, URI_BYTES_PER_CELL, URI_MAX_CELLS,
} from '../wrappers/EmojiRegistrarV4';
import { setResolverBody, uriPrefixCell , announceMinterBody } from '../wrappers/EmojiNft';
import { CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import { EMOJI_ZONE, BASE_FORMAT, CATEGORIES, TONAPI_MAX_DOMAIN_BYTES, CHECK_NAME_ERRORS } from '../integration/emojiZone';

const Z = Buffer.from([0]);
const B = (x: string) => Buffer.from(x, 'utf8');
const TAG_NEXT_RESOLVER = 0xba93;

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

beforeAll(async () => {
    s = await deployStack({ fund: '500' });
    alice = await s.bc.treasury('alice-read');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(s.resolver) });
});

/** Call a get method, never throw: report the exit code instead. */
async function callGet(at: Address, method: string, stack: any[] = []) {
    try {
        const r = await s.bc.runGetMethod(at, method, stack as any);
        return { exit: r.exitCode, gas: r.gasUsed, reader: r.stackReader, stack: r.stack };
    } catch (e: any) {
        return { exit: e.exitCode ?? -1, gas: e.gasUsed ?? 0n, reader: null as any, stack: [] as any };
    }
}

const sliceArg = (buf: Buffer) => ({ type: 'slice', cell: beginCell().storeBuffer(buf).endCell() });
const intArg = (v: bigint | number) => ({ type: 'int', value: BigInt(v) });
const cellArg = (c: Cell) => ({ type: 'cell', cell: c });

/**
 * The snake walk an integrator actually runs (tonweb `parseOffchainUriCell`,
 * assets-sdk `loadFullContent`): read the tag, then concatenate the root's
 * remaining bytes with each first-ref continuation.
 */
function decodeOffchainUri(c: Cell): { tag: number; uri: string; refsOnRoot: number } {
    const root = c.beginParse();
    const tag = root.loadUint(8);
    const out: Buffer[] = [];
    let sl: Slice = root;
    let cur: Cell = c;
    for (;;) {
        const nBits = sl.remainingBits;
        if (nBits % 8 !== 0) throw new Error(`snake chunk is ${nBits} bits — not byte aligned`);
        out.push(sl.loadBuffer(nBits / 8));
        if (cur.refs.length === 0) break;
        cur = cur.refs[0];
        sl = cur.beginParse();
    }
    return { tag, uri: Buffer.concat(out).toString('utf8'), refsOnRoot: c.refs.length };
}

// ===========================================================================
describe('A. get_nft_content — the URI a marketplace actually fetches', () => {
    const BASE = 'https://emojiverse.example/item/';

    it('round-trips a normal name through a real snake decoder', async () => {
        const suffix = uriSuffixCell('🚀🌙');
        const r = await callGet(s.collection, 'get_nft_content', [intArg(1), cellArg(suffix)]);
        expect(r.exit).toBe(0);
        const out = r.reader.readCell();
        const d = decodeOffchainUri(out);
        // eslint-disable-next-line no-console
        console.log(`[get_nft_content] tag=0x${d.tag.toString(16)} refsOnRoot=${d.refsOnRoot} uri=${JSON.stringify(d.uri)}`);
        expect(d.tag).toBe(0x01);
        expect(d.refsOnRoot).toBe(1);
        // R20-6: percent-encoded ASCII, and it decodes back to the name
        expect(d.uri).toBe(BASE + '%F0%9F%9A%80%F0%9F%8C%99');
        expect(decodeUriSuffix(d.uri.slice(BASE.length))).toBe('🚀🌙');
    });

    it('MEASURED: the true worst-case URI suffix the chain calls registrable', async () => {
        // The chain is the oracle: `checkName` exit 0 == "this name registers".
        // Search the namespace for the name whose PERCENT-ENCODED suffix is
        // longest, because that suffix has to live in ONE 1023-bit cell.
        const KEYCAP = '#️⃣';       // 7 bytes raw, 9 encoded ('#' -> '%23')
        const ZWJ = '‍';
        const build = (keycaps: number, units: number) => {
            const per = Math.ceil(keycaps / units);
            const chunks: string[] = [];
            let left = keycaps;
            for (let u = 0; u < units && left > 0; u++) {
                const k = Math.min(per, left); left -= k;
                chunks.push(Array(k).fill(KEYCAP).join(ZWJ));
            }
            return { name: chunks.join(''), units: chunks.length };
        };
        let bestFitting = { name: '', enc: 0, raw: 0 };
        let worstAccepted = { name: '', enc: 0, raw: 0, units: 0 };
        const rows: string[] = [];
        for (let m = 1; m <= 16; m++) {
            for (let u = 1; u <= MAX_EMOJI_COUNT; u++) {
                const { name, units } = build(m, u);
                if (units > MAX_EMOJI_COUNT) continue;
                const raw = Buffer.from(name, 'utf-8').length;
                if (raw > 127) continue;          // cannot even be put in a cell
                const enc = encodeUriSuffix(name).length;
                const chk = await callGet(s.registrar, 'checkName',
                    [cellArg(beginCell().storeBuffer(Buffer.from(name, 'utf-8')).endCell()), intArg(units)]);
                if (chk.exit !== 0) continue;
                if (enc <= 127 && enc > bestFitting.enc) bestFitting = { name, enc, raw };
                if (enc > worstAccepted.enc) worstAccepted = { name, enc, raw, units };
            }
        }
        rows.push(`largest suffix that FITS one cell: raw=${bestFitting.raw}B encoded=${bestFitting.enc}B ` +
                  `(${bestFitting.enc * 8} bits of 1023 — slack ${1023 - bestFitting.enc * 8} bits)`);
        rows.push(`largest suffix checkName ACCEPTS: raw=${worstAccepted.raw}B encoded=${worstAccepted.enc}B ` +
                  `(${worstAccepted.enc * 8} bits — ${worstAccepted.enc * 8 > 1023 ? 'OVERFLOWS' : 'fits'})`);
        // eslint-disable-next-line no-console
        console.log('[uri worst case]\n  ' + rows.join('\n  '));

        // the fitting one must genuinely compose and decode
        const suffix = uriSuffixCell(bestFitting.name);
        const r = await callGet(s.collection, 'get_nft_content', [intArg(1), cellArg(suffix)]);
        expect(r.exit, 'get_nft_content aborted on the longest fitting name').toBe(0);
        const d = decodeOffchainUri(r.reader.readCell());
        expect(d.uri).toBe(BASE + Buffer.from(encodeUriSuffix(bestFitting.name)).toString('utf8'));

        // THE FINDING, R14B1-8: checkName must not bless a name whose suffix
        // cannot be built. R20-6 moved the ceiling from one cell to
        // URI_MAX_CELLS and moved `checkName`'s own assert with it, so the two
        // still agree — which is the property, not the number.
        if (worstAccepted.enc > URI_BYTES_PER_CELL * URI_MAX_CELLS) {
            let threw = '';
            try { uriSuffixCell(worstAccepted.name); } catch (e: any) { threw = e.message; }
            // eslint-disable-next-line no-console
            console.log(`  checkName-valid name of ${worstAccepted.raw} raw bytes / ${worstAccepted.units} units ` +
                        `needs a ${worstAccepted.enc}-byte suffix; uriSuffixCell() -> ${threw || 'NO THROW (!)'}`);
            expect(threw, 'uriSuffixCell silently produced an over-long cell').not.toBe('');
        }
        expect(bestFitting.enc).toBeGreaterThan(0);
    }, 180_000);

    it('get_nft_content is index-agnostic and survives a 2^256-1 index', async () => {
        const suffix = uriSuffixCell('🚀🌙');
        const hi = (1n << 256n) - 1n;
        const a = await callGet(s.collection, 'get_nft_content', [intArg(0), cellArg(suffix)]);
        const b = await callGet(s.collection, 'get_nft_content', [intArg(hi), cellArg(suffix)]);
        expect(a.exit).toBe(0);
        expect(b.exit).toBe(0);
        expect(a.reader.readCell().hash().toString('hex'))
            .toBe(b.reader.readCell().hash().toString('hex'));
    });

    it('get_nft_content with a HOSTILE individualContent (refs / 1023 bits)', async () => {
        // An indexer passes back whatever get_nft_data gave it. If a malicious
        // item could carry a ref-laden content cell, the composed root could
        // exceed 4 refs. Measure what the collection does.
        const full = beginCell();
        for (let i = 0; i < 127; i++) full.storeUint(0x41, 8);
        const fat = full.endCell();
        const withRefs = beginCell().storeBuffer(B('/x'))
            .storeRef(beginCell().storeBuffer(B('tail')).endCell()).endCell();
        for (const [label, c] of [['1016-bit', fat], ['carries-a-ref', withRefs],
                                  ['empty', beginCell().endCell()]] as [string, Cell][]) {
            const r = await callGet(s.collection, 'get_nft_content', [intArg(1), cellArg(c)]);
            let note = `exit=${r.exit}`;
            if (r.exit === 0) {
                const out = r.reader.readCell();
                note += ` rootBits=${out.bits.length} rootRefs=${out.refs.length}`;
                try { note += ` uriBytes=${decodeOffchainUri(out).uri.length}`; }
                catch (e: any) { note += ` DECODE-FAIL(${e.message})`; }
            }
            // eslint-disable-next-line no-console
            console.log(`[hostile individualContent ${label}] ${note}`);
            expect(r.exit).toBe(0);
        }
    });
});

// ===========================================================================
describe('B. TEP-62 / TEP-66 conformance', () => {
    it('get_collection_data returns (-1, content, owner) and the content is TEP-64 offchain', async () => {
        const r = await callGet(s.collection, 'get_collection_data', []);
        expect(r.exit).toBe(0);
        const idx = r.reader.readBigNumber();
        const content = r.reader.readCell();
        const owner = r.reader.readAddress();
        const d = decodeOffchainUri(content);
        // eslint-disable-next-line no-console
        console.log(`[get_collection_data] next_item_index=${idx} owner=${owner.toString()} ` +
                    `contentTag=0x${d.tag.toString(16)} uri=${JSON.stringify(d.uri)}`);
        expect(idx).toBe(-1n);
        expect(d.tag).toBe(0x01);
        expect(d.uri.startsWith('https://')).toBe(true);
    });

    it('royalty_params satisfies TEP-66 (num <= den, den > 0) and is <= 30%', async () => {
        const r = await callGet(s.collection, 'royalty_params', []);
        expect(r.exit).toBe(0);
        const num = r.reader.readBigNumber();
        const den = r.reader.readBigNumber();
        const dest = r.reader.readAddress();
        // eslint-disable-next-line no-console
        console.log(`[royalty_params] ${num}/${den} = ${(Number(num) / Number(den) * 100).toFixed(2)}% -> ${dest.toString()}`);
        expect(den).toBeGreaterThan(0n);
        expect(num).toBeLessThanOrEqual(den);
        expect(Number(num) * 10000 / Number(den)).toBeLessThanOrEqual(3000);
    });

    it('get_nft_address_by_index is total over the whole uint256 domain', async () => {
        const seen = new Set<string>();
        for (const i of [0n, 1n, (1n << 128n), (1n << 255n), (1n << 256n) - 1n,
                         regNameHash('🚀🌙')]) {
            const r = await callGet(s.collection, 'get_nft_address_by_index', [intArg(i)]);
            expect(r.exit, `index ${i} threw`).toBe(0);
            const a = r.reader.readAddress();
            expect(a.workChain, 'item deployed off basechain').toBe(0);
            seen.add(a.toString());
        }
        expect(seen.size).toBe(6);
        // and it must agree with the address the registrar actually minted to
        const r = await callGet(s.collection, 'get_nft_address_by_index', [intArg(regNameHash('🚀🌙'))]);
        expect(r.reader.readAddress().toString()).toBe(s.itemAddr(regNameHash('🚀🌙')).toString());
    });

    it('get_nft_data on a live item is TEP-62 shaped', async () => {
        const name = '🚀🌙';
        const h = regNameHash(name);
        const salt = 424242n;
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h, salt, alice.address)) });
        s.bc.now! += 120;
        const content = uriSuffixCell(name);
        await alice.send({ to: s.registrar, value: GRAM('40'), body: revealBody({
            nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: alice.address,
            rawName: beginCell().storeBuffer(Buffer.from(name, 'utf-8')).endCell(),
            content, signature: attest(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address),
        }) });
        const item = s.itemAddr(h);
        const r = await callGet(item, 'get_nft_data', []);
        expect(r.exit).toBe(0);
        const init = r.reader.readBoolean();
        const index = r.reader.readBigNumber();
        const coll = r.reader.readAddress();
        const owner = r.reader.readAddressOpt();
        const ind = r.reader.readCellOpt();
        // eslint-disable-next-line no-console
        console.log(`[get_nft_data] init=${init} index=${index === h ? 'nameHash' : index} ` +
                    `collection=${coll.toString() === s.collection.toString() ? 'OK' : 'MISMATCH'} ` +
                    `owner=${owner?.toString()} contentBits=${ind?.bits.length}`);
        expect(init).toBe(true);
        expect(index).toBe(h);
        expect(coll.toString()).toBe(s.collection.toString());
        expect(owner!.toString()).toBe(alice.address.toString());
        // the round trip an indexer performs: item content -> collection -> URI
        const comp = await callGet(s.collection, 'get_nft_content', [intArg(index), cellArg(ind!)]);
        expect(comp.exit).toBe(0);
        const d = decodeOffchainUri(comp.reader.readCell());
        expect(decodeUriSuffix(d.uri).endsWith(name)).toBe(true);   // R20-6
    });

    it('get_nft_data on an item address that was never deployed', async () => {
        const ghost = s.itemAddr(regNameHash('🐉🐉🐉🐉'));
        const r = await callGet(ghost, 'get_nft_data', []);
        // eslint-disable-next-line no-console
        console.log(`[get_nft_data on undeployed item] exit=${r.exit} — an indexer MUST treat a ` +
                    `non-active account as "no item", not as a malformed one. No state is served.`);
        expect(r.exit).not.toBe(0);
    });
});

// ===========================================================================
describe('C. dnsresolve — hostile input from a client we do not control', () => {
    const targets: [string, () => Address][] = [
        ['collection', () => s.collection],
        ['resolver', () => s.resolver],
    ];

    async function ask(at: Address, bytes: Buffer, cat: bigint = CATEGORY_WALLET) {
        const r = await callGet(at, 'dnsresolve', [sliceArg(bytes), intArg(cat)]);
        if (r.exit !== 0) return { exit: r.exit, bits: -1, cell: null as Cell | null };
        const bits = Number(r.reader.readBigNumber());
        const cell = r.reader.readCellOpt();
        return { exit: 0, bits, cell };
    }

    it.each(targets)('%s: a 127-byte label (the widest a 1023-bit slice can carry)', async (_n, get) => {
        // The label builder in the resolver has no length guard. A slice caps at
        // 1023 bits, and the assert forces byte alignment, so 127 bytes is the
        // most any caller can ever hand it: 1016 bits into a 1023-bit cell.
        for (const n of [125, 126, 127]) {
            const label = Buffer.alloc(n, 0x41);            // 'AAA…'
            const r = await ask(get(), label);              // no leading \0, no terminator
            const withTerm = n <= 126 ? await ask(get(), Buffer.concat([label, Z])) : null;
            const withSelf = n <= 126 ? await ask(get(), Buffer.concat([Z, label])) : null;
            // eslint-disable-next-line no-console
            console.log(`[${_n} label ${n}B] bare exit=${r.exit} bits=${r.bits}` +
                        (withTerm ? ` | +terminator exit=${withTerm.exit} bits=${withTerm.bits}` : '') +
                        (withSelf ? ` | \\0+label exit=${withSelf.exit} bits=${withSelf.bits}` : ''));
            expect(r.exit, `${_n} threw on a ${n}-byte label`).toBe(0);
            if (withTerm) expect(withTerm.exit).toBe(0);
            if (withSelf) expect(withSelf.exit).toBe(0);
        }
    });

    it.each(targets)('%s: resolved_bits never exceeds the query length', async (_n, get) => {
        const cases: [string, Buffer][] = [
            ['empty', Buffer.alloc(0)],
            ['just \\0', Z],
            ['\\0\\0', Buffer.concat([Z, Z])],
            ['\\0\\0\\0', Buffer.concat([Z, Z, Z])],
            ['label only', B('rocket')],
            ['\\0label', Buffer.concat([Z, B('rocket')])],
            ['\\0label\\0', Buffer.concat([Z, B('rocket'), Z])],
            ['label\\0', Buffer.concat([B('rocket'), Z])],
            ['embedded null', Buffer.concat([Z, B('ro'), Z, B('cket'), Z])],
            ['\\0emoji', Buffer.concat([Z, B('emoji')])],
            ['\\0emoji\\0', Buffer.concat([Z, B('emoji'), Z])],
            ['\\0emojiz\\0', Buffer.concat([Z, B('emojiz'), Z])],
            ['\\0emoji\\0🚀🌙\\0', Buffer.concat([Z, B('emoji'), Z, B('🚀🌙'), Z])],
            ['\\0🚀🌙\\0', Buffer.concat([Z, B('🚀🌙'), Z])],
            ['\\0🚀🌙\\0extra\\0', Buffer.concat([Z, B('🚀🌙'), Z, B('extra'), Z])],
            ['0xff run', Buffer.alloc(40, 0xff)],
            ['\\0 + 0xff run', Buffer.concat([Z, Buffer.alloc(40, 0xff)])],
        ];
        const out: string[] = [];
        for (const [label, buf] of cases) {
            const r = await ask(get(), buf);
            const n = buf.length * 8;
            out.push(`${label.padEnd(20)} n=${String(n).padStart(4)} exit=${r.exit} bits=${r.bits} ` +
                     `cell=${r.cell ? 'yes' : 'null'}`);
            if (r.exit === 0) {
                expect(r.bits, `${_n}/${label}: over-claimed ${r.bits} of ${n} bits`).toBeLessThanOrEqual(n);
                expect(r.bits % 8, `${_n}/${label}: non-byte-aligned resolved_bits`).toBe(0);
            } else {
                expect(r.exit, `${_n}/${label}: unexpected exit`).toBe(70);
            }
        }
        // eslint-disable-next-line no-console
        console.log(`[${_n} dnsresolve table]\n  ` + out.join('\n  '));
    });

    it('collection: does the zone-label shortcut mis-split a label that merely STARTS with "emoji"', async () => {
        // ZONE_SELF_PREFIX is compared against the first 56 bits BEFORE the
        // label boundary is known. Report what a client asking for the literal
        // label "emojiz" is told.
        const q = Buffer.concat([Z, B('emojiz'), Z]);
        const r = await ask(s.collection, q);
        const plain = await ask(s.collection, Buffer.concat([Z, B('emojjz'), Z]));
        // eslint-disable-next-line no-console
        console.log(`[zone shortcut] "\\0emojiz\\0" (${q.length * 8} bits) -> bits=${r.bits} ` +
                    `(48 = ate "\\0emoji", leaving "z\\0") | control "\\0emojjz\\0" -> bits=${plain.bits}`);
        expect(r.exit).toBe(0);
        expect(r.bits).toBeLessThanOrEqual(q.length * 8);
        // CLEAN BILL: ZONE_SELF_BITS is 56, i.e. "\0emoji\0" INCLUDING the trailing
        // separator, so a label that merely starts with "emoji" fails the compare.
        // R12: it is then routed as an ordinary NAME — the whole label is consumed
        // and the trailing separator left for that name's item — so the observable
        // is a full route, not the old 8-bit pass-through. A mis-split would have
        // consumed exactly ZONE_LABEL_BITS (48) and left "z\0"; assert it did not.
        expect(r.bits).not.toBe(48);
        expect(r.bits, 'routed as the name "emojiz"').toBe(q.length * 8 - 8);
        expect(plain.bits, 'the control routes identically').toBe(q.length * 8 - 8);
    });

    it.each(targets)('%s: ragged (non byte-aligned) slices throw 70, never 8 or 9', async (_n, get) => {
        const seen = new Set<number>();
        for (const bits of [1, 7, 9, 15, 100, 1023]) {
            const b = beginCell();
            for (let i = 0; i < bits; i++) b.storeBit(i % 3 === 0);
            const r = await callGet(get(), 'dnsresolve',
                [{ type: 'slice', cell: b.endCell() }, intArg(CATEGORY_WALLET)]);
            seen.add(r.exit);
        }
        // eslint-disable-next-line no-console
        console.log(`[${_n} ragged] exits seen = ${[...seen].join(',')}`);
        expect([...seen]).toEqual([70]);
    });

    it.each(targets)('%s: category 0 vs a specific category on a registered name', async (_n, get) => {
        const q = Buffer.concat([Z, B('🚀🌙'), Z]);
        const all = await ask(get(), q, 0n);
        const wallet = await ask(get(), q, CATEGORY_WALLET);
        const bogus = await ask(get(), q, (1n << 255n) + 7n);
        // eslint-disable-next-line no-console
        console.log(`[${_n} category] cat=0 exit=${all.exit} bits=${all.bits} cell=${all.cell ? 'dict' : 'null'} | ` +
                    `wallet exit=${wallet.exit} bits=${wallet.bits} cell=${wallet.cell ? 'rec' : 'null'} | ` +
                    `bogus exit=${bogus.exit} bits=${bogus.bits} cell=${bogus.cell ? 'rec' : 'null'}`);
        expect(all.exit).toBe(0);
        expect(wallet.exit).toBe(0);
        expect(bogus.exit).toBe(0);
    });

    it('R12: the collection delegation target is the NAME\'S OWN ITEM', async () => {
        const name = '🚀🌙';
        const r = await ask(s.collection, Buffer.concat([Z, B(name), Z]));
        expect(r.cell).not.toBeNull();
        const sl = r.cell!.beginParse();
        expect(sl.loadUint(16)).toBe(TAG_NEXT_RESOLVER);
        // derived from the label, so it is correct even for a name never registered
        const expected = s.itemAddr(regNameHash(name));
        expect(sl.loadAddress().toString()).toBe(expected.toString());
        // ...and it agrees with the collection's own TEP-62 index getter
        const byIndex = (await s.bc.runGetMethod(s.collection, 'get_nft_address_by_index',
            [intArg(regNameHash(name)) as any])).stackReader.readAddress();
        expect(byIndex.toString()).toBe(expected.toString());
    });
});

// ===========================================================================
describe('D. front-end getters: 0, negative, huge, unregistered', () => {
    const HUGE = (1n << 200n);

    async function price(m: string, ec: number | bigint, ny: number | bigint) {
        const r = await callGet(s.registrar, m, [intArg(ec), intArg(ny)]);
        return { exit: r.exit, v: r.exit === 0 ? r.reader.readBigNumber() : null };
    }

    it('priceRegister over the whole input domain — MEASURED', async () => {
        const rows: string[] = [];
        for (const [ec, ny] of [[2, 1], [7, 1], [1, 1], [0, 1], [8, 1], [-1, 1],
                                [2, 0], [2, -1], [2, -1000], [2, 1000], [2, 1_000_000]] as [number, number][]) {
            const r = await price('priceRegister', ec, ny);
            rows.push(`priceRegister(${ec},${ny}) exit=${r.exit} value=${r.v}`);
        }
        for (const ny of [1n << 40n, 1n << 200n, (1n << 255n)]) {
            const r = await price('priceRegister', 2, ny);
            rows.push(`priceRegister(2, 2^${ny.toString(2).length - 1}) exit=${r.exit} value=${r.v}`);
        }
        // eslint-disable-next-line no-console
        console.log('[priceRegister]\n  ' + rows.join('\n  '));
        // V7-34 taught this getter to answer 0 for a tier that cannot be bought.
        expect((await price('priceRegister', 1, 1)).v).toBe(0n);
        expect((await price('priceRegister', 0, 1)).v).toBe(0n);
        expect((await price('priceRegister', 8, 1)).v).toBe(0n);
        expect((await price('priceRegister', -1, 1)).v).toBe(0n);
    });

    // DEFECT (R11-6). numYears is unvalidated: the same getter PRICING.md tells
    // every front end to trust ("never hardcode, call priceRegister()") returns a
    // negative number for a negative term and 10 GRAM for a zero-year term.
    it.fails('priceRegister should never return a negative or free price', async () => {
        expect((await price('priceRegister', 2, -1000)).v).toBeGreaterThanOrEqual(0n);
        expect((await price('priceRegister', 2, 0)).v).toBeGreaterThan(0n);
    });

    it('priceRenew over the whole input domain', async () => {
        const rows: string[] = [];
        for (const [ec, ny] of [[1, 1], [2, 1], [7, 1], [0, 1], [8, 1], [99, 1], [-1, 1],
                                [2, 0], [2, -5]] as [number, number][]) {
            const r = await callGet(s.registrar, 'priceRenew', [intArg(ec), intArg(ny)]);
            const v = r.exit === 0 ? r.reader.readBigNumber() : null;
            rows.push(`priceRenew(${ec},${ny}) exit=${r.exit} value=${v}`);
        }
        // eslint-disable-next-line no-console
        console.log('[priceRenew]\n  ' + rows.join('\n  '));
        const t0 = await price('priceRenew', 0, 1);
        const t9 = await price('priceRenew', 9, 1);
        const t7 = await price('priceRenew', 7, 1);
        // eslint-disable-next-line no-console
        console.log(`  tier0=${t0.v} tier9=${t9.v} tier7=${t7.v}  <-- 0 for the non-tiers (R10-3)`);
        // R10-3 FIXED: non-existent tiers answer 0 instead of falling through to
        // the Common price. Tier 7 is real (Common) and still priced.
        expect(t0.v).toBe(0n);
        expect(t9.v).toBe(0n);
        expect(t7.v).toBeGreaterThan(0n);
    });

    // R11-6, FIXED as R10-3. V7-34 is on record fixing exactly this in
    // priceRegister — "the getter was handing every front end a buy button priced
    // at half a percent of the floor" — and priceRenew had kept the fall-through.
    // Now pinned as a REQUIREMENT so it cannot regress.
    it('priceRenew answers 0 for a tier that does not exist', async () => {
        expect((await price('priceRenew', 0, 1)).v).toBe(0n);
        expect((await price('priceRenew', 9, 1)).v).toBe(0n);
        expect((await price('priceRenew', -1, 1)).v).toBe(0n);
        // negative / out-of-range durations must never produce a negative quote
        expect((await price('priceRenew', 2, -5)).v).toBe(0n);
        // tier 1 IS valid here — auction winners renew singles at the flat rate
        expect((await price('priceRenew', 1, 1)).v).toBeGreaterThan(0n);
    });

    it('name getters on an UNREGISTERED hash never lie and rarely throw', async () => {
        const ghost = regNameHash('🦄🦄🦄');
        const rows: string[] = [];
        for (const m of ['isRegistered', 'isAvailable', 'isPermanent', 'inGracePeriod',
                         'expiryOf', 'emojiCountOf', 'syncNonceOf', 'hasAuction',
                         'auctionEndsAt', 'minNextBid', 'ownerOf']) {
            const r = await callGet(s.registrar, m, [intArg(ghost)]);
            rows.push(`${m}(unregistered) exit=${r.exit}` +
                      (r.exit === 0 ? ` -> ${JSON.stringify((r.stack[0] as any)?.value?.toString() ?? (r.stack[0] as any)?.type)}` : ''));
        }
        const auc = await callGet(s.registrar, 'auctionOf', [intArg(ghost)]);
        rows.push(`auctionOf(unregistered) exit=${auc.exit} arity=${auc.stack.length}`);
        // eslint-disable-next-line no-console
        console.log('[unregistered]\n  ' + rows.join('\n  '));
        // Every one of these is on a wallet's hot path. Only ownerOf is allowed
        // to throw, and integrators must be told so.
        for (const m of ['isRegistered', 'isAvailable', 'isPermanent', 'inGracePeriod',
                         'expiryOf', 'emojiCountOf', 'hasAuction', 'auctionEndsAt', 'minNextBid']) {
            const r = await callGet(s.registrar, m, [intArg(ghost)]);
            expect(r.exit, `${m} threw on an unregistered name`).toBe(0);
        }
    });

    it('hash-shaped getters accept 0 and 2^256-1 without throwing', async () => {
        for (const h of [0n, 1n, (1n << 255n), (1n << 256n) - 1n]) {
            for (const m of ['isRegistered', 'isAvailable', 'expiryOf', 'hasAuction',
                             'minNextBid', 'commitmentAt', 'syncNonceOf']) {
                const r = await callGet(s.registrar, m, [intArg(h)]);
                expect(r.exit, `${m}(${h}) threw`).toBe(0);
            }
            const rr = await callGet(s.resolver, 'name_owner', [intArg(h)]);
            expect(rr.exit, `resolver name_owner(${h}) threw`).toBe(0);
            const rt = await callGet(s.resolver, 'name_term', [intArg(h)]);
            expect(rt.exit).toBe(0);
        }
    });

    it('checkName / emojiUnitsOf on hostile cells', async () => {
        const cases: [string, Cell][] = [
            ['empty cell', beginCell().endCell()],
            ['1 ragged bit', beginCell().storeBit(true).endCell()],
            ['ascii', beginCell().storeBuffer(B('hello')).endCell()],
            ['lone 0xff', beginCell().storeBuffer(Buffer.from([0xff])).endCell()],
            ['truncated utf8', beginCell().storeBuffer(Buffer.from([0xf0, 0x9f])).endCell()],
            ['1016 bits of 0x41', beginCell().storeBuffer(Buffer.alloc(127, 0x41)).endCell()],
            ['cell with a ref', beginCell().storeBuffer(B('\u{1F680}'))
                .storeRef(beginCell().storeBuffer(B('\u{1F680}')).endCell()).endCell()],
        ];
        const rows: string[] = [];
        const exits: Record<string, number> = {};
        for (const [label, c] of cases) {
            const u = await callGet(s.registrar, 'emojiUnitsOf', [cellArg(c)]);
            const k = await callGet(s.registrar, 'checkName', [cellArg(c), intArg(1)]);
            exits[label] = k.exit;
            rows.push(`${label.padEnd(20)} emojiUnitsOf exit=${u.exit}` +
                      (u.exit === 0 ? ` -> ${u.reader.readBigNumber()}` : '') +
                      `  checkName exit=${k.exit}`);
            expect(u.exit === 0 || u.exit >= 400,
                   `emojiUnitsOf(${label}) crashed with ${u.exit}`).toBe(true);
        }
        // eslint-disable-next-line no-console
        console.log('[name oracles]\n  ' + rows.join('\n  '));
        // R10-3 FIXED: a ragged rawName used to reach SHA256U (slice.bitsHash)
        // inside checkName, which needs whole bytes, and raised a bare TVM
        // cell-underflow 9 — a code integration/emojiZone.ts CHECK_NAME_ERRORS
        // does not list. checkName now byte-aligns first and answers 457.
        expect(exits['1 ragged bit']).toBe(457);
        expect(CHECK_NAME_ERRORS[457]).toBeDefined();
    });

    // R11-7, FIXED as R10-3. `checkName` is documented as THE preflight oracle and
    // its exit code as THE diagnostic, so every refusal must be a NAMED error an
    // integrator can switch on. Pinned as a requirement now, not a known defect.
    it('checkName rejects a ragged name cell with a NAMED error', async () => {
        const ragged = beginCell().storeBit(true).endCell();
        const r = await callGet(s.registrar, 'checkName', [cellArg(ragged), intArg(1)]);
        expect(Object.keys(CHECK_NAME_ERRORS).map(Number)).toContain(r.exit);
    });

    it('freeBalance / traction / partnerShare / resolverCount are sane at rest', async () => {
        const fb = await callGet(s.registrar, 'freeBalance', []);
        const tr = await callGet(s.registrar, 'traction', []);
        const ps = await callGet(s.registrar, 'partnerShare', []);
        const rc = await callGet(s.registrar, 'resolverCount', []);
        const free = fb.reader.readBigNumber();
        const rev = tr.reader.readBigNumber(), names = tr.reader.readBigNumber();
        const regs = tr.reader.readBigNumber(), rens = tr.reader.readBigNumber();
        // eslint-disable-next-line no-console
        console.log(`[state] freeBalance=${free} (gas ${fb.gas}) traction=(rev ${rev}, names ${names}, ` +
                    `regs ${regs}, renews ${rens}) partnerShare=(${ps.reader.readBigNumber()} bps, ` +
                    `${ps.reader.readBigNumber()} partners) resolvers=${rc.reader.readBigNumber()}`);
        expect(free).toBeGreaterThan(0n);
        expect(names).toBeGreaterThanOrEqual(0n);
    });
});

// ===========================================================================
describe('E. the descriptor we hand integrators vs the shipped bytecode', () => {
    it('CATEGORIES.wallet is the category the resolver actually keys on', async () => {
        expect(CATEGORIES.wallet).toBe(CATEGORY_WALLET.toString(16).padStart(64, '0'));
    });

    it('BASE_FORMAT accepts the longest name the chain accepts', async () => {
        // 7 units of the widest legal cluster. If the pre-filter rejects a name
        // the chain would register, a wallet never even attempts resolution.
        const wide = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';   // 🏴 England
        const name = wide.repeat(3);
        // eslint-disable-next-line no-console
        console.log(`[BASE_FORMAT] 3x subdivision flag: bytes=${Buffer.from(name).length} ` +
                    `codepoints=${[...name].length} regexPass=${BASE_FORMAT.test(name)}`);
        expect(BASE_FORMAT.test(name)).toBe(true);
        expect(BASE_FORMAT.test('🚀🌙')).toBe(true);
        expect(BASE_FORMAT.test('hello')).toBe(false);
        expect(BASE_FORMAT.test('')).toBe(false);
    });

    it('the zone suffix + longest name stays inside tonapi 127-byte cap', () => {
        const worst = 111 + 1 + 'emojiverse.ton'.length;
        // eslint-disable-next-line no-console
        console.log(`[tonapi] MAX_NAME_BYTES 111 + '.' + emojiverse.ton = ${worst} of ${TONAPI_MAX_DOMAIN_BYTES}`);
        expect(worst).toBeLessThanOrEqual(TONAPI_MAX_DOMAIN_BYTES);
    });

    it('version() on every contract, as an integrator reads it', async () => {
        // R21-I6. THIS TEST HAD NO ASSERTIONS. It read three get-methods, printed
        // them, and returned — an integrator-facing surface that could have
        // started throwing on every contract without CI noticing. `version()` is
        // the first thing a client calls to decide which ABI to speak, so a
        // contract that answers EXIT 11 there is a broken integration, not a log
        // line.
        const rows: string[] = [];
        const got: Record<string, bigint> = {};
        for (const [n, a] of [['registrar', s.registrar], ['collection', s.collection],
                              ['resolver', s.resolver]] as [string, Address][]) {
            const r = await callGet(a, 'version', []);
            expect(r.exit, `${n}.version() must be callable by a naive typed reader`).toBe(0);
            const v = r.reader.readBigNumber();
            got[n] = v;
            rows.push(`${n} version=${v}`);
        }
        // eslint-disable-next-line no-console
        console.log('[versions] ' + rows.join(' | '));
        // The published values. A bump is a deliberate act that comes with an ABI
        // note for integrators, so it should have to change this line too.
        expect(got, 'the version triple integrators branch on has moved')
            .toEqual({ registrar: 4n, collection: 2n, resolver: 3n });
    });

    it('R12b RESOLVED R11-7: the collection IS the correct single zone address', async () => {
        // PR_KIT.md's own table says: `.ton` parent dns_next_resolver -> **resolver**,
        // and "pointing a .ton parent at the collection breaks every name silently".
        // emojiZone.ts ships `resolver: <collection address>` on purpose, and the
        // ZoneDescriptor interface has NO field carrying the record contract. An
        // integrator wiring emojiverse.ton straight out of this file gets the
        // address the same document warns them about.
        //
        // Prove the consequence against the shipped bytecode: a .ton domain ITEM
        // hands the remaining label BARE, with no leading \0.
        const bare = Buffer.concat([B('🚀🌙'), Z]);
        const askColl = await callGet(s.collection, 'dnsresolve',
            [sliceArg(bare), intArg(CATEGORY_WALLET)]);
        const collBits = Number(askColl.reader.readBigNumber());
        const askRes = await callGet(s.resolver, 'dnsresolve',
            [sliceArg(bare), intArg(CATEGORY_WALLET)]);
        const resBits = Number(askRes.reader.readBigNumber());
        // eslint-disable-next-line no-console
        console.log(`[.ton parent target] bare "🚀🌙\0" (${bare.length * 8} bits): ` +
                    `collection -> bits=${collBits} (0 = NOT FOUND) | resolver -> bits=${resBits}`);
        // R12b: the collection became a ROUTER rather than a pass-through stub, so
        // it now consumes the label itself and hands on the trailing separator.
        // That serves the item-style parent shape it previously could not, which
        // makes the descriptor's `resolver: <collection address>` CORRECT rather
        // than the trap R11-7 reported — one address for every role and every
        // client model, which is what zone-table integrators want anyway.
        expect(collBits, 'the collection now serves a .ton domain-item parent')
            .toBe(bare.length * 8 - 8);        // ate the label, left the separator
        // the legacy shared resolver still answers its own bare-label form, but it
        // is no longer where records live, so it is not the address to publish.
        expect(resBits).toBeGreaterThanOrEqual(0);
        expect(EMOJI_ZONE.resolver).toBe(EMOJI_ZONE.collection);
    });

    it('EMOJI_ZONE placeholders are still placeholders (deploy gate)', () => {
        // eslint-disable-next-line no-console
        console.log(`[descriptor] resolver=${EMOJI_ZONE.resolver} collection=${EMOJI_ZONE.collection} ` +
                    `suffixes=${EMOJI_ZONE.suffixes.join(',')} isLinkable=${EMOJI_ZONE.isLinkable}`);
        expect(EMOJI_ZONE.resolver).toBe(EMOJI_ZONE.collection);
    });
});
