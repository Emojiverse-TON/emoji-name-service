// R30-reread P10. The remaining loose ends.
//
//  a) R17-9 / R17-20 gave the REGISTRAR's three config addresses a
//     self-reference guard (ERR_SELF_REFERENCE). The COLLECTION's three
//     (`admin`, `minter`, `dns.resolver`) only checked `hash != 0`. Is
//     `SetMinter(self)` accepted, and what does `AnnounceMinter` then do?
//     ANSWERED AND FIXED: it was accepted (exit 0) and AnnounceMinter then ran a
//     543-transaction self-ping-pong. R31-3 gave `SetMinter` and `ChangeAdmin`
//     the registrar's 467. `SetResolver` deliberately keeps NO such guard — that
//     slot pointing at the collection is the required launch wiring.
//  b) R24-5's `liveCommitments` is maintained at exactly three sites. Drive all
//     three (Commit / Reveal / SweepCommitment) plus the re-stamp path and check
//     `stateBudget()` never drifts from the truth.
//  c) R23-EMJ: a BARE zone label under either spelling answers as the zone.
//  d) the collection's `else`/`rejectAndRefund` arms had no incoming-
//     RejectedRefund guard (the registrar grew one in R25-6b). Is an item<->
//     collection exchange reachable? IT WAS, and R31-2 closed it: the item, the
//     collection and the resolver all decline an incoming 0x7e3a11c5 now, and
//     `rejectAndRefund` additionally early-returns on its own address.
import { describe, it, beforeAll, expect } from 'vitest';
import { Address, beginCell, toNano, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    deployStack, Stack, wireCollection, regNameHash, nameCell, uriSuffixCell,
    attest, sigUntil, registerOps, exitOf, rejectionCode, stateBudget,
} from '../../../tests/_fixture';
import {
    commitBody, revealBody, commitmentHash, sweepCommitmentBody,
    DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
} from '../../../wrappers/EmojiRegistrarV4';
import { setMinterBody, announceMinterBody } from '../../../wrappers/EmojiNft';

describe('R30 P10 — loose ends', () => {
    let s: Stack;
    beforeAll(async () => { s = await deployStack({}); await wireCollection(s as any); });

    // Was 'a · collection SetMinter(self) — no self-reference guard', report-only
    // (`expect(typeof e).toBe('number')`). R31-3 added the guard, so this is a
    // real pin now. Pre-R31 measurement, collection 650EAADF5DFC425A:
    // SetMinter(self) -> exit 0, `minter()` == THE COLLECTION ITSELF, and the
    // AnnounceMinter that followed ran a 543-transaction self-ping-pong.
    it('a · collection SetMinter(self) is REFUSED 467 and the minter is untouched', async () => {
        // fresh stack so we do not poison the shared one
        const t = await deployStack({});
        await wireCollection(t as any);
        const before = (await t.bc.runGetMethod(t.collection, 'minter', []));
        const wasMinter = (before.stack[0] as any).cell.beginParse().loadAddress().toString();
        const r = await t.admin.send({ to: t.collection, value: toNano('0.2'),
            body: setMinterBody(t.collection) });
        const e = exitOf(r, t.collection);
        const m = await t.bc.runGetMethod(t.collection, 'minter', []);
        const now = (m.stack[0] as any).cell.beginParse().loadAddress().toString();
        console.log('SetMinter(self) exit', e, '(pre-R31: 0)  minter now =',
                    now === t.collection.toString() ? 'THE COLLECTION ITSELF' : now);
        expect(e, 'ERR_SELF_REFERENCE').toBe(467);
        expect(now, 'the minter slot must not have moved').toBe(wasMinter);
        expect(now).not.toBe(t.collection.toString());
        // and with a real minter, AnnounceMinter is one ordinary relay.
        const a = await t.admin.send({ to: t.collection, value: toNano('0.2'),
            body: announceMinterBody() });
        console.log('AnnounceMinter after the refusal:', a.transactions.length,
                    'transactions  (pre-R31, minter==self: 543)');
        expect(a.transactions.length).toBeLessThanOrEqual(8);
    }, 300_000);

    it('a2 · the registrar DOES guard the same shape (control)', async () => {
        const r = await s.admin.send({ to: s.registrar, value: toNano('0.2'),
            body: (await import('../../../wrappers/EmojiRegistrarV4')).setNftCollectionBody(s.registrar) });
        console.log('registrar SetNftCollection(self) exit', exitOf(r, s.registrar), '(expect 467)');
        expect(exitOf(r, s.registrar)).toBe(467);
    });

    it('b · liveCommitments across Commit / re-Commit / Reveal / Sweep', async () => {
        const u = await s.bc.treasury('p10u');
        const base = await stateBudget(s.bc, s.registrar);
        console.log('start          ', base);

        // three fresh commitments
        const hs = [1n, 2n, 3n].map((n) => commitmentHash(n, 42n, u.address));
        for (const c of hs) await u.send({ to: s.registrar, value: toNano('0.1'), body: commitBody(c) });
        let b = await stateBudget(s.bc, s.registrar);
        console.log('3 commits      ', b);
        expect(b.commitments).toBe(base.commitments + 3);

        // re-stamp an EXPIRED one: must NOT increment
        s.bc.now = (s.bc.now ?? 0) + DEFAULT_COMMIT_MAX_AGE + 10;
        const re = await u.send({ to: s.registrar, value: toNano('0.1'), body: commitBody(hs[0]) });
        b = await stateBudget(s.bc, s.registrar);
        console.log('re-stamp #0    ', b, 'exit', exitOf(re, s.registrar));
        expect(b.commitments).toBe(base.commitments + 3);

        // a DUPLICATE of a live one: refused, must not increment
        const dup = await u.send({ to: s.registrar, value: toNano('0.1'), body: commitBody(hs[0]) });
        b = await stateBudget(s.bc, s.registrar);
        console.log('duplicate #0   ', b, 'refund reason', rejectionCode(dup, s.registrar, u.address));
        expect(b.commitments).toBe(base.commitments + 3);

        // sweep the two that are now expired
        for (const c of [hs[1], hs[2]]) {
            const sw = await u.send({ to: s.registrar, value: toNano('0.05'), body: sweepCommitmentBody(c) });
            expect(exitOf(sw, s.registrar)).toBe(0);
        }
        b = await stateBudget(s.bc, s.registrar);
        console.log('after 2 sweeps ', b);
        expect(b.commitments).toBe(base.commitments + 1);

        // a real reveal consumes the last one
        const name = '🍕🍔';
        const h = regNameHash(name);
        const salt = 0x9911n;
        await u.send({ to: s.registrar, value: toNano('0.1'),
            body: commitBody(commitmentHash(h, salt, u.address)) });
        s.bc.now = (s.bc.now ?? 0) + DEFAULT_COMMIT_MIN_DELAY + 5;
        const content = uriSuffixCell(name);
        const sig = attest(h, 2, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, u.address);
        const ops = await registerOps(s.bc, s.registrar, name);
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
        const rr = await u.send({ to: s.registrar, value: price + ops + toNano('0.3'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1,
                sigValidUntil: sigUntil(s.bc), newOwner: u.address, referrer: null,
                rawName: nameCell(name), content, signature: sig }) });
        expect(rejectionCode(rr, s.registrar, u.address)).toBe(0);
        const after = await stateBudget(s.bc, s.registrar);
        console.log('after reveal   ', after, '(reveal must be cell-NEUTRAL: -1 commitment +1 name)');
        expect(after.commitments).toBe(base.commitments + 1);   // the re-stamped #0 survives
        expect(after.names).toBe(base.names + 1);
    }, 600_000);

    it('c · a bare zone label answers as the ZONE under every parent shape', async () => {
        const bytes = (arr: number[]) => { const b = beginCell(); for (const x of arr) b.storeUint(x, 8); return b.endCell(); };
        const A = (str: string) => [...Buffer.from(str, 'utf8')];
        const cases: [string, number[]][] = [
            ['"\\0emoji\\0"',  [0, ...A('emoji'), 0]],
            ['"\\0emj\\0"',    [0, ...A('emj'), 0]],
            ['"emoji\\0"',     [...A('emoji'), 0]],
            ['"emj\\0"',       [...A('emj'), 0]],
            ['"\\0"',          [0]],
        ];
        for (const [label, arr] of cases) {
            const cell = bytes(arr);
            const r = await s.bc.runGetMethod(s.collection, 'dnsresolve',
                [{ type: 'slice', cell } as any, { type: 'int', value: 0n } as any]);
            const bits = Number((r.stack[0] as any).value);
            console.log(`${label.padEnd(14)} -> bits=${bits}/${cell.bits.length} value=${(r.stack[1] as any).type}`);
            expect((r.stack[1] as any).type).toBe('null');       // no delegation, no records
            expect(bits).toBe(cell.bits.length);                  // resolved, as the zone
        }
    });

    // Was 'd · the collection has no incoming-RejectedRefund guard; the registrar
    // does', asserting `answered(collection) === true`. That WAS the finding: on
    // collection 650EAADF5DFC425A the collection answered a RejectedRefund with a
    // rejection of its own, which is the half of the R17-36 ping-pong the
    // registrar had closed in R25-6b and the other three contracts had not.
    // R31-2 gave the item, the collection and the resolver the same rule, so all
    // four now stop dead on an incoming 0x7e3a11c5.
    it('d · NEITHER the collection NOR the registrar answers an incoming RejectedRefund', async () => {
        const REJ = 0x7e3a11c5;
        const body = beginCell().storeUint(REJ, 32).storeUint(0, 64).storeUint(465, 32).endCell();
        const u = await s.bc.treasury('p10rej');
        const answered = (res: any, from: Address) => res.transactions.some((t: any) =>
            t.address?.toString(16).padStart(64, '0') === from.hash.toString('hex')
            && [...t.outMessages.values()].length > 0);
        const rc = await u.send({ to: s.collection, value: toNano('0.3'), body, sendMode: 1, bounce: false } as any);
        console.log('collection given a RejectedRefund: txs', rc.transactions.length,
                    'exit', exitOf(rc, s.collection), 'answered back?', answered(rc, s.collection),
                    ' (pre-R31: true, 3 txs)');
        const rr = await u.send({ to: s.registrar, value: toNano('0.3'), body, sendMode: 1, bounce: false } as any);
        console.log('registrar  given a RejectedRefund: txs', rr.transactions.length,
                    'exit', exitOf(rr, s.registrar), 'answered back?', answered(rr, s.registrar));
        expect(answered(rr, s.registrar)).toBe(false);   // R25-6b
        expect(answered(rc, s.collection)).toBe(false);  // R31-2
        // the exchange is two transactions — wallet -> peer, and stop.
        expect(rc.transactions.length).toBe(2);
        expect(rr.transactions.length).toBe(2);
    });
});
