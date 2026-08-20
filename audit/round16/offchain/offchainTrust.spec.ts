// R16 / off-chain trust surface — the parts of the system that live outside the
// contracts and that the contracts depend on.
//
// Everything here is measured, not argued. Sections:
//   A  wrappers/normalization.ts cannot be loaded by a production install
//   B  the frozen-table drift detector's sequence half is dependency-sourced
//   C  the wrapper's attestation clock is global mutable state
//   D  what held up (determinism, idempotency, chain/normalizer agreement)
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync, mkdirSync, rmSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname } from 'node:path';
import { beginCell, Address, type Cell } from '@ton/core';
import EMOJI_TABLE from 'unicode-emoji-json';
import {
    normalizeEmojiName, policyHash, frozenTableFingerprint, behaviourWitness,
} from '../../../wrappers/normalization';
import {
    attestationHashV2, signAttestationV2, revealBody, setAttestationClock,
    defaultSigValidUntil, ATT_PURPOSE, regNameHash, uriSuffixCell,
    uriSuffixBytes, encodeUriSuffix, URI_BYTES_PER_CELL, URI_MAX_CELLS,
} from '../../../wrappers/EmojiRegistrarV4';
import { checkCanonicalName } from './_chainmirror';

/**
 * R26-REVIEW. A base directory for the production-install simulation whose whole
 * ANCESTOR CHAIN is free of a resolvable `unicode-emoji-json`.
 *
 * Node walks `node_modules` up every ancestor, so the simulation is only
 * meaningful if none of them can satisfy the import. Returns the first clean
 * candidate; throws naming the offender if none is clean, because a silent pass
 * here is worse than no test — it would assert the defect is gone.
 */
function pickCleanSimBase(): string {
    const candidates = [`${tmpdir()}/r16-prodsim`, `${homedir()}/.r16-prodsim`, '/r16-prodsim'];
    const dirty: string[] = [];
    for (const base of candidates) {
        let cur = dirname(base);
        let ok = true;
        for (;;) {
            const hit = `${cur}/node_modules/unicode-emoji-json`;
            if (existsSync(hit)) { dirty.push(hit); ok = false; break; }
            const up = dirname(cur);
            if (up === cur) break;
            cur = up;
        }
        if (ok) return base;
    }
    throw new Error(
        'no clean base for the production-install simulation — every candidate has a '
      + `resolvable unicode-emoji-json above it:\n    ${dirty.join('\n    ')}\n`
      + '  Node resolves bare specifiers up the ancestor chain, so this test cannot '
      + 'measure anything here. Remove the stray install and re-run.');
}

/** Byte length of each cell in a TEP-64 snake chain, root first (R20-6). */
const cellChain = (c: Cell): number[] => {
    const out: number[] = [];
    for (let cur: Cell | null = c; cur; cur = cur.refs[0] ?? null) out.push(cur.bits.length / 8);
    return out;
};

// R21-I3 (regression-integrity meta-audit): this was hardcoded to
// '/home/claude/audit/emoji-ns-backend', a path that does not exist. The two
// readFileSync calls below run at MODULE SCOPE, so the file failed to COLLECT
// with ENOENT and every test in it was silently absent. Nothing in CI ran
// audit/**, so nobody saw it. Derive the repo root from this file's location.
const ROOT = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '');
const PKG = JSON.parse(readFileSync(`${ROOT}/package.json`, 'utf8'));
const TABLE = JSON.parse(readFileSync(`${ROOT}/wrappers/emoji-table.json`, 'utf8'));

const frozenUnits: string[] = [
    ...TABLE.codepoints.map((s: string) => String.fromCodePoint(parseInt(s.slice(2), 16))),
    ...TABLE.sequences.map((s: string) =>
        s.split('-').map((h: string) => String.fromCodePoint(parseInt(h, 16))).join('')),
];
const hex = (s: string) => [...s].map((c) => c.codePointAt(0)!.toString(16)).join('-');

// ===========================================================================
describe('A · wrappers/normalization.ts hard-depends on a devDependency', () => {
    it('unicode-emoji-json is dev-only, but normalization.ts imports it at module scope', () => {
        expect(PKG.devDependencies['unicode-emoji-json']).toBeTruthy();
        expect(PKG.dependencies['unicode-emoji-json']).toBeUndefined();
        // floating range, so the contents can move without a lockfile edit
        expect(PKG.devDependencies['unicode-emoji-json']).toBe('^0.9.0');

        const src = readFileSync(`${ROOT}/wrappers/normalization.ts`, 'utf8');
        expect(src).toMatch(/^import EMOJI_TABLE from 'unicode-emoji-json';$/m);
        // ...and it is a STATIC top-level import, so it runs before any export is
        // reachable: the whole module fails to load, not just the one function.
        const spoof = readFileSync(`${ROOT}/wrappers/antispoof.ts`, 'utf8');
        expect(spoof).toMatch(/^import emojiData from 'unicode-emoji-json';$/m);
    });

    it('MEASURED: the module the signer must import fails to load without dev deps', () => {
        // R26-REVIEW. THIS ASSERTION IS ENVIRONMENT-COUPLED, AND IT WENT RED FOR
        // THAT REASON RATHER THAN BECAUSE ANYTHING IN THE REPO CHANGED.
        //
        // Node resolves a bare specifier by walking `node_modules` UP the whole
        // ancestor chain. The simulation was hardcoded to `/tmp/r16-prodsim`, so a
        // stray `/tmp/node_modules` — one `npm i` in a scratch directory is enough
        // — silently satisfies the import, and the test then reports "the module
        // loads fine in a production install", which is the exact opposite of what
        // it measures. Observed on this machine: `/tmp/node_modules` existed, the
        // child resolved `unicode-emoji-json` through it, and section A went red
        // while the defect it documents was entirely unchanged. Re-run in a clean
        // isolated directory it still fails to load, as it should.
        //
        // So: pick a base whose ancestor chain is provably clean, and if none is,
        // FAIL NAMING THE POLLUTED PATH rather than reporting a result that is not
        // about this repository at all.
        const dir = pickCleanSimBase();
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(`${dir}/wrappers`, { recursive: true });
        mkdirSync(`${dir}/node_modules`, { recursive: true });
        writeFileSync(`${dir}/package.json`, JSON.stringify({ name: 's', type: 'module' }));
        copyFileSync(`${ROOT}/wrappers/normalization.ts`, `${dir}/wrappers/normalization.ts`);
        copyFileSync(`${ROOT}/wrappers/emoji-table.json`, `${dir}/wrappers/emoji-table.json`);

        const out = execFileSync(process.execPath, [
            `${ROOT}/node_modules/.bin/tsx`, '-e',
            `import('${dir}/wrappers/normalization.ts')` +
            `.then(m=>console.log('LOADED '+typeof m.normalizeEmojiName))` +
            `.catch(e=>console.log('LOAD_FAILED '+e.code+' '+String(e.message).split('\\n')[0]))`,
        ], { cwd: dir, encoding: 'utf8' }).trim();

        console.log('\n  production-install simulation ->', out);
        expect(out).toContain('LOAD_FAILED');
        expect(out).toContain('ERR_MODULE_NOT_FOUND');
        expect(out).toContain('unicode-emoji-json');
        rmSync(dir, { recursive: true, force: true });
    });

    it('the import is DEAD for everything policyHash() commits to', () => {
        // `EMOJI_TABLE` is read by exactly one function in normalization.ts, and
        // V7-21c moved policyHash() off it onto the frozen artifact. So the
        // load-time dependency buys the signer nothing.
        const src = readFileSync(`${ROOT}/wrappers/normalization.ts`, 'utf8');
        const uses = [...src.matchAll(/EMOJI_TABLE/g)].length;
        expect(uses).toBe(2);                      // the import + one use
        const fnStart = src.indexOf('export function emojiTableFingerprint');
        const fnEnd = src.indexOf('export function normalizeEmojiName');
        expect(src.indexOf('Object.keys(EMOJI_TABLE)')).toBeGreaterThan(fnStart);
        expect(src.indexOf('Object.keys(EMOJI_TABLE)')).toBeLessThan(fnEnd);
        // policyHash() folds in frozenTableFingerprint(), which reads the JSON file.
        expect(src.slice(src.indexOf('export function policyHash')))
            .toContain('emojiTable: frozenTableFingerprint()');
        expect(frozenTableFingerprint().sha256).toHaveLength(64);
    });
});

// ===========================================================================
describe('B · the frozen-table drift detector is dependency-sourced on its sequence half', () => {
    // This is scripts/freeze-emoji-table.ts `enumerate()`, verbatim.
    const enumerateSequences = (tableKeys: string[]) => {
        const seq = new Set<string>();
        for (const raw of tableKeys) {
            if ([...raw].length < 2) continue;
            const r = normalizeEmojiName(raw);
            if (r.ok && r.emojiCount === 1) seq.add(hex(r.canonical));
        }
        for (let a = 0x1f1e6; a <= 0x1f1ff; a++)
            for (let b = 0x1f1e6; b <= 0x1f1ff; b++) {
                const r = normalizeEmojiName(String.fromCodePoint(a, b));
                if (r.ok && r.emojiCount === 1) seq.add(hex(r.canonical));
            }
        for (const base of [...'0123456789#*'])
            for (const k of [base + '\u{20E3}', base + '\u{FE0F}\u{20E3}']) {
                const r = normalizeEmojiName(k);
                if (r.ok && r.emojiCount === 1) seq.add(hex(r.canonical));
            }
        return [...seq].sort();
    };

    it('every ZWJ/tag sequence in the frozen artifact comes from the package, not the rule', () => {
        const keys = Object.keys(EMOJI_TABLE as Record<string, unknown>);
        const full = enumerateSequences(keys);
        expect(full).toEqual(TABLE.sequences);                    // reproduces the shipped file

        // drop every multi-codepoint key: what survives is exactly the part the
        // script enumerates from the RULE (flags + keycaps). Everything else —
        // every ZWJ sequence and all three tag flags — vanishes.
        const withoutPkgSequences = enumerateSequences(keys.filter((k) => [...k].length < 2));
        const lost = full.filter((s) => !withoutPkgSequences.includes(s));
        console.log(`\n  frozen sequences ${full.length}; rule-enumerated ${withoutPkgSequences.length};`
                  + ` package-sourced ${lost.length}`);
        expect(lost.length).toBeGreaterThan(400);

        // ...and the RULE still accepts every one of them. So the artifact
        // policyHash() commits to under-covers the namespace the signer applies
        // by whatever the package does not happen to list.
        const stillAccepted = lost.filter((s) => {
            const u = s.split('-').map((h) => String.fromCodePoint(parseInt(h, 16))).join('');
            const r = normalizeEmojiName(u);
            return r.ok && r.emojiCount === 1;
        });
        expect(stillAccepted.length).toBe(lost.length);
    });

    it('today the package and the host ICU agree — no live divergence', () => {
        // exhaustive 2-component ZWJ search over every \p{Emoji} codepoint
        const RGI = /^\p{RGI_Emoji}$/v;
        const IS_EMOJI = /\p{Emoji}/u, IS_EP = /\p{Emoji_Presentation}/u;
        const restore = (s: string) => {
            let o = '';
            for (const ch of s) { o += ch; if (IS_EMOJI.test(ch) && !IS_EP.test(ch)) o += '️'; }
            return o;
        };
        const alpha: number[] = [];
        for (let cp = 0; cp <= 0x10ffff; cp++) {
            if (cp >= 0xd800 && cp <= 0xdfff) continue;
            if (IS_EMOJI.test(String.fromCodePoint(cp))) alpha.push(cp);
        }
        const frozenSeq = new Set<string>(TABLE.sequences);
        const missing: string[] = [];
        for (const a of alpha) {
            const A = String.fromCodePoint(a);
            for (const b of alpha) {
                const r = restore(A + '‍' + String.fromCodePoint(b));
                if (RGI.test(r) && !frozenSeq.has(hex(r))) missing.push(r);
            }
        }
        console.log(`  \\p{Emoji} alphabet ${alpha.length}; RGI ZWJ pairs outside the frozen table: `
                  + missing.map((m) => JSON.stringify(m) + ' ' + hex(m)).join(', '));
        // exactly one, and it is the deliberate R8-10 exclusion (😶 is a blocked
        // confusable, so 😶‍🌫️ is refused by the byte scan on both sides)
        expect(missing.map(hex)).toEqual(['1f636-200d-1f32b-fe0f']);
        expect(normalizeEmojiName('\u{1F636}‍\u{1F32B}️').ok).toBe(false);
    }, 600000);
});

// ===========================================================================
describe('C · the wrapper attestation clock is global mutable state', () => {
    it('MEASURED: interleaved signing ships a body whose window is not the one signed', () => {
        const registrar = new Address(0, Buffer.alloc(32, 3));
        const sk = Buffer.alloc(64, 7);
        const content = beginCell().storeBuffer(Buffer.from('x')).endCell();

        // a signer service handling two requests one second apart
        let clock = 1_800_000_000;
        setAttestationClock(() => clock);

        const hA = 111n, hB = 222n;
        // R24-1: `boundSender` is required. This test is about the wrapper's
        // GLOBAL CLOCK, not the binding, so both requests bind the same payer and
        // the only thing that varies is the window.
        const payer = new Address(0, Buffer.alloc(32, 5));
        const sigA = signAttestationV2(hA, 2, content, sk, defaultSigValidUntil(), registrar, payer);
        const windowA = 1_800_000_000 + 1800;
        clock += 1;                                       // one second later
        signAttestationV2(hB, 2, content, sk, defaultSigValidUntil(), registrar, payer);

        // request A now builds its body, defaulting sigValidUntil as every
        // example in the repo does
        const body = revealBody({
            nameHash: hA, salt: 1n, emojiCount: 2, numYears: 1,
            newOwner: registrar, name: '\u{1F680}\u{1F319}', content, signature: sigA,
        });
        const s = body.beginParse();
        s.skip(32 + 64 + 256 + 256 + 16 + 16);
        const shipped = Number(s.loadUintBig(64));

        console.log(`\n  signed window ${windowA}   shipped window ${shipped}   `
                  + `(delta ${shipped - windowA}s)`);
        expect(shipped).not.toBe(windowA);

        // and the preimage the chain will rebuild does not match the signature
        const signedOver = attestationHashV2(hA, 2, content, windowA, registrar, payer);
        const chainRebuilds = attestationHashV2(hA, 2, content, shipped, registrar, payer);
        expect(chainRebuilds.equals(signedOver)).toBe(false);
        setAttestationClock(null);
    });
});

// ===========================================================================
describe('D · what held up', () => {
    it('normalizeEmojiName is idempotent and byte-stable over the whole namespace', () => {
        const bad: string[] = [];
        for (const u of frozenUnits) {
            const r = normalizeEmojiName(u);
            if (!r.ok || r.emojiCount !== 1) { bad.push(`${hex(u)} ${r.reason}`); continue; }
            const r2 = normalizeEmojiName(r.canonical);
            if (!r2.ok || r2.canonical !== r.canonical || r2.emojiCount !== 1) bad.push(`${hex(u)} not idempotent`);
            if (u.normalize('NFC') !== u || u.normalize('NFD') !== u) bad.push(`${hex(u)} not NFC/NFD-stable`);
        }
        expect(frozenUnits.length).toBe(2055);
        expect(bad).toEqual([]);
    });

    it('the on-chain segmenter agrees with the normalizer on every unit and every pair', () => {
        const canon = [...new Set(frozenUnits.map((u) => normalizeEmojiName(u).canonical))];
        expect(canon.length).toBe(1855);
        const bad: string[] = [];
        for (const u of canon) {
            const r = normalizeEmojiName(u);
            const e = checkCanonicalName(Buffer.from(r.canonical, 'utf8'), r.emojiCount);
            if (e !== 0) bad.push(`${hex(u)} -> ${e}`);
        }
        // exhaustive pairs: 1855^2 = 3,441,025 names
        let pairs = 0;
        for (let i = 0; i < canon.length; i++) {
            for (let j = 0; j < canon.length; j++) {
                pairs++;
                const e = checkCanonicalName(Buffer.from(canon[i] + canon[j], 'utf8'), 2);
                if (e !== 0) bad.push(`pair ${hex(canon[i] + canon[j])} -> ${e}`);
            }
        }
        console.log(`\n  singles ${canon.length}, pairs ${pairs}, divergences ${bad.length}`);
        expect(pairs).toBe(1855 * 1855);
        expect(bad).toEqual([]);
    }, 600000);

    it('behaviourWitness / policyHash are stable within a run and full width', () => {
        expect(behaviourWitness()).toEqual(behaviourWitness());
        expect(policyHash()).toBe(policyHash());
        expect(policyHash().toString(16).length).toBeGreaterThan(60);
        expect(ATT_PURPOSE.reveal).toBe(1);
    });

    // R21-I2 · THIS TEST WAS RED ON A CLEAN TREE (`expected 1016 to be 504`) AND
    // NOBODY HAD SEEN IT, because this file did not COLLECT (R21-I3, the dead
    // ROOT path above) and nothing in CI ran audit/** anyway.
    //
    // It was not a break: R20-6 legitimately changed the encoding underneath it.
    // The old assertion `uriSuffixCell(worstHash).bits.length === 63 * 8` pinned
    // a WORLD WITH TWO ESCAPED BYTES — pre-R20-6 only `#` and `?` were
    // percent-encoded, so 7 keycap-# units came to 63 bytes in ONE cell. R20-6
    // percent-encodes every byte >= 0x80 as well (a raw UTF-8 path segment is not
    // a legal URI, and some readers rewrote it), and chains the result into a
    // TEP-64 snake at 127 bytes a cell. The same name is now 147 bytes over two
    // cells, so the root cell is FULL at 1016 bits and the old equality could
    // only fail.
    //
    // Re-pointed at R20-6's actual behaviour, and WIDENED rather than weakened:
    // the old test asserted a single cell's bit count, which post-R20-6 says
    // nothing (a full root cell is 1016 bits whatever the tail holds). The bound
    // that matters is the one the chain enforces — TOTAL encoded bytes inside
    // URI_MAX_CELLS — plus an exact round-trip, which is what an integrator
    // actually depends on.
    it('uriSuffixCell fits the 3-cell snake ceiling for every registrable name shape (R20-6)', () => {
        // Worst case for percent-expansion is the keycap-# unit: `#` + FE0F +
        // 20E3 is 7 raw bytes and every one of them escapes, 21 bytes a unit.
        const worstHash = '#️⃣'.repeat(7);
        expect(normalizeEmojiName(worstHash).ok).toBe(true);
        const encHash = encodeUriSuffix(worstHash);
        expect(Buffer.byteLength(worstHash, 'utf8')).toBe(49);
        expect(encHash.length).toBe(147);                       // 7 x 21, a 3x expansion
        const cHash = uriSuffixCell(worstHash);
        expect(cellChain(cHash)).toEqual([127, 20]);            // snake, not one cell
        expect(uriSuffixBytes(cHash).equals(encHash)).toBe(true);

        // And the longest possible name: three tag-sequence flags + four singles.
        const longest = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'.repeat(3)
                      + '\u{1F680}\u{1F319}\u{1F525}\u{1F40D}';
        const r = normalizeEmojiName(longest);
        expect(r.ok).toBe(true);
        expect(Buffer.byteLength(r.canonical, 'utf8')).toBe(100);
        const encLong = encodeUriSuffix(r.canonical);
        expect(encLong.length).toBe(300);
        const cLong = uriSuffixCell(r.canonical);
        expect(cellChain(cLong)).toEqual([127, 127, 46]);
        expect(uriSuffixBytes(cLong).equals(encLong)).toBe(true);
        expect(regNameHash(r.canonical)).toBeGreaterThan(0n);

        // The ceiling is a REAL ceiling: both names are inside it, and the whole
        // reachable space (MAX_NAME_BYTES 111 fully escaped = 333) still is.
        for (const c of [cHash, cLong]) expect(cellChain(c).length).toBeLessThanOrEqual(URI_MAX_CELLS);
        expect(URI_BYTES_PER_CELL * URI_MAX_CELLS).toBeGreaterThanOrEqual(333);
    });
});
