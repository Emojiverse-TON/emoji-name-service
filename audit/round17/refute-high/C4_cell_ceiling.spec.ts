// R17 REFUTATION PASS — CANDIDATE 4
// "the account cell ceiling silently confiscates a buyer's payment"
//
// (a) is max_acc_state_cells = 65536 real, or a sandbox artifact?
// (b) does a BOUNCEABLE sender get the money back?
// (c) is ~32,600 names the right threshold?
// (d) is the commitment-spam route economically real against the sweep bounty?
// (e) does anything else break first?
//
// The threshold itself is not built name-by-name (that is 32k commit/reveal
// pairs). Instead: measure cells/name exactly, then RE-DERIVE the failure at a
// LOWERED ceiling by splicing config param 43, which is the same enforcement
// path the emulator runs at 65,536.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, BitString, Cell, Dictionary } from '@ton/core';
import { Blockchain, internal } from '@ton/sandbox';
import { createHash } from 'node:crypto';
import {
    deployStack, GRAM, YEAR, legacyFees, num, bal, accType, register, wire, itemAddress,
    ITEM_CODE, exitOrRefusal, registerOps, attest, sigUntil, regNameHash, uriSuffixCell,
    commitBody, commitmentHash, revealBody, phases, sweepCommitmentBody,
    setNftCollectionBody,
} from '../bounce/_r17';

const J = (o: any) => JSON.stringify(o, (_k, v) => typeof v === 'bigint' ? v.toString() : v);
const NAMES: string[] = [];
{   // a pool of distinct 2-emoji names
    const pool = [0x1F680, 0x1F319, 0x1F41B, 0x1F600, 0x1F601, 0x1F604, 0x1F60A, 0x1F60D,
                  0x1F914, 0x1F923, 0x1F947, 0x1F96A, 0x1F984, 0x1F9E1, 0x1FA90, 0x1F30D];
    for (let i = 0; i < pool.length; i++)
        for (let j = 0; j < pool.length; j++)
            if (i !== j) NAMES.push(String.fromCodePoint(pool[i]) + String.fromCodePoint(pool[j]));
}

/** unique cells reachable from a set of roots (TON dedupes by hash) */
function uniqueCells(roots: Cell[]): number {
    const seen = new Set<string>();
    const stack = [...roots];
    while (stack.length) {
        const c = stack.pop()!;
        const k = c.hash().toString('hex');
        if (seen.has(k)) continue;
        seen.add(k);
        for (const r of c.refs) stack.push(r);
    }
    return seen.size;
}
async function stateCells(bc: Blockchain, a: Address) {
    const st: any = (await bc.getContract(a)).accountState;
    if (!st || st.type !== 'active') return -1;
    return uniqueCells([st.state.code, st.state.data].filter(Boolean));
}

/** rewrite max_acc_state_cells inside config param 43 (offset 168, uint32) */
const P43_ACC_CELLS_OFFSET = 168;
function setAccStateCells(bc: Blockchain, limit: number) {
    const root = Cell.fromBoc(Buffer.from(bc.config.toBoc()))[0];
    const d = Dictionary.loadDirect(Dictionary.Keys.Int(32), Dictionary.Values.Cell(), root);
    const old = d.get(43)!;
    const bits = old.beginParse().loadBits(old.bits.length);
    const b = beginCell();
    for (let i = 0; i < P43_ACC_CELLS_OFFSET; i++) b.storeBit(bits.at(i));
    b.storeUint(limit, 32);
    for (let i = P43_ACC_CELLS_OFFSET + 32; i < bits.length; i++) b.storeBit(bits.at(i));
    d.set(43, b.endCell());
    bc.setConfig(beginCell().storeDictDirect(d).endCell());
}
function readAccStateCells(bc: Blockchain) {
    const root = Cell.fromBoc(Buffer.from(bc.config.toBoc()))[0];
    const d = Dictionary.loadDirect(Dictionary.Keys.Int(32), Dictionary.Values.Cell(), root);
    return d.get(43)!.beginParse().skip(P43_ACC_CELLS_OFFSET).loadUint(32);
}

describe('C4 — the account cell ceiling', () => {

    it('C4-1 — what the ceiling is, and how many cells a name and a commitment cost', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        console.log(`\n  config param 43 max_acc_state_cells (sandbox) = ${readAccStateCells(s.bc)}`);
        await wire(s);
        const base = await stateCells(s.bc, s.registrar);
        console.log(`  registrar state cells, wired, 0 names: ${base}`);

        const buyers = [] as any[];
        for (let i = 0; i < 4; i++) buyers.push(await s.bc.treasury('b' + i));
        const marks: number[] = [];
        for (let i = 0; i < 64; i++) {
            await register(s, NAMES[i], 2, buyers[i % buyers.length]);
            if ((i + 1) % 16 === 0) {
                const c = await stateCells(s.bc, s.registrar);
                marks.push(c);
                console.log(`    after ${String(i + 1).padStart(3)} names: ${c} cells  ` +
                    `(+${c - base}, ${((c - base) / (i + 1)).toFixed(3)} cells/name)`);
            }
        }
        const perName = (marks[marks.length - 1] - marks[marks.length - 2]) / 16;   // MARGINAL, not average
        const capacity = Math.floor((65536 - base) / perName);
        console.log(`  => ~${perName.toFixed(3)} cells/name  -> ceiling at ~${capacity.toLocaleString()} names`);

        // commitments
        const s2 = await deployStack();
        legacyFees(s2.bc);
        await wire(s2);
        const base2 = await stateCells(s2.bc, s2.registrar);
        const spammer = await s2.bc.treasury('spam');
        // REAL commitments are sha256 preimages -> RANDOM 256-bit keys. Sequential
        // keys share a 250-bit prefix and give a trie 9x more compact than reality.
        const rnd = (i: number) => BigInt('0x' + createHash('sha256')
            .update('c17-' + i).digest('hex'));
        for (let i = 0; i < 64; i++)
            await spammer.send({ to: s2.registrar, value: GRAM('0.05'),
                body: commitBody(rnd(i)) });
        const afterC = await stateCells(s2.bc, s2.registrar);
        const perCommit = (afterC - base2) / 64;
        const capC = Math.floor((65536 - base2) / perCommit);
        console.log(`  commitments: ${base2} -> ${afterC} cells over 64 commits = ` +
            `${perCommit.toFixed(3)} cells/commitment -> ~${capC.toLocaleString()} commitments to fill`);
        console.log(`  at COMMIT_MIN_VALUE 0.05 GRAM that is ~${(capC * 0.05).toFixed(0)} GRAM of deposits`);
        expect(perName).toBeGreaterThan(0);
    });

    it('C4-2 — WHICH transaction actually fails at the ceiling: Commit or Reveal?', async () => {
        // A Reveal DELETES the commitment (reg:2541) and then adds the name, so its
        // net cell delta is ~0. That is the crux the claim turns on.
        for (const bounce of [true, false]) {
          for (const extraCommits of [0, 8]) {
            const s = await deployStack();
            legacyFees(s.bc);
            await wire(s);
            const buyer = await s.bc.treasury('buyer');
            const noise = await s.bc.treasury('noise');
            for (let i = 0; i < 8; i++) await register(s, NAMES[i], 2, buyer);
            for (let i = 0; i < extraCommits; i++)
                await noise.send({ to: s.registrar, value: GRAM('0.05'),
                    body: commitBody(BigInt('0x' + createHash('sha256').update('n' + i).digest('hex'))) });

            const name = NAMES[20], h = regNameHash(name), content = uriSuffixCell(name), salt = 0x5a17n;
            const cBefore = await stateCells(s.bc, s.registrar);
            const cm = await buyer.send({ to: s.registrar, value: GRAM('0.1'), bounce,
                body: commitBody(commitmentHash(h, salt, buyer.address)) });
            const cAfterCommit = await stateCells(s.bc, s.registrar);
            s.bc.now! += 120;

            // pin the ceiling AT the post-commit state: no further growth allowed.
            setAccStateCells(s.bc, cAfterCommit);
            console.log(`\n  [bounce=${bounce}, ${extraCommits} noise commits] ` +
                `${cBefore} -> ${cAfterCommit} cells on Commit (+${cAfterCommit - cBefore}); ceiling pinned at ${cAfterCommit}`);

            const price = await num(s.bc, s.registrar, 'priceRegister', [2n, 1n]);
            const ops = await registerOps(s.bc, s.registrar, name);
            const pay = price + ops + GRAM('1');
            const before = await bal(s.bc, buyer.address);
            const rv = await buyer.send({ to: s.registrar, value: pay, bounce,
                body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1,
                    newOwner: buyer.address, name, content,
                    signature: attest(h, 2, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) });
            const ph = phases(rv, s.registrar)[0];
            const outs = rv.transactions
                .filter((t: any) => t.address?.toString(16).padStart(64, '0') === s.registrar.hash.toString('hex'))
                .reduce((n: number, t: any) => n + (t.outMessages?.size ?? 0), 0);
            const bounced = rv.transactions.filter((t: any) => (t.inMessage?.info as any)?.bounced).length;
            const spent = before - (await bal(s.bc, buyer.address));
            console.log(`    REVEAL paid ${(Number(pay) / 1e9).toFixed(6)}: ${J(ph)}`);
            const gotName = await num(s.bc, s.registrar, 'isRegistered', [h]);
            console.log(`      out-msgs ${outs}  bounced ${bounced}  buyer NET SPEND ` +
                `${(Number(spent) / 1e9).toFixed(9)} GRAM  cells now ${await stateCells(s.bc, s.registrar)}  ` +
                `isRegistered=${gotName}`);
            expect(ph.actionResult).toBe(0);        // the REVEAL does NOT trip the ceiling
            expect(gotName).toBe(-1n);              // the buyer gets the name they paid for

            // and a FRESH commit at the same pinned ceiling
            const b2 = await s.bc.treasury('buyer2');
            const before2 = await bal(s.bc, b2.address);
            const cm2 = await b2.send({ to: s.registrar, value: GRAM('0.1'), bounce,
                body: commitBody(BigInt('0x' + createHash('sha256').update('fresh').digest('hex'))) });
            const ph2 = phases(cm2, s.registrar)[0];
            const bounced2 = cm2.transactions.filter((t: any) => (t.inMessage?.info as any)?.bounced).length;
            console.log(`    COMMIT 0.1 GRAM at the ceiling: ${J(ph2)}`);
            const lost = before2 - (await bal(s.bc, b2.address));
            console.log(`      bounced ${bounced2}  committer NET LOSS ${(Number(lost) / 1e9).toFixed(9)} GRAM ` +
                `of the 0.1 sent  (isCommitted=${await num(s.bc, s.registrar, 'commitmentAt', [BigInt('0x' + createHash('sha256').update('fresh').digest('hex'))]).catch(() => '?')})`);
            expect(ph2.exit).toBe(0);
            expect(ph2.actionResult).toBe(50);
            expect(bounced2).toBe(bounce ? 1 : 0);
          }
        }
    });

    it('C4-3 — does the lowered ceiling behave like the real one? (control: it is enforced at all)', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const base = await stateCells(s.bc, s.registrar);
        setAccStateCells(s.bc, Math.max(1, base - 10));
        console.log(`\n  ceiling set BELOW the registrar's own state (${base} cells -> limit ${readAccStateCells(s.bc)})`);
        // R24-4 made `wire()` TWO messages and it returns the second one (the
        // AnnounceMinter, addressed to the collection), so the registrar arm this
        // control reads is not in that result any more. The probe is the STAGING
        // message on its own — a plain admin write to the registrar's c4, which
        // is exactly what a lowered cell ceiling has to reject.
        const r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(s.collection) });
        console.log(`  SetNftCollection now: ${J(phases(r, s.registrar)[0])}`);
        expect(phases(r, s.registrar)[0].actionResult).toBe(50);
        console.log(`  => offset ${P43_ACC_CELLS_OFFSET} of param 43 IS the enforced max_acc_state_cells.`);
    });

    it('C4-4 — the sweep bounty against the commitment flood', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        await wire(s);
        const spammer = await s.bc.treasury('spam');
        const sweeper = await s.bc.treasury('sweeper');
        const K = 32;
        for (let i = 0; i < K; i++)
            await spammer.send({ to: s.registrar, value: GRAM('0.05'),
                body: commitBody(BigInt('0x' + createHash('sha256').update('sw-' + i).digest('hex'))) });
        const cells0 = await stateCells(s.bc, s.registrar);
        s.bc.now! += 86400 + 60;      // past commitMaxAge
        const swBefore = await bal(s.bc, sweeper.address);
        for (let i = 0; i < K; i++)
            await sweeper.send({ to: s.registrar, value: GRAM('0.02'),
                body: sweepCommitmentBody(BigInt('0x' + createHash('sha256').update('sw-' + i).digest('hex'))) });
        const profit = (await bal(s.bc, sweeper.address)) - swBefore;
        const cells1 = await stateCells(s.bc, s.registrar);
        console.log(`\n  ${K} commitments cost the spammer ${(K * 0.05).toFixed(2)} GRAM; state ${cells0} -> ${cells1} cells`);
        console.log(`  a sweeper clearing all ${K} nets ${(Number(profit) / 1e9).toFixed(9)} GRAM ` +
            `(${(Number(profit) / 1e9 / K).toFixed(6)} GRAM each) with 0 auction lots`);
        console.log(`  => holding the ceiling costs ~0.05 GRAM/commitment per commitMaxAge window ` +
            `against a paid cleaner.`);
    });
});
