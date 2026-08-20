// R30-reread P2. Every arm whose struct is `{ queryId }` and whose queryId is
// NEVER READ has no shape guard by construction. Does Tolk's lazy union parse
// still underflow on a 32-bit body? And the arms that DO read a field but are
// gated behind a sender check — is the guard really first?
//
// Also: the one arm where the shape guard USED to be conditional on the SENDER
// (registrar CancelAuction) — a guard the admin could walk past. R31 hoisted it
// above `isAdminCancel` and made it unconditional, so the last two tests in this
// file are now regression pins rather than finding demonstrations. Their pre-R31
// measurements are recorded inline.
import { describe, it, beforeAll, expect } from 'vitest';
import { beginCell, Address, toNano } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, Stack, wireCollection, exitOf, rejectionReason } from '../../../tests/_fixture';

const op = (n: number) => beginCell().storeUint(n, 32).endCell();
const opq = (n: number) => beginCell().storeUint(n, 32).storeUint(0, 64).endCell();

/** value the sender actually got back, net of what they sent */
function netToSender(res: any, sender: Address): bigint {
    let got = 0n;
    for (const t of res.transactions) {
        for (const m of t.outMessages.values()) {
            if (m.info.dest?.toString() === sender.toString()) got += (m.info as any).value?.coins ?? 0n;
        }
    }
    return got;
}

describe('R30 P2 — bare-op arms and 32-bit bodies', () => {
    let s: Stack;
    let user: SandboxContract<TreasuryContract>;
    beforeAll(async () => {
        s = await deployStack({});
        await wireCollection(s as any);
        user = await s.bc.treasury('r30user');
    });

    // ---- registrar: ops declared `{ queryId }` whose queryId is never read ----
    const REG_BARE: [string, number][] = [
        ['AcceptAdminTransfer', 0x00000021],
        ['CancelAdminTransfer', 0x00000022],
        ['CancelSigner',        0x00000007],
        ['LockPrices',          0x0000004e],
        ['LockImports',         0x0000004f],
        ['LockNormalizationPolicy', 0x00000049],
        ['CancelNftCollection', 0x0000002b],
    ];
    for (const [name, code] of REG_BARE) {
        it(`registrar ${name} with a 32-bit body (stranger, NON-bounceable)`, async () => {
            const r = await user.send({ to: s.registrar, value: toNano('0.2'),
                body: op(code), sendMode: 1, bounce: false } as any);
            const exit = exitOf(r, s.registrar);
            const back = netToSender(r, user.address);
            const reason = rejectionReason(r, user.address);
            console.log(`${name.padEnd(24)} exit=${exit} refundReason=${reason} returned=${back}`);
        });
    }

    // ---- resolver: same shape ----
    const RES_BARE: [string, number][] = [
        ['AcceptAdmin',     0x94e81069],
        ['CancelAdmin',     0x94e8106a],
        ['ApplyRegistrar',  0xe5366d8c],
        ['CancelRegistrar', 0xe5366d8d],
        ['LockHandover',    0xe5366d8e],
    ];
    for (const [name, code] of RES_BARE) {
        it(`resolver ${name} with a 32-bit body (stranger, NON-bounceable)`, async () => {
            const r = await user.send({ to: s.resolver, value: toNano('0.2'),
                body: op(code), sendMode: 1, bounce: false } as any);
            console.log(`resolver ${name.padEnd(18)} exit=${exitOf(r, s.resolver)} returned=${netToSender(r, user.address)}`);
        });
    }

    // ---- collection: same shape ----
    const COL_BARE: [string, number][] = [
        ['AcceptAdmin',    0x94e81069],
        ['CancelAdmin',    0x94e8106a],
        ['ApplyMinter',    0x61b4dd36],
        ['CancelMinter',   0x61b4dd37],
        ['LockHandover',   0x61b4dd38],
        ['ApplyResolver',  0x61b4dd3b],
        ['CancelResolver', 0x61b4dd3c],
        ['ApplyContent',   0x72c5ee47],
        ['CancelContent',  0x72c5ee48],
        ['ApplyRoyalty',   0x83d6ff58],
        ['CancelRoyalty',  0x83d6ff59],
    ];
    for (const [name, code] of COL_BARE) {
        it(`collection ${name} with a 32-bit body (stranger, NON-bounceable)`, async () => {
            const r = await user.send({ to: s.collection, value: toNano('0.2'),
                body: op(code), sendMode: 1, bounce: false } as any);
            console.log(`collection ${name.padEnd(16)} exit=${exitOf(r, s.collection)} returned=${netToSender(r, user.address)}`);
        });
    }

    // ---- the conditional guard: registrar CancelAuction, ADMIN path ----
    // Was 'the shape guard is skipped for the ADMIN', asserting adminExit === 9.
    // Pre-R31 (registrar B14FE09011DBA7E4): stranger exit 0 / reason 468 /
    // 0.199460532 back; ADMIN exit 9 / no reason / 0 back, because the guard read
    // `!isAdminCancel && bits != 352` and `msg.nameHash` then underflowed. R31
    // hoisted it and dropped the condition, so both rows are identical now.
    it('registrar CancelAuction: the shape guard covers the ADMIN too', async () => {
        // stranger, short body -> guarded (468 refund)
        const strangerShort = await user.send({ to: s.registrar, value: toNano('0.2'),
            body: opq(0x00000043), sendMode: 1, bounce: false } as any);
        const strangerReason = rejectionReason(strangerShort, user.address);
        console.log('stranger short CancelAuction  exit=', exitOf(strangerShort, s.registrar),
                    'reason=', strangerReason, 'returned=', netToSender(strangerShort, user.address));

        // admin, SAME short body -> the SAME guard, no `msg.<field>` read at all
        const adminShort = await s.admin.send({ to: s.registrar, value: toNano('0.2'),
            body: opq(0x00000043), sendMode: 1, bounce: false } as any);
        const adminExit = exitOf(adminShort, s.registrar);
        const adminReason = rejectionReason(adminShort, s.admin.address);
        console.log('ADMIN    short CancelAuction  exit=', adminExit,
                    'reason=', adminReason,
                    'returned=', netToSender(adminShort, s.admin.address),
                    ' (pre-R31: exit 9, reason null, returned 0)');
        expect(strangerReason).toBe(468);
        expect(adminExit, 'no bare cell-underflow on the admin path').toBe(0);
        expect(adminReason, 'ERR_BAD_BODY, the same code the stranger gets').toBe(468);
    });

    // Was '…: is the value absorbed?' with no assertion at all. It is not
    // absorbed any more, so this is a pin. Pre-R31 the registrar's balance grew
    // by the whole 1 GRAM on this message and nothing came back.
    it('registrar CancelAuction admin short body, bounce=false: the value is NOT absorbed', async () => {
        const before = (await s.bc.getContract(s.registrar)).balance;
        const r = await s.admin.send({ to: s.registrar, value: toNano('1'),
            body: opq(0x00000043), sendMode: 1, bounce: false } as any);
        const after = (await s.bc.getContract(s.registrar)).balance;
        const back = netToSender(r, s.admin.address);
        console.log('registrar balance delta on the admin short CancelAuction:', after - before,
                    'returned to admin:', back, ' (pre-R31: +1 GRAM kept, 0 returned)');
        expect(after - before).toBe(0n);
        expect(back).toBeGreaterThan(toNano('0.99'));
    });
});
