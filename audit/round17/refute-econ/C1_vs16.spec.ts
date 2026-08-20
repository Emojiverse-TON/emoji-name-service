// R17 REFUTE — Candidate 1: "unbounded U+FE0F homograph family".
//
// Independently re-derived. Nothing in contracts/ wrappers/ tests/ scripts/ is
// touched; the fix is evaluated as a TypeScript MIRROR of the TVM walk, driven
// over the frozen 2,055-unit corpus (the over-fix control the candidate asked
// for) and cross-checked against the real chain for a sample.
import { describe, it, expect } from 'vitest';
import { Cell, beginCell, toNano } from '@ton/core';
import { readFileSync } from 'fs';
import {
    econStack, EconStack, GRAM, regNameHash, nameCell, uriSuffixCell, exitTo, getInt,
} from '../econ/_e17';
import {
    commitBody, commitmentHash, revealBody, signAttestationV2, ATT_PURPOSE,
} from '../../../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName } from '../../../wrappers/normalization';

const ROOT = new URL('../../../', import.meta.url).pathname;
const TABLE = JSON.parse(readFileSync(`${ROOT}wrappers/emoji-table.json`, 'utf-8'));
const FE = '\u{FE0F}';

function rawCell(s: string): Cell { return beginCell().storeBuffer(Buffer.from(s, 'utf-8')).endCell(); }
function cps(s: string) { return [...s].map(c => c.codePointAt(0)!); }

// checkName signals through the EXIT CODE (it `return emojiCount`s on success),
// so read r.exitCode — the same convention tests/R14Batch1Fixes.spec.ts uses.
async function chainCheck(s: EconStack, name: string, count: number): Promise<number> {
    try {
        const r = await s.bc.runGetMethod(s.registrar, 'checkName',
            [{ type: 'cell', cell: rawCell(name) } as any, { type: 'int', value: BigInt(count) } as any]);
        return r.exitCode;
    } catch (e: any) {
        const m = /exit_code: (-?\d+)/.exec(e.message ?? '');
        return e.exitCode ?? (m ? +m[1] : -999);
    }
}

describe('C1 — VS-16 continuer', () => {

    it('C1.1 the chain really does accept ❤ + k×FE0F, and the closed form is 7,770 not 66,045', async () => {
        const s = await econStack({ withCollection: false, withResolver: false });
        const rows: string[] = ['| k | raw bytes | checkName(name,1) | sha256 index (first 16 hex) |', '|---|---|---|---|'];
        const seen = new Set<string>();
        for (const k of [0, 1, 2, 3, 5, 10, 20, 33, 34, 35, 36]) {
            const n = '\u{2764}' + FE.repeat(k);
            const bytes = Buffer.from(n, 'utf-8').length;
            const e = await chainCheck(s, n, 1);
            const h = regNameHash(n).toString(16).padStart(64, '0');
            seen.add(h);
            rows.push(`| ${k} | ${bytes} | ${e} | ${h.slice(0, 16)} |`);
        }
        console.log('\n' + rows.join('\n'));
        console.log('distinct sha256 indices:', seen.size);

        // sweep k = 0..40 to find the exact acceptance boundary
        let lastOk = -1, firstBad = -1, badCode = 0;
        for (let k = 0; k <= 40; k++) {
            const e = await chainCheck(s, '\u{2764}' + FE.repeat(k), 1);
            if (e === 0) lastOk = k; else if (firstBad < 0) { firstBad = k; badCode = e; }
        }
        console.log(`\n❤ + k×FE0F: accepted up to k=${lastOk}; first refusal k=${firstBad} code ${badCode}`);
        expect(lastOk).toBeGreaterThanOrEqual(30);

        // ❤️🚀 family: FE0F may sit in 3 slots (before ❤, between, after 🚀).
        // 3 + 4 = 7 base bytes, 111 - 7 = 104, FE0F is 3 bytes => j <= 34.
        const base = 3 + 4, budget = 111;
        const jMax = Math.floor((budget - base) / 3);
        let closed = 0;
        for (let j = 0; j <= jMax; j++) closed += ((j + 2) * (j + 1)) / 2;   // C(j+2,2)
        console.log(`\n❤️🚀 over ${budget} bytes: jMax=${jMax}, slots=3, closed form = C(${jMax + 3},3) = ${closed}`);
        console.log(`candidate claimed C(37,4) = ${66045}`);

        // verify the family members really are accepted on chain, including the
        // leading-FE0F ones the candidate did not enumerate
        const probes: [string, string][] = [
            ['a=0 b=0 c=0', '\u{2764}\u{1F680}'],
            ['a=1 b=0 c=0 (LEADS with FE0F)', FE + '\u{2764}\u{1F680}'],
            ['a=0 b=1 c=0 (canonical ❤️🚀)', '\u{2764}' + FE + '\u{1F680}'],
            ['a=0 b=0 c=1 (FE0F on a presentation base)', '\u{2764}\u{1F680}' + FE],
            ['a=5 b=5 c=5', FE.repeat(5) + '\u{2764}' + FE.repeat(5) + '\u{1F680}' + FE.repeat(5)],
            ['a=0 b=34 c=0 (byte-budget edge)', '\u{2764}' + FE.repeat(34) + '\u{1F680}'],
            ['a=0 b=35 c=0 (over budget)', '\u{2764}' + FE.repeat(35) + '\u{1F680}'],
        ];
        const r2: string[] = ['| variant | bytes | checkName(name,2) |', '|---|---|---|'];
        for (const [lbl, n] of probes) {
            r2.push(`| ${lbl} | ${Buffer.from(n, 'utf-8').length} | ${await chainCheck(s, n, 2)} |`);
        }
        console.log('\n' + r2.join('\n'));
        expect(closed).toBe(7770);
    });

    it('C1.2 END TO END: an extra FE0F actually MINTS a second, distinct name', async () => {
        const s = await econStack();
        const buyer = await s.bc.treasury('buyer', { balance: toNano('100000') });
        const victim = await s.bc.treasury('victim', { balance: toNano('100000') });

        const buy = async (raw: string, who: any) => {
            const h = regNameHash(raw);
            const salt = 42n + BigInt(raw.length);
            await who.send({ to: s.registrar, value: GRAM('0.1'),
                             body: commitBody(commitmentHash(h, salt, who.address)) });
            s.bc.now = (s.bc.now as number) + 120;
            const until = (s.bc.now as number) + 1800;
            const content = uriSuffixCell('x' + raw.length);
            const sig = signAttestationV2(h, 2, content, s.signer.secretKey, until, s.registrar, who.address, 0n,
                                          ATT_PURPOSE.reveal);
            const r = await who.send({ to: s.registrar, value: GRAM('60'),
                body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, sigValidUntil: until,
                                   newOwner: who.address, rawName: rawCell(raw), content, signature: sig }) });
            const reg = await s.bc.runGetMethod(s.registrar, 'isRegistered',
                [{ type: 'int', value: h } as any]);
            return { h, exit: exitTo(r, s.registrar), owner: reg.stackReader.readBoolean() };
        };

        const good = '\u{2764}' + FE + '\u{1F680}';          // canonical ❤️🚀
        const evil = '\u{2764}' + FE + FE + '\u{1F680}';      // one extra, invisible

        const a = await buy(good, victim);
        const b = await buy(evil, buyer);
        console.log('\ncanonical ❤️🚀  exit', a.exit, 'exists', a.owner, 'hash', a.h.toString(16).slice(0, 16));
        console.log('doubled   ❤️️🚀  exit', b.exit, 'exists', b.owner, 'hash', b.h.toString(16).slice(0, 16));
        console.log('same hash?', a.h === b.h);
        expect(a.exit).toBe(0);
        expect(b.exit).toBe(0);
        expect(a.h).not.toBe(b.h);

        // the two render as one grapheme cluster each — the visual-identity claim,
        // measured rather than assumed
        const seg = new Intl.Segmenter('en', { granularity: 'grapheme' });
        for (const n of [good, evil, '\u{2764}' + FE.repeat(34)]) {
            const g = [...seg.segment(n)].map(x => x.segment);
            console.log(`grapheme clusters of ${cps(n).map(c => c.toString(16)).join(' ')} =`, g.length);
        }
        // and the normalizer collapses every one of them to the SAME canonical form
        console.log('normalize(good).canonical cps  =', cps(normalizeEmojiName(good).canonical).map(c => c.toString(16)).join(' '));
        console.log('normalize(evil).canonical cps  =', cps(normalizeEmojiName(evil).canonical).map(c => c.toString(16)).join(' '));
        expect(normalizeEmojiName(good).canonical).toBe(normalizeEmojiName(evil).canonical);
    });

    it('C1.4 THE ASYMMETRY: R14B1-6 refuses a stacked U+20E3 and accepts a stacked U+FE0F', async () => {
        const s = await econStack({ withCollection: false, withResolver: false });
        const rows: string[] = ['| codepoints | what it is | checkName |', '|---|---|---|'];
        const probe = async (cps: number[], what: string, count: number) => {
            const n = cps.map(c => String.fromCodePoint(c)).join('');
            rows.push(`| ${cps.map(c => c.toString(16)).join(' ')} | ${what} | ${await chainCheck(s, n, count)} |`);
        };
        // the three impostors R14B1-6's own comment enumerates
        await probe([0x1F680, 0x20E3], '🚀 with a keycap box (R14B1-6 target)', 1);
        await probe([0x2764, 0xFE0F, 0x20E3], '❤️ with a keycap box (R14B1-6 target)', 1);
        await probe([0x30, 0x20E3, 0x20E3], '0️⃣ with a SECOND keycap stacked', 1);
        await probe([0x30, 0xFE0F, 0x20E3], 'canonical 0️⃣ — must still pass', 1);
        // the same shape, one continuer over
        await probe([0x2764, 0xFE0F, 0xFE0F], '❤️ with a SECOND VS-16 stacked', 1);
        await probe([0x1F680, 0xFE0F], '🚀 with a VS-16 it does not need', 1);
        await probe([0xFE0F, 0x2764], 'VS-16 OPENING the name', 1);
        console.log('\n' + rows.join('\n'));
        console.log('\n463 = ERR_BARE_KEYCAP_BASE. The stacked KEYCAP is refused; the structurally');
        console.log('identical stacked VS-16 is accepted. That asymmetry — not the raw count — is');
        console.log('what makes this a finding against the codebase\'s OWN stated standard.');
    });

    it('C1.3 OVER-FIX CONTROL: the candidate\'s 3-clause fix against the frozen 2,055', async () => {
        // The TVM walk, mirrored: the fix is expressed in exactly the state the
        // real loop already carries (prevWasZwj / newUnit), so anything that
        // passes here is implementable in-place with no new pass.
        function walk(name: string, clauses: { afterVs: boolean; leading: boolean; secondPerUnit: boolean }) {
            let prevWasZwj = false, riOpen = false, prevWasVs = false, vsInUnit = 0, first = true;
            for (const c of cps(name)) {
                const isZwj = c === 0x200d;
                const isRi = c >= 0x1f1e6 && c <= 0x1f1ff;
                let newUnit = true;
                if (prevWasZwj) newUnit = false;
                else if (isZwj || c === 0xfe0f || c === 0x20e3
                         || (c >= 0xe0020 && c <= 0xe007f) || (c >= 0x1f3fb && c <= 0x1f3ff)) newUnit = false;
                else if (isRi && riOpen) newUnit = false;

                if (c === 0xfe0f) {
                    if (clauses.afterVs && prevWasVs) return 'REFUSED: FE0F after FE0F';
                    if (clauses.leading && first) return 'REFUSED: FE0F opens the name';
                    if (clauses.secondPerUnit && vsInUnit >= 1) return 'REFUSED: 2nd FE0F in one unit';
                    vsInUnit += 1;
                }
                if (newUnit) vsInUnit = c === 0xfe0f ? 1 : 0;
                prevWasVs = c === 0xfe0f;
                prevWasZwj = isZwj;
                riOpen = isRi ? !riOpen : false;
                first = false;
            }
            return 'OK';
        }

        const units: string[] = [
            ...TABLE.codepoints.map((k: string) => String.fromCodePoint(parseInt(k.slice(2), 16))),
            ...TABLE.sequences.map((k: string) => k.split('-').map(h => String.fromCodePoint(parseInt(h, 16))).join('')),
        ];
        const canon = units.map(u => normalizeEmojiName(u)).filter(r => r.ok).map(r => r.canonical);
        console.log('\ncorpus canonical forms:', canon.length);

        const report = (label: string, cl: any) => {
            const broken = canon.filter(c => walk(c, cl) !== 'OK');
            console.log(`${label.padEnd(52)} breaks ${String(broken.length).padStart(4)} / ${canon.length}`);
            return broken;
        };
        const a = report('clause (a) FE0F after FE0F', { afterVs: true, leading: false, secondPerUnit: false });
        const b = report('clause (b) FE0F opens the name', { afterVs: false, leading: true, secondPerUnit: false });
        const c = report('clause (c) 2nd FE0F in one unit', { afterVs: false, leading: false, secondPerUnit: true });
        const all = report('all three as proposed', { afterVs: true, leading: true, secondPerUnit: true });

        console.log('\nclause (c) casualties:');
        for (const x of c) console.log('   ', cps(x).map(y => y.toString(16)).join(' '), x);

        expect(a.length).toBe(0);
        expect(b.length).toBe(0);
        expect(c.length).toBeGreaterThan(0);      // the over-fix
        expect(all.length).toBe(c.length);

        // the SAFE fix — (a)+(b) only — and what it leaves standing
        const safeAccepts = (n: string) => walk(n, { afterVs: true, leading: true, secondPerUnit: false }) === 'OK';
        const survivors = [
            '\u{2764}\u{1F680}', '\u{2764}' + FE + '\u{1F680}',
            '\u{2764}\u{1F680}' + FE, '\u{2764}' + FE + '\u{1F680}' + FE,
        ];
        console.log('\nresidue after the SAFE (a)+(b) fix — ❤️🚀 family members still accepted:');
        for (const v of survivors) console.log('   ', cps(v).map(y => y.toString(16)).join(' '), safeAccepts(v) ? 'ACCEPTED' : 'refused');
        console.log('=> family shrinks 7,770 -> 2^(#bases) = 4, NOT to 1.');
        for (const v of survivors) expect(safeAccepts(v)).toBe(true);
    });
});
