// R7Handover.spec.ts — the R7-11/R7-12 authority-handover machinery on the
// collection and the resolver, which had no coverage at all before this file.
//
// WHAT THIS PROTECTS
// ------------------
// Three slots decide who controls the namespace after deploy:
//
//   collection.admin     can rewrite collection-wide metadata and rotate minter
//   collection.minter    the only sender Mint accepts, and the destination of
//                        the item -> registrar ownership relay
//   resolver.registrar   can rebind ANY name to ANY owner and wipe records
//
// Each was a single un-timelocked admin message. R7-11 put all three behind the
// same fixed 48-hour stage-then-apply the registrar has used since V7-19, with
// one deliberate escape hatch — `LockHandover` — so deploy-time wiring is still
// instant. R7-12 then closed the gap where a departing admin could leave a
// pending change that fires under their successor.
//
// The design has four asymmetries, and each is tested here because each is a
// decision someone could "simplify" away:
//
//   1. BOOTSTRAP IS INSTANT. Before LockHandover, changes apply immediately.
//      Without this the deployer waits 48h between standing the contracts up
//      and wiring them together, with a half-live system in between.
//   2. LOCK IS ONE-WAY. No op clears it. A contract that can leave timelocked
//      mode has no timelock.
//   3. THE ADMIN SUCCESSOR ACCEPTS; THE MINTER/REGISTRAR IS APPLIED BY ANYONE.
//      An admin is a keyholder and can prove control by sending. A minter is a
//      contract and cannot, so its apply is permissionless — safe because only
//      the admin can stage it.
//   4. ACCEPTING THE ADMIN SLOT CLEARS THE OTHER PENDING SLOT (R7-12).
//
// What the timelock does NOT buy: it is not a defence against a stolen admin
// key on its own, because the thief holds the same cancel and re-stage rights.
// What it buys is 48 hours of PUBLIC NOTICE in `handover()` before any authority
// actually moves, which is what makes monitoring (V7-33) actionable rather than
// forensic.
import { describe, it, expect } from 'vitest';
import { Address } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, exitOf, Stack } from './_fixture';
import {
    changeAdminBody, setMinterBody, acceptAdminBody, cancelAdminBody,
    applyMinterBody, cancelMinterBody, lockHandoverBody, COLLECTION_HANDOVER_TIMELOCK,
} from '../wrappers/EmojiNft';
import {
    resolverChangeAdminBody, setResolverRegistrarBody, resolverAcceptAdminBody,
    resolverCancelAdminBody, applyRegistrarBody, cancelRegistrarBody,
    resolverLockHandoverBody, RESOLVER_HANDOVER_TIMELOCK,
} from '../wrappers/EmojiResolverV2';

const ERR_NOT_ADMIN = 401;
const ERR_ZERO_ADDRESS = 410;
const ERR_TIMELOCK_ACTIVE = 411;
const ERR_NOTHING_PENDING = 412;
const ERR_NOT_SUCCESSOR = 413;

const ZERO = new Address(0, Buffer.alloc(32, 0));

let s: Stack;
const stack = async () => { s = await deployStack({ fund: '200' }); };

/** (admin, pendingAdmin, pendingAdminAt, second, pendingSecond, pendingSecondAt, locked)
 *  `second` is `minter` on the collection and `registrar` on the resolver — the
 *  two contracts expose the identical getter shape on purpose, so one reader and
 *  one set of assertions covers both. */
async function handover(at: Address) {
    const r = await s.bc.runGetMethod(at, 'handover');
    const rd = r.stackReader;
    const admin = rd.readAddress();
    const pendingAdmin = rd.readAddressOpt();
    const pendingAdminAt = rd.readNumber();
    const second = rd.readAddress();
    const pendingSecond = rd.readAddressOpt();
    const pendingSecondAt = rd.readNumber();
    const locked = rd.readBoolean();
    return { admin, pendingAdmin, pendingAdminAt, second, pendingSecond, pendingSecondAt, locked };
}

/** Both contracts run the identical state machine behind different op names, so
 *  the whole suite is written once against this shape and run twice. */
interface Target {
    name: string;
    at: () => Address;
    timelock: number;
    changeAdmin: (a: Address) => any;
    accept: () => any;
    cancelAdmin: () => any;
    setSecond: (a: Address) => any;
    applySecond: () => any;
    cancelSecond: () => any;
    lock: () => any;
}

const COLLECTION: Target = {
    name: 'collection (admin + minter)',
    at: () => s.collection,
    timelock: COLLECTION_HANDOVER_TIMELOCK,
    changeAdmin: changeAdminBody, accept: acceptAdminBody, cancelAdmin: cancelAdminBody,
    setSecond: setMinterBody, applySecond: applyMinterBody, cancelSecond: cancelMinterBody,
    lock: lockHandoverBody,
};

const RESOLVER: Target = {
    name: 'resolver (admin + registrar)',
    at: () => s.resolver,
    timelock: RESOLVER_HANDOVER_TIMELOCK,
    changeAdmin: resolverChangeAdminBody, accept: resolverAcceptAdminBody,
    cancelAdmin: resolverCancelAdminBody,
    setSecond: setResolverRegistrarBody, applySecond: applyRegistrarBody, cancelSecond: cancelRegistrarBody,
    lock: resolverLockHandoverBody,
};

for (const T of [COLLECTION, RESOLVER]) {
    describe(`R7-11 · ${T.name}`, () => {

        // ---- 1. bootstrap ------------------------------------------------
        describe('before LockHandover: deploy-time wiring is instant', () => {
            it('the admin rotates both slots in one block, with no waiting', async () => {
                await stack();
                const realAdmin = await s.bc.treasury('realAdmin');
                const realSecond = await s.bc.treasury('realSecond');
                expect((await handover(T.at())).locked).toBe(false);

                expect(exitOf(await s.admin.send({
                    to: T.at(), value: GRAM('0.2'), body: T.setSecond(realSecond.address),
                }), T.at())).toBe(0);
                expect(exitOf(await s.admin.send({
                    to: T.at(), value: GRAM('0.2'), body: T.changeAdmin(realAdmin.address),
                }), T.at())).toBe(0);

                const h = await handover(T.at());
                expect(h.admin.toString()).toBe(realAdmin.address.toString());
                expect(h.second.toString()).toBe(realSecond.address.toString());
                // applied, not staged — nothing is left dangling for later
                expect(h.pendingAdmin).toBeNull();
                expect(h.pendingSecond).toBeNull();
                expect(h.pendingAdminAt).toBe(0);
                expect(h.pendingSecondAt).toBe(0);
            });

            it('bootstrap is not a hole: a stranger still cannot touch either slot', async () => {
                await stack();
                const mallory = await s.bc.treasury('mallory');
                expect(exitOf(await mallory.send({
                    to: T.at(), value: GRAM('0.2'), body: T.changeAdmin(mallory.address),
                }), T.at())).toBe(ERR_NOT_ADMIN);
                expect(exitOf(await mallory.send({
                    to: T.at(), value: GRAM('0.2'), body: T.setSecond(mallory.address),
                }), T.at())).toBe(ERR_NOT_ADMIN);
                expect(exitOf(await mallory.send({
                    to: T.at(), value: GRAM('0.2'), body: T.lock(),
                }), T.at())).toBe(ERR_NOT_ADMIN);
                expect((await handover(T.at())).admin.toString()).toBe(s.admin.address.toString());
            });

            it('R7-8 still applies during bootstrap: the zero address is refused', async () => {
                await stack();
                expect(exitOf(await s.admin.send({
                    to: T.at(), value: GRAM('0.2'), body: T.changeAdmin(ZERO),
                }), T.at())).toBe(ERR_ZERO_ADDRESS);
                expect(exitOf(await s.admin.send({
                    to: T.at(), value: GRAM('0.2'), body: T.setSecond(ZERO),
                }), T.at())).toBe(ERR_ZERO_ADDRESS);
                expect((await handover(T.at())).admin.toString()).toBe(s.admin.address.toString());
            });

            it('nothing can be accepted or applied while nothing is pending', async () => {
                await stack();
                const x = await s.bc.treasury('x');
                expect(exitOf(await x.send({ to: T.at(), value: GRAM('0.2'), body: T.accept() }),
                              T.at())).toBe(ERR_NOTHING_PENDING);
                expect(exitOf(await x.send({ to: T.at(), value: GRAM('0.2'), body: T.applySecond() }),
                              T.at())).toBe(ERR_NOTHING_PENDING);
                expect(exitOf(await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.cancelAdmin() }),
                              T.at())).toBe(ERR_NOTHING_PENDING);
                expect(exitOf(await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.cancelSecond() }),
                              T.at())).toBe(ERR_NOTHING_PENDING);
            });
        });

        // ---- 2. the lock -------------------------------------------------
        describe('LockHandover is one-way', () => {
            it('locking flips the mode and cannot be undone by any op', async () => {
                await stack();
                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.lock() });
                expect((await handover(T.at())).locked).toBe(true);

                // pulling it again is a harmless no-op, not a toggle
                expect(exitOf(await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.lock() }),
                              T.at())).toBe(0);
                expect((await handover(T.at())).locked).toBe(true);

                // and a full staged rotation to a NEW admin does not clear it —
                // the successor inherits a locked contract, which is the whole
                // point: the property survives the people.
                const next = await s.bc.treasury('next');
                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.changeAdmin(next.address) });
                s.bc.now! += T.timelock + 1;
                expect(exitOf(await next.send({ to: T.at(), value: GRAM('0.2'), body: T.accept() }),
                              T.at())).toBe(0);
                expect((await handover(T.at())).locked).toBe(true);
            });

            it('after locking, a change STAGES instead of applying', async () => {
                await stack();
                const next = await s.bc.treasury('next');
                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.lock() });

                const t0 = s.bc.now!;
                expect(exitOf(await s.admin.send({
                    to: T.at(), value: GRAM('0.2'), body: T.changeAdmin(next.address),
                }), T.at())).toBe(0);

                const h = await handover(T.at());
                expect(h.admin.toString()).toBe(s.admin.address.toString());     // UNCHANGED
                expect(h.pendingAdmin!.toString()).toBe(next.address.toString());
                expect(h.pendingAdminAt).toBe(t0 + T.timelock);                  // 48h, exactly
            });
        });

        // ---- 3. the staged admin path ------------------------------------
        describe('staged admin handover', () => {
            async function staged() {
                await stack();
                const next = await s.bc.treasury('next');
                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.lock() });
                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.changeAdmin(next.address) });
                return next;
            }

            it('the successor cannot accept one second early, and can one second late', async () => {
                const next = await staged();
                const readyAt = (await handover(T.at())).pendingAdminAt;

                s.bc.now = readyAt - 1;
                expect(exitOf(await next.send({ to: T.at(), value: GRAM('0.2'), body: T.accept() }),
                              T.at())).toBe(ERR_TIMELOCK_ACTIVE);
                expect((await handover(T.at())).admin.toString()).toBe(s.admin.address.toString());

                s.bc.now = readyAt;                       // the boundary itself is INCLUSIVE
                expect(exitOf(await next.send({ to: T.at(), value: GRAM('0.2'), body: T.accept() }),
                              T.at())).toBe(0);
                const h = await handover(T.at());
                expect(h.admin.toString()).toBe(next.address.toString());
                expect(h.pendingAdmin).toBeNull();
                expect(h.pendingAdminAt).toBe(0);
            });

            it('only the named successor can accept — a typo can never complete', async () => {
                const next = await staged();
                const impostor = await s.bc.treasury('impostor');
                s.bc.now! += T.timelock + 1;

                // not even the sitting admin can accept on the successor's behalf
                expect(exitOf(await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.accept() }),
                              T.at())).toBe(ERR_NOT_SUCCESSOR);
                expect(exitOf(await impostor.send({ to: T.at(), value: GRAM('0.2'), body: T.accept() }),
                              T.at())).toBe(ERR_NOT_SUCCESSOR);
                expect((await handover(T.at())).admin.toString()).toBe(s.admin.address.toString());

                expect(exitOf(await next.send({ to: T.at(), value: GRAM('0.2'), body: T.accept() }),
                              T.at())).toBe(0);
            });

            it('the sitting admin can cancel during the window; a stranger cannot', async () => {
                const next = await staged();
                const mallory = await s.bc.treasury('mallory');

                expect(exitOf(await mallory.send({ to: T.at(), value: GRAM('0.2'), body: T.cancelAdmin() }),
                              T.at())).toBe(ERR_NOT_ADMIN);
                expect(exitOf(await next.send({ to: T.at(), value: GRAM('0.2'), body: T.cancelAdmin() }),
                              T.at())).toBe(ERR_NOT_ADMIN);   // not even the successor
                expect(exitOf(await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.cancelAdmin() }),
                              T.at())).toBe(0);

                expect((await handover(T.at())).pendingAdmin).toBeNull();

                // and the cancelled successor is now nobody
                s.bc.now! += T.timelock + 1;
                expect(exitOf(await next.send({ to: T.at(), value: GRAM('0.2'), body: T.accept() }),
                              T.at())).toBe(ERR_NOTHING_PENDING);
                expect((await handover(T.at())).admin.toString()).toBe(s.admin.address.toString());
            });

            it('re-staging RESTARTS the clock — a stale approval cannot be banked', async () => {
                const first = await staged();
                const second = await s.bc.treasury('second');

                s.bc.now! += T.timelock - 60;              // one minute from landing
                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.changeAdmin(second.address) });

                const h = await handover(T.at());
                expect(h.pendingAdmin!.toString()).toBe(second.address.toString());
                expect(h.pendingAdminAt).toBe(s.bc.now! + T.timelock);   // full 48h again

                // the first successor is displaced, not merely delayed
                s.bc.now! += 61;
                expect(exitOf(await first.send({ to: T.at(), value: GRAM('0.2'), body: T.accept() }),
                              T.at())).toBe(ERR_NOT_SUCCESSOR);
                expect(exitOf(await second.send({ to: T.at(), value: GRAM('0.2'), body: T.accept() }),
                              T.at())).toBe(ERR_TIMELOCK_ACTIVE);
            });

            it('the 48 hours are real, and visible to a monitor the whole time', async () => {
                const next = await staged();
                const readyAt = (await handover(T.at())).pendingAdminAt;
                expect(readyAt - s.bc.now!).toBe(T.timelock);
                expect(T.timelock).toBe(172800);

                // sampled hourly across the window, an off-chain watcher sees the
                // succession the entire time and the authority never moves early
                for (let t = s.bc.now!; t < readyAt; t += 3600) {
                    s.bc.now = t;
                    const h = await handover(T.at());
                    expect(h.pendingAdmin!.toString()).toBe(next.address.toString());
                    expect(h.admin.toString()).toBe(s.admin.address.toString());
                }
            });
        });

        // ---- 4. the staged minter/registrar path -------------------------
        describe('staged minter/registrar handover', () => {
            async function staged() {
                await stack();
                const nextSecond = await s.bc.treasury('nextSecond');
                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.lock() });
                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.setSecond(nextSecond.address) });
                return nextSecond;
            }

            it('apply is PERMISSIONLESS but only after the timer — a contract cannot self-accept', async () => {
                const nextSecond = await staged();
                const bystander = await s.bc.treasury('bystander');
                const readyAt = (await handover(T.at())).pendingSecondAt;

                s.bc.now = readyAt - 1;
                expect(exitOf(await bystander.send({ to: T.at(), value: GRAM('0.2'), body: T.applySecond() }),
                              T.at())).toBe(ERR_TIMELOCK_ACTIVE);

                s.bc.now = readyAt;
                // deliberately fired by someone with no authority at all: the
                // minter is a contract and cannot send an acceptance, so the
                // safety comes from staging, not from who presses the button
                expect(exitOf(await bystander.send({ to: T.at(), value: GRAM('0.2'), body: T.applySecond() }),
                              T.at())).toBe(0);

                const h = await handover(T.at());
                expect(h.second.toString()).toBe(nextSecond.address.toString());
                expect(h.pendingSecond).toBeNull();
                expect(h.pendingSecondAt).toBe(0);
            });

            it('only the admin cancels it, and cancelling really removes it', async () => {
                await staged();
                const mallory = await s.bc.treasury('mallory');
                const before = (await handover(T.at())).second.toString();

                expect(exitOf(await mallory.send({ to: T.at(), value: GRAM('0.2'), body: T.cancelSecond() }),
                              T.at())).toBe(ERR_NOT_ADMIN);
                expect(exitOf(await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.cancelSecond() }),
                              T.at())).toBe(0);

                s.bc.now! += T.timelock + 1;
                expect(exitOf(await mallory.send({ to: T.at(), value: GRAM('0.2'), body: T.applySecond() }),
                              T.at())).toBe(ERR_NOTHING_PENDING);
                expect((await handover(T.at())).second.toString()).toBe(before);
            });

            it('the two slots stage independently and do not disturb each other', async () => {
                await stack();
                const nextAdmin = await s.bc.treasury('nextAdmin');
                const nextSecond = await s.bc.treasury('nextSecond');
                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.lock() });
                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.changeAdmin(nextAdmin.address) });
                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.setSecond(nextSecond.address) });

                const h = await handover(T.at());
                expect(h.pendingAdmin!.toString()).toBe(nextAdmin.address.toString());
                expect(h.pendingSecond!.toString()).toBe(nextSecond.address.toString());

                // cancelling one leaves the other exactly where it was
                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.cancelSecond() });
                const h2 = await handover(T.at());
                expect(h2.pendingAdmin!.toString()).toBe(nextAdmin.address.toString());
                expect(h2.pendingAdminAt).toBe(h.pendingAdminAt);
                expect(h2.pendingSecond).toBeNull();
            });
        });

        // ---- 5. R7-12 ----------------------------------------------------
        describe('R7-12 · the successor inherits nothing unapproved', () => {
            it('a pending minter/registrar staged by the OUTGOING admin dies at accept', async () => {
                await stack();
                const nextAdmin = await s.bc.treasury('nextAdmin');
                const timeBomb = await s.bc.treasury('timeBomb');
                const bystander = await s.bc.treasury('bystander');
                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.lock() });
                const originalSecond = (await handover(T.at())).second.toString();

                // the departing admin stages BOTH: their successor, and a change
                // to the slot that actually holds the power
                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.changeAdmin(nextAdmin.address) });
                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.setSecond(timeBomb.address) });
                expect((await handover(T.at())).pendingSecond!.toString()).toBe(timeBomb.address.toString());

                s.bc.now! += T.timelock + 1;
                expect(exitOf(await nextAdmin.send({ to: T.at(), value: GRAM('0.2'), body: T.accept() }),
                              T.at())).toBe(0);

                // WITHOUT R7-12 this is where it lands: the timer has already
                // expired, apply is permissionless, and the new admin never
                // consented to it. With R7-12 there is nothing left to fire.
                const h = await handover(T.at());
                expect(h.admin.toString()).toBe(nextAdmin.address.toString());
                expect(h.pendingSecond).toBeNull();
                expect(h.pendingSecondAt).toBe(0);
                expect(h.second.toString()).toBe(originalSecond);

                expect(exitOf(await bystander.send({ to: T.at(), value: GRAM('0.2'), body: T.applySecond() }),
                              T.at())).toBe(ERR_NOTHING_PENDING);
                expect((await handover(T.at())).second.toString()).toBe(originalSecond);
            });

            it('a legitimate coordinated handover just re-stages, and the new admin owns the decision', async () => {
                await stack();
                const nextAdmin = await s.bc.treasury('nextAdmin');
                const nextSecond = await s.bc.treasury('nextSecond');
                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.lock() });
                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.changeAdmin(nextAdmin.address) });
                s.bc.now! += T.timelock + 1;
                await nextAdmin.send({ to: T.at(), value: GRAM('0.2'), body: T.accept() });

                // the OLD admin has no say any more
                expect(exitOf(await s.admin.send({
                    to: T.at(), value: GRAM('0.2'), body: T.setSecond(nextSecond.address),
                }), T.at())).toBe(ERR_NOT_ADMIN);

                // the new one stages it themselves and waits their own 48h
                expect(exitOf(await nextAdmin.send({
                    to: T.at(), value: GRAM('0.2'), body: T.setSecond(nextSecond.address),
                }), T.at())).toBe(0);
                s.bc.now! += T.timelock + 1;
                expect(exitOf(await nextAdmin.send({ to: T.at(), value: GRAM('0.2'), body: T.applySecond() }),
                              T.at())).toBe(0);
                expect((await handover(T.at())).second.toString()).toBe(nextSecond.address.toString());
            });

            it('accepting does NOT clear a pending admin on the other contract', async () => {
                // scoping check: R7-12 clears the sibling slot on the SAME
                // contract, nothing more. The collection and the resolver are
                // independent authorities and a handover on one must never
                // silently mutate the other.
                await stack();
                const nextAdmin = await s.bc.treasury('nextAdmin');
                const other = T.at().equals(s.collection) ? s.resolver : s.collection;
                const otherOps = T.at().equals(s.collection) ? RESOLVER : COLLECTION;

                await s.admin.send({ to: other, value: GRAM('0.2'), body: otherOps.lock() });
                await s.admin.send({ to: other, value: GRAM('0.2'), body: otherOps.changeAdmin(nextAdmin.address) });
                const otherBefore = await handover(other);

                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.lock() });
                await s.admin.send({ to: T.at(), value: GRAM('0.2'), body: T.changeAdmin(nextAdmin.address) });
                s.bc.now! += T.timelock + 1;
                await nextAdmin.send({ to: T.at(), value: GRAM('0.2'), body: T.accept() });

                const otherAfter = await handover(other);
                expect(otherAfter.pendingAdmin!.toString()).toBe(otherBefore.pendingAdmin!.toString());
                expect(otherAfter.pendingAdminAt).toBe(otherBefore.pendingAdminAt);
                expect(otherAfter.admin.toString()).toBe(s.admin.address.toString());
            });
        });
    });
}
