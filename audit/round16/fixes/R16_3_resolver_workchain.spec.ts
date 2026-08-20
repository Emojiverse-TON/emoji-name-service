import { announceMinterBody } from '../../../wrappers/EmojiNft';
// R16-3 · REGRESSION PIN — `AddResolver` REFUSES A NON-BASECHAIN RESOLVER.
//
// The finding, restated so the pins below are legible:
//
//   The basechain-payout family has four members and only three had the guard.
//   F-11 blocks a masterchain REFERRER, R7-17 blocks a masterchain PARTNER, and
//   R16V-1 (the sibling spec next to this one) now blocks a masterchain BIDDER.
//   `syncAllResolvers` fans out with the identical
//   `SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_IGNORE_ERRORS`, on the identical
//   events — every registration, renewal, permanent upgrade, auction settlement
//   and OwnerSynced relay — and `AddResolver` accepted any address at all.
//
//   The asymmetry is what makes it a value bug rather than a preference: the
//   registrar CHARGES the buyer a flat `SYNC_VALUE` (0.012 GRAM) per resolver via
//   `opsBudgetRegister`, regardless of where the resolver lives, but PAYS the real
//   forward fee out of its own float. A masterchain resolver's forward fee is
//   ~10-25x a basechain one, so the difference is a permanent per-sale subsidy
//   that never appears as an error, because the send is also IGNORE_ERRORS.
//
//   Measured before the fix at R13-1's worst case (a long name at the tier floor,
//   one resolver): the registrar netted 0.162799927 GRAM on the sale with a
//   BASECHAIN resolver against 0.112371127 GRAM with a MASTERCHAIN one — a
//   0.050428800 GRAM/sale bleed. R13-1's "every tier at its floor is still
//   positive" property survived either way, which is why this is rated LOW: it is
//   the pattern's missing member, not a solvency break. Note that the masterchain
//   side of that measurement is no longer reproducible ON PURPOSE — the guard is
//   the reason — so block B below measures the BASECHAIN side and pins that it is
//   unchanged.
//
//   `LAUNCH_READINESS` says `AddResolver` — NEVER and preflight D-1 is a
//   FAIL-severity check that `resolverCount()` stayed 0, so on the shipped
//   posture this guard is unreachable. It exists for the day somebody stops
//   believing the runbook. Test C1 pins that posture so the guard's own
//   unreachability stays a fact rather than an assumption.
//
//   Admin-only, so it THROWS rather than refunding: R8-12 / R10-1 convert paid
//   PERMISSIONLESS paths to refund-and-return because real wallets strip the
//   bounce flag, and neither reason applies to an op only `st.admin` can send.
//   Same shape, same error and same reasoning as `SetPartner`, which is exactly
//   why A3 asserts the sibling still answers 461 too: a future edit to
//   `ERR_BAD_PARTNER_WC` or to `BASECHAIN` now breaks both together.
//
// Every message below is one the contract accepts from a real, funded wallet at
// the MAINNET fee schedule. `_rig.ts` is IMPORTED from audit/round16/refute-high,
// not copied.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, toNano } from '@ton/core';
import {
    deployStack, sigUntil, regNameHash, uriSuffixCell, exitOrRefusal, exitOf,
    registerOps, attest,
} from '../../../tests/_fixture';
import {
    addResolverBody, removeResolverBody, setPartnerBody, setNftCollectionBody,
    commitBody, commitmentHash, revealBody, DEFAULT_PRICES,
} from '../../../wrappers/EmojiRegistrarV4';
import { legacyFees, received, bal, getInt, g } from '../refute-high/_rig';

const ERR_NOT_ADMIN = 401;
const ERR_TOO_MANY_RESOLVERS = 454;         // V7-16, the check one line BELOW the new guard
const ERR_BAD_PARTNER_WC = 461;             // the basechain-payout family's code
const MAX_RESOLVERS = 3;                    // mirror of the contract constant
const SYNC_VALUE = 12000000n;               // 0.012 GRAM per resolver, per fan-out
const NAME = '\u{1F680}\u{1F319}';          // 🚀🌙, an ordinary 2-emoji registration
const NAMEH = regNameHash(NAME);

/** A masterchain address that is otherwise perfectly well formed — the ONLY
 *  thing wrong with it is the workchain, which is what makes it a clean probe. */
const mcAddr = (fill: number) => new Address(-1, Buffer.alloc(32, fill));
/** The same 32 bytes in the basechain, so A1 and B1 differ in one field. */
const bcAddr = (fill: number) => new Address(0, Buffer.alloc(32, fill));

const resolverCount = (s: any) => getInt(s.bc, s.registrar, 'resolverCount');

async function freshStack() {
    const s = await deployStack({ fund: '50' });
    legacyFees(s.bc);          // every nanoton figure printed below is a MAINNET figure
    await s.admin.send({ to: s.registrar, value: toNano('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: toNano('0.2'), body: announceMinterBody() });
    return s;
}

// ===========================================================================
// A · the vulnerability pins
// ===========================================================================
describe('R16-3 · a MASTERCHAIN resolver is refused', () => {
    let S: any, SNAP: any;

    beforeAll(async () => {
        S = await freshStack();
        SNAP = S.bc.snapshot();
    }, 900000);

    it('A1 AddResolver with a masterchain address throws 461 and resolverCount() is unmoved', async () => {
        await S.bc.loadFrom(SNAP);
        const before = await resolverCount(S);
        const mc = mcAddr(0x11);

        const res = await S.admin.send({ to: S.registrar, value: toNano('0.2'),
            body: addResolverBody(mc) });
        const code = exitOf(res, S.registrar);
        const after = await resolverCount(S);

        console.log(`\n[A1] AddResolver(${mc.toString()})`);
        console.log(`     workchain ${mc.workChain} -> compute exit ${code} (461 = ERR_BAD_PARTNER_WC)`);
        console.log(`     resolverCount() ${before} -> ${after}`);

        // THE FINDING, INVERTED. If this were 0 the masterchain resolver is in the
        // set, and from that moment every registration, renewal, MakePermanent,
        // SettleAuction and OwnerSynced relay pays a ~10-25x forward fee out of
        // the registrar's own float while still charging the buyer a flat
        // SYNC_VALUE.
        expect(code, 'the masterchain resolver is refused').toBe(ERR_BAD_PARTNER_WC);
        // Admin-only, so this is a THROW — the assert must abort the transaction,
        // not fall through to a refund path that would still write the config.
        expect((res.transactions.find((t: any) =>
            t.inMessage?.info?.dest?.toString() === S.registrar.toString())?.description as any)?.aborted,
            'and it aborts, so no storage write survives it').toBe(true);
        // The state read that matters: a throw that still committed would leave
        // the count at 1 and the bleed would be live regardless of the exit code.
        expect(after, 'resolverCount() is unmoved').toBe(before);
        expect(after, 'and is still zero').toBe(0n);
    }, 900000);

    it('A2 ordering: a NON-ADMIN masterchain AddResolver is refused as NOT_ADMIN, not as workchain', async () => {
        await S.bc.loadFrom(SNAP);
        const stranger = await S.bc.treasury('strangerA2', { balance: toNano('100') });

        const res = await stranger.send({ to: S.registrar, value: toNano('0.2'),
            body: addResolverBody(mcAddr(0x22)) });
        const code = exitOf(res, S.registrar);
        console.log(`\n[A2] a stranger sends AddResolver(masterchain) -> exit ${code}`
                  + ` (401 = ERR_NOT_ADMIN, NOT 461); resolverCount() ${await resolverCount(S)}`);

        // The new guard was inserted AFTER `assert(in.senderAddress == st.admin)`,
        // and it has to stay there. If it moved above, a stranger would learn which
        // of the two rules they broke, and — more to the point — the authorization
        // check would no longer be the first thing the handler does, which is the
        // invariant every admin op in this contract shares.
        expect(code, 'authorization is still decided before the payload is inspected')
            .toBe(ERR_NOT_ADMIN);
        expect(code, 'specifically not the workchain code').not.toBe(ERR_BAD_PARTNER_WC);
        expect(await resolverCount(S), 'and nothing is added either way').toBe(0n);
    }, 900000);

    it('A3 symmetry: SetPartner with a masterchain address is still 461 (the pattern this mirrors)', async () => {
        await S.bc.loadFrom(SNAP);
        const mc = mcAddr(0x33);
        const res = await S.admin.send({ to: S.registrar, value: toNano('0.2'),
            body: setPartnerBody(mc, 500) });
        const code = exitOf(res, S.registrar);
        const share = (await S.bc.runGetMethod(S.registrar, 'partnerShare')).stackReader.readNumber();

        console.log(`\n[A3] SetPartner(masterchain, 500 bps) -> exit ${code}; partnerShare total ${share} bps`);
        console.log(`     AddResolver(masterchain) -> ${exitOf(await S.admin.send({ to: S.registrar,
            value: toNano('0.2'), body: addResolverBody(mc) }), S.registrar)}`
                  + ` — the two siblings answer with the SAME constant`);

        // R7-17's pin, restated here on purpose. R16-3 is one line copied from
        // SetPartner; keeping both assertions in this file means a later edit to
        // ERR_BAD_PARTNER_WC or to BASECHAIN cannot silently loosen one member of
        // the family while the other's own suite still passes.
        expect(code, 'the partner guard still answers 461').toBe(ERR_BAD_PARTNER_WC);
        expect(share, 'and no partner share is booked').toBe(0);
        expect(exitOf(await S.admin.send({ to: S.registrar, value: toNano('0.2'),
            body: addResolverBody(mc) }), S.registrar),
            'the resolver guard answers the identical code').toBe(ERR_BAD_PARTNER_WC);
    }, 900000);
});

// ===========================================================================
// B · the no-over-fix controls — a basechain resolver still works END TO END
// ===========================================================================
describe('R16-3 · a BASECHAIN resolver is untouched (no over-fix)', () => {
    let S: any, SNAP: any;

    beforeAll(async () => {
        // deliberately the SAME mainnet fee schedule as block A, so the only
        // difference between the two describes is the resolver's workchain.
        S = await freshStack();
        SNAP = S.bc.snapshot();
    }, 900000);

    it('B1 AddResolver with a basechain address is accepted, fans out on a real sale, and RemoveResolver undoes it',
       async () => {
        await S.bc.loadFrom(SNAP);
        // the REAL EmojiResolverV2 deployed by the fixture, not a bare address —
        // so "it works" means the fan-out actually lands and the resolver answers.
        const add = await S.admin.send({ to: S.registrar, value: toNano('0.2'),
            body: addResolverBody(S.resolver) });
        const afterAdd = await resolverCount(S);

        // V7-16: re-adding an existing resolver is a no-op UPDATE and must stay
        // allowed. That branch sits directly below the new assert, so if the guard
        // had been written as an early `return` instead of a `throw` this is where
        // the count would drift.
        const readd = await S.admin.send({ to: S.registrar, value: toNano('0.2'),
            body: addResolverBody(S.resolver) });
        const afterReadd = await resolverCount(S);

        // ---- and now a real, paid registration through the fan-out
        const buyer = await S.bc.treasury('buyerB1', { balance: toNano('10000') });
        const content = uriSuffixCell(NAME);
        await buyer.send({ to: S.registrar, value: toNano('0.1'),
            body: commitBody(commitmentHash(NAMEH, 42n, buyer.address)) });
        S.bc.now! += 120;
        const ops = await registerOps(S.bc, S.registrar, NAME);
        const regBefore = await bal(S.bc, S.registrar);
        const sale = await buyer.send({ to: S.registrar, value: DEFAULT_PRICES.p2 + ops + toNano('1'),
            body: revealBody({ nameHash: NAMEH, salt: 42n, emojiCount: 2, numYears: 1,
                newOwner: buyer.address, name: NAME, content,
                signature: attest(NAMEH, 2, content, S.signer.secretKey, sigUntil(S.bc), S.registrar, buyer.address) }) });
        const regAfter = await bal(S.bc, S.registrar);
        const toResolver = received(sale, S.resolver);
        const resolverExit = exitOf(sale, S.resolver);
        const resolved = (await S.bc.runGetMethod(S.resolver, 'name_owner',
            [{ type: 'int', value: NAMEH } as any])).stackReader.readAddressOpt();

        const rm = await S.admin.send({ to: S.registrar, value: toNano('0.2'),
            body: removeResolverBody(S.resolver) });
        const afterRm = await resolverCount(S);

        console.log(`\n[B1] AddResolver(${S.resolver.toString()}) workchain 0 -> exit`
                  + ` ${exitOf(add, S.registrar)}; resolverCount() 0 -> ${afterAdd}`);
        console.log(`     re-adding the same address -> exit ${exitOf(readd, S.registrar)},`
                  + ` resolverCount() still ${afterReadd} (V7-16 no-op update)`);
        console.log(`     paid registration of ${NAME} at price ${g(DEFAULT_PRICES.p2)} + ops ${g(ops)}:`);
        console.log(`       registrar ${exitOrRefusal(sale, S.registrar)},`
                  + ` resolver ${resolverExit}, fan-out value ${toResolver.toString()} nanoton`
                  + ` (${g(toResolver)} GRAM, SYNC_VALUE ${g(SYNC_VALUE)})`);
        const net = regAfter - regBefore;
        const opsSurplus = net - DEFAULT_PRICES.p2;
        console.log(`       registrar balance ${g(regBefore)} -> ${g(regAfter)}`
                  + ` (net ${net.toString()} nanoton = ${g(net)} GRAM)`);
        console.log(`       >>> OPS SURPLUS over the ${g(DEFAULT_PRICES.p2)} sale price:`
                  + ` ${opsSurplus.toString()} nanoton (${g(opsSurplus)} GRAM) — what is left of the`
                  + ` ${g(ops)} ops budget after gas, the mint and the basechain fan-out.`);
        console.log(`       (this is an ORDINARY 2-emoji sale at the default price, not R13-1's`
                  + ` worst case; the audit's worst-case pair was 0.162799927 basechain vs`
                  + ` 0.112371127 masterchain, and the masterchain side is now unreachable BY DESIGN)`);
        console.log(`       resolver name_owner() -> ${resolved?.toString() ?? 'NOTHING'}`
                  + ` (buyer ${buyer.address.toString()})`);
        console.log(`     RemoveResolver -> exit ${exitOf(rm, S.registrar)},`
                  + ` resolverCount() ${afterReadd} -> ${afterRm}`);

        // THE OVER-FIX CONTROL. `BASECHAIN` is 0 and a mis-written comparison
        // (`==` for `!=`, or checking the registrar's own workchain) turns this
        // guard into "no resolver may ever be added", which nothing else in the
        // repo would catch because the shipped posture has zero resolvers.
        expect(exitOf(add, S.registrar), 'a basechain resolver is accepted').toBe(0);
        expect(afterAdd, 'resolverCount() increments').toBe(1n);
        expect(exitOf(readd, S.registrar), 'and re-adding it is still allowed').toBe(0);
        expect(afterReadd, 'without double-counting').toBe(1n);

        // "Works" has to mean the fan-out lands, not just that the dict grew. If
        // the guard broke the config write in some subtler way, the sale would
        // still return 0 and only this would notice.
        expect(exitOrRefusal(sale, S.registrar), 'the registration itself succeeds').toBe(0);
        expect(toResolver, 'the resolver is paid exactly SYNC_VALUE per fan-out').toBe(SYNC_VALUE);
        expect(resolverExit, 'and the SyncNameOwner lands').toBe(0);
        expect(resolved!.toString(), 'the resolver now answers with the buyer').toBe(buyer.address.toString());
        // The value property this finding was rated against (R13-1): with a
        // resolver attached the buyer's OPS BUDGET must still cover the whole
        // fan-out, so the registrar keeps the entire sale price and then some. A
        // negative surplus is the shape of the bleed the masterchain case caused —
        // measured here on the side that is still reachable.
        expect(opsSurplus, 'the ops budget covers the basechain fan-out with margin')
            .toBeGreaterThan(0n);
        expect(net, 'so the registrar keeps the whole sale price').toBeGreaterThan(DEFAULT_PRICES.p2);

        expect(exitOf(rm, S.registrar), 'RemoveResolver still works on it').toBe(0);
        expect(afterRm, 'and the count returns to zero').toBe(0n);
    }, 900000);

    it('B2 the MAX_RESOLVERS bound one line below the new guard still fires', async () => {
        await S.bc.loadFrom(SNAP);
        const codes: (number | undefined)[] = [];
        // three distinct BASECHAIN addresses — the guard must let all three past,
        // and the V7-16 bound must stop the fourth.
        for (let i = 1; i <= MAX_RESOLVERS; i++) {
            codes.push(exitOf(await S.admin.send({ to: S.registrar, value: toNano('0.2'),
                body: addResolverBody(bcAddr(i)) }), S.registrar));
        }
        const atCeiling = await resolverCount(S);
        const fourth = exitOf(await S.admin.send({ to: S.registrar, value: toNano('0.2'),
            body: addResolverBody(bcAddr(MAX_RESOLVERS + 1)) }), S.registrar);
        const afterFourth = await resolverCount(S);

        console.log(`\n[B2] three basechain resolvers -> exits [${codes.join(', ')}],`
                  + ` resolverCount() ${atCeiling} (MAX_RESOLVERS ${MAX_RESOLVERS})`);
        console.log(`     a fourth -> exit ${fourth} (454 = ERR_TOO_MANY_RESOLVERS,`
                  + ` NOT 461); resolverCount() still ${afterFourth}`);

        // If the workchain assert had been placed after the bound — or had somehow
        // short-circuited it — the fourth basechain address would be admitted and
        // the settle fan-out could exceed the action limit V7-16 exists to bound.
        expect(codes, 'all three basechain resolvers are accepted').toEqual([0, 0, 0]);
        expect(atCeiling, 'up to the ceiling').toBe(BigInt(MAX_RESOLVERS));
        expect(fourth, 'the fourth is refused on the BOUND, not on the workchain')
            .toBe(ERR_TOO_MANY_RESOLVERS);
        expect(afterFourth, 'and the set does not grow').toBe(BigInt(MAX_RESOLVERS));
    }, 900000);
});

// ===========================================================================
// C · the shipped posture, so the guard's unreachability stays a measured fact
// ===========================================================================
describe('R16-3 · the launch posture is unaffected', () => {
    it('C1 a freshly deployed registrar has resolverCount() == 0', async () => {
        const s = await freshStack();
        const count = await resolverCount(s);
        console.log(`\n[C1] fresh deploy: resolverCount() ${count}`
                  + `  (LAUNCH_READINESS: "AddResolver — NEVER"; preflight D-1 is FAIL-severity on this)`);
        // This is what makes R16-3 a LOW rather than a MEDIUM: on the shipped
        // configuration the guarded path is never taken. If this ever became
        // non-zero by default, the finding's severity would have to be re-rated
        // and preflight D-1 would already be failing.
        expect(count, 'nothing is wired at deploy time').toBe(0n);
    }, 900000);
});
