// R25/A — Does `estimatedStateCells()` actually estimate the account's cells?
//
// R24-5 replaced a static name cap with an O(1) arithmetic budget over three
// counted populations, each with a "MEASURED per-entry cell cost":
//
//     CELLS_PER_NAME = 2, CELLS_PER_COMMITMENT = 2, CELLS_PER_LOT = 2
//
// A guard that under-counts closes LATE, which is the failure mode the whole
// mechanism exists to prevent (an action-phase code 50 that also disables the
// admin ops an operator would use to respond). This file walks the registrar's
// real c4 DAG and counts DISTINCT cells after each population is grown.
import { describe, it, expect } from 'vitest';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { internal } from '@ton/sandbox';
import { deployStack, GRAM, Stack, exitOf } from '../../tests/_fixture';
import {
    regNameHash, nameCell, uriSuffixCell, commitBody, commitmentHash,
    startAuctionBody, adminMintBody, signAttestationV2, ATT_PURPOSE,
    defaultSigValidUntil,
} from '../../wrappers/EmojiRegistrarV4';

const POOL = ['\u{1F680}', '\u{1F319}', '\u{1F31F}', '\u{1F984}', '\u{1F438}', '\u{1F436}',
    '\u{1F431}', '\u{1F98A}', '\u{1F451}', '\u{1F3A8}', '\u{1F3AD}', '\u{1F525}',
    '\u{1F308}', '\u{1F30D}', '\u{1F349}', '\u{1F34A}'];
// 16*16 = 256 distinct 2-emoji names
const name2 = (i: number) => POOL[i % 16] + POOL[Math.floor(i / 16) % 16];

/** Distinct cells in the DAG rooted at `c` (TON dedups by hash in account state). */
function countCells(c: Cell): number {
    const seen = new Set<string>();
    const stack = [c];
    while (stack.length) {
        const x = stack.pop()!;
        const h = x.hash().toString('hex');
        if (seen.has(h)) continue;
        seen.add(h);
        for (const r of x.refs) stack.push(r);
    }
    return seen.size;
}

async function stateCells(s: Stack): Promise<number> {
    const sc = await s.bc.getContract(s.registrar);
    const st = sc.account.account!.storage.state;
    if (st.type !== 'active') throw new Error('registrar not active');
    return countCells(st.state.data!);
}

async function budget(s: Stack) {
    const r = await s.bc.runGetMethod(s.registrar, 'stateBudget', []);
    const st = r.stackReader ? r.stackReader : null;
    // sandbox returns { stack: TupleItem[] }
    const items = (r as any).stack as any[];
    return {
        used: Number(items[0].value),
        ceiling: Number(items[1].value),
        hardWall: Number(items[2].value),
        names: Number(items[3].value),
        commitments: Number(items[4].value),
        lots: Number(items[5].value),
    };
}

describe('R25/A — the cell budget vs the real account state', () => {
    it('A1 commitments cost what CELLS_PER_COMMITMENT claims', async () => {
        const s = await deployStack({ withCollection: false, withResolver: false, fund: '400' });
        const user = await s.bc.treasury('u1');
        const base = await stateCells(s);
        const N = 40;
        for (let i = 0; i < N; i++) {
            const c = commitmentHash(regNameHash(name2(i)), BigInt(i + 1), user.address);
            const r = await user.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(c), sendMode: 1 });
            expect(exitOf(r, s.registrar)).toBe(0);
        }
        const after = await stateCells(s);
        const per = (after - base) / N;
        const b = await budget(s);
        console.log(`  commitments: base=${base} after=${after} per-entry=${per.toFixed(3)}`);
        console.log(`  stateBudget: used=${b.used} names=${b.names} commitments=${b.commitments} lots=${b.lots}`);
        expect(b.commitments).toBe(N);
        expect(per).toBeLessThanOrEqual(2.0);
    }, 300_000);

    it('A2 names cost what CELLS_PER_NAME claims', async () => {
        const s = await deployStack({ withCollection: false, withResolver: false, fund: '400' });
        const base = await stateCells(s);
        const N = 30;
        for (let i = 0; i < N; i++) {
            const nm = name2(i);
            const nh = regNameHash(nm);
            const content = uriSuffixCell(nm);
            const sv = defaultSigValidUntil();
            const sig = signAttestationV2(nh, 2, content, s.signer.secretKey, sv,
                s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint);
            const r = await s.admin.send({
                to: s.registrar, value: GRAM('1'), sendMode: 1,
                body: adminMintBody({ nameHash: nh, emojiCount: 2, numYears: 1, sigValidUntil: sv,
                    owner: s.admin.address, name: nm, content, signature: sig }),
            });
            expect(exitOf(r, s.registrar)).toBe(0);
        }
        const after = await stateCells(s);
        const per = (after - base) / N;
        const b = await budget(s);
        console.log(`  names: base=${base} after=${after} per-entry=${per.toFixed(3)}`);
        console.log(`  stateBudget: used=${b.used} names=${b.names} commitments=${b.commitments} lots=${b.lots}`);
        expect(b.names).toBe(N);
        expect(per).toBeLessThanOrEqual(2.0);
    }, 300_000);

    it('A3 auction lots cost what CELLS_PER_LOT claims', async () => {
        const s = await deployStack({ withCollection: false, withResolver: false, fund: '400' });
        const base = await stateCells(s);
        const N = 30;
        for (let i = 0; i < N; i++) {
            const nm = name2(i);
            const nh = regNameHash(nm);
            const content = uriSuffixCell(nm);
            const sv = defaultSigValidUntil();
            const sig = signAttestationV2(nh, 2, content, s.signer.secretKey, sv,
                s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
            const r = await s.admin.send({
                to: s.registrar, value: GRAM('1'), sendMode: 1,
                body: startAuctionBody({ nameHash: nh, emojiCount: 2, numYears: 1,
                    startBid: toNano('150'), duration: 86400, sigValidUntil: sv,
                    name: nm, content, signature: sig }),
            });
            expect(exitOf(r, s.registrar)).toBe(0);
        }
        const after = await stateCells(s);
        const per = (after - base) / N;
        const b = await budget(s);
        console.log(`  LOTS: base=${base} after=${after} per-entry=${per.toFixed(3)}`);
        console.log(`  stateBudget: used=${b.used} names=${b.names} commitments=${b.commitments} lots=${b.lots}`);
        console.log(`  >>> estimate says ${b.used - 1024 - 2 * b.names - 2 * b.commitments} lot cells, real is ${after - base}`);
        expect(b.lots).toBe(N);
        // R25-1, THE FINDING: `Auction` carries two REF fields (`content`, `label`),
        // so a lot is fork + leaf + content + label, never the 2 cells
        // CELLS_PER_LOT asserts. Measured 3.97 for the cheapest possible lot.
        expect(per).toBeGreaterThan(2.0);
    }, 300_000);

    it('A4 the WORST-CASE lot (3-cell content) and what the code tree itself costs', async () => {
        const s = await deployStack({ withCollection: false, withResolver: false, fund: '400' });
        const sc0 = await s.bc.getContract(s.registrar);
        const st0 = sc0.account.account!.storage.state as any;
        console.log(`  registrar CODE cells = ${countCells(st0.state.code!)}`);
        console.log(`  registrar DATA cells (empty registry) = ${countCells(st0.state.data!)}`);

        // 4 x family ZWJ emoji = 100 raw bytes -> 300 URI bytes -> 3 content cells.
        const FAM = ['\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}',
                     '\u{1F468}‍\u{1F468}‍\u{1F467}‍\u{1F466}',
                     '\u{1F469}‍\u{1F469}‍\u{1F467}‍\u{1F466}',
                     '\u{1F468}‍\u{1F469}‍\u{1F466}‍\u{1F466}'];
        const base = await stateCells(s);
        const N = 8;
        let placed = 0;
        for (let i = 0; i < N; i++) {
            // rotate the four families so every lot is a distinct 100-byte name
            const nm = [0, 1, 2, 3].map(k => FAM[(i + k) % 4]).join('');
            const nh = regNameHash(nm);
            const content = uriSuffixCell(nm);
            const sv = defaultSigValidUntil();
            const sig = signAttestationV2(nh, 4, content, s.signer.secretKey, sv,
                s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
            const r = await s.admin.send({
                to: s.registrar, value: GRAM('1'), sendMode: 1,
                body: startAuctionBody({ nameHash: nh, emojiCount: 4, numYears: 1,
                    startBid: toNano('150'), duration: 86400, sigValidUntil: sv,
                    name: nm, content, signature: sig }),
            });
            if (exitOf(r, s.registrar) === 0) placed++;
            else console.log(`   lot ${i} refused exit ${exitOf(r, s.registrar)}`);
        }
        const after = await stateCells(s);
        console.log(`  WORST LOTS placed=${placed} contentCells=${uriSuffixCell(FAM.join('')).refs.length + 1}`
            + ` per-entry=${((after - base) / Math.max(placed, 1)).toFixed(3)}`);
        expect(placed).toBeGreaterThan(0);
    }, 300_000);
});

describe('R25/A5 — the under-count does not converge away at scale', () => {
    it('A5 150 lots: measured cells/lot vs CELLS_PER_LOT, and where the wall really is', async () => {
        const s = await deployStack({ withCollection: false, withResolver: false, fund: '900' });
        const base = await stateCells(s);
        const N = 150;
        for (let i = 0; i < N; i++) {
            const nm = name2(i);
            const nh = regNameHash(nm);
            const content = uriSuffixCell(nm);
            const sv = defaultSigValidUntil();
            const sig = signAttestationV2(nh, 2, content, s.signer.secretKey, sv,
                s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
            const r = await s.admin.send({
                to: s.registrar, value: GRAM('1'), sendMode: 1,
                body: startAuctionBody({ nameHash: nh, emojiCount: 2, numYears: 1,
                    startBid: toNano('150'), duration: 86400, sigValidUntil: sv,
                    name: nm, content, signature: sig }),
            });
            expect(exitOf(r, s.registrar)).toBe(0);
        }
        const after = await stateCells(s);
        const b = await budget(s);
        const per = (after - base) / N;
        console.log(`  150 lots: real cells/lot = ${per.toFixed(3)}, estimate uses 2`);
        console.log(`  stateBudget().used = ${b.used}, real data cells = ${after}`);
        // where the guard stops issuing lots vs where the account actually dies
        const lotsAllowed = Math.floor((61440 - 1024 - 2) / 2);
        console.log(`  guard permits ${lotsAllowed} lots (estimate ${1024 + 2 * lotsAllowed});`
            + ` real state would be ~${Math.round(300 + per * lotsAllowed)} cells vs a 65536 wall`);
        // R25-1: the under-count is structural, not a small-dict artefact.
        expect(per).toBeGreaterThan(3.9);
        expect(Math.round(300 + per * lotsAllowed)).toBeGreaterThan(65536);
    }, 900_000);
});
