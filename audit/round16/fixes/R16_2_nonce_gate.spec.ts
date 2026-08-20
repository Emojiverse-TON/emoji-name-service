// R16-2 · REGRESSION PIN — the item's R12-1-FIX record-wipe exemption is now
// gated on `syncNonce`, so an authoritative extension aimed at a DIFFERENT
// issuance can no longer un-mask a lapsed holder's records.
//
// The finding, restated so the pins below are legible:
//
//   R12-1-FIX exempts minter-originated (`authoritative`) UpdateExpiry writes
//   from the item's past-grace record wipe, on the stated ground that "the
//   registrar refuses to originate an extension on a lapsed name, so an
//   authoritative extension is never a resurrection." That is true of the NAME
//   and not of THIS ITEM. In the R13X-1 / R14-3 divergence — the registrar
//   re-issued the name to a new owner while the minter was rotated away, so the
//   mint never landed — the registrar considers the name perfectly live and
//   happily originates an authoritative extension onto an item that is past
//   grace and still owned by the PREVIOUS holder. `isWithinGrace()` flips back
//   to true, the dead holder's wallet record is un-masked, and a full TEP-81
//   walk from the real config-#4 root returns the PREVIOUS holder's address for
//   a name somebody else just paid for.
//
//   The registrar now stamps `syncNonce` from the registry record on all three
//   senders (RenewName, MakePermanent, PushTerm), the collection relays it, and
//   the item keeps the exemption only when `msg.authoritative && msg.syncNonce
//   == storage.syncNonce` — i.e. only when the extension is about the issuance
//   this item actually holds.
//
// Everything below is a MEASUREMENT: exit codes, get-method reads, and a full
// TEP-81 walk through production `.ton` bytecode using wrappers/tonDnsClient.ts
// unmodified. The divergence is built in a PRODUCTION POSTURE — the collection's
// one-way handover lock is pulled first, so every minter rotation is a staged
// SetMinter plus a permissionless ApplyMinter after the 48h timelock.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell, beginCell } from '@ton/core';
import { SandboxContract, TreasuryContract, createShardAccount, internal } from '@ton/sandbox';
import { createHash } from 'node:crypto';
import {
    deployStack, GRAM, GRACE, YEAR, Stack, exitOf, exitOrRefusal, sigUntil,
    regNameHash, uriSuffixCell,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, signAttestationV2, setNftCollectionBody,
    pushTermBody, renewV2Body, makePermanentBody, DEFAULT_PERMANENT_PRICE,
    PUSH_TERM_MIN_VALUE, startAuctionBody, placeBidBody, settleAuctionBody,
    MIN_AUCTION_START_BID, ATT_PURPOSE,
} from '../../../wrappers/EmojiRegistrarV4';
import {
    itemSetRecordBody, updateExpiryBody, setMinterBody, applyMinterBody,
    lockHandoverBody, COLLECTION_HANDOVER_TIMELOCK, announceMinterBody } from '../../../wrappers/EmojiNft';
import { walletRecordCell, CATEGORY_WALLET } from '../../../wrappers/EmojiResolverV2';
import { resolve } from '../../../wrappers/tonDnsClient';
import {
    MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_FOUNDATION_ITEM, cells,
} from '../../../tests/fixtures/mainnetDns';

const sha256 = (s: string) => BigInt('0x' + createHash('sha256').update(s, 'utf8').digest('hex'));
const CAT_NEXT_RESOLVER = sha256('dns_next_resolver');
const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
const TAG_NEXT_RESOLVER = 0xba93;
const NAME = '\u{1F680}\u{1F319}';           // 🚀🌙, a 2-emoji name
const SINGLE = '\u{1F984}';                  // 🦄, a single — MakePermanent only takes these
const H24 = 86400;                           // the default auction window
const g = (n: bigint) => (Number(n) / 1e9).toFixed(6);

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;
let mallory: SandboxContract<TreasuryContract>;

// ---------------------------------------------------------------- reads
async function itemState(item: Address) {
    const a = await s.bc.runGetMethod(item, 'get_name_record', []);
    const expiresAt = a.stackReader.readNumber();
    a.stackReader.readBoolean();                         // isReserved
    const inGrace = a.stackReader.readBoolean();
    const b = await s.bc.runGetMethod(item, 'get_name_data', []);
    b.stackReader.readBigNumber();                       // index
    const owner = b.stackReader.readAddressOpt();
    const c = await s.bc.runGetMethod(item, 'get_records', []);
    const recordCount = c.stackReader.readNumber();
    const d = await s.bc.runGetMethod(item, 'get_tier', []);
    d.stackReader.readNumber();                          // emojiCount
    const syncNonce = d.stackReader.readNumber();
    return { expiresAt, inGrace, owner, recordCount, syncNonce };
}
async function regRecord(nameHash: bigint) {
    const one = async (m: string) =>
        (await s.bc.runGetMethod(s.registrar, m, [{ type: 'int', value: nameHash } as any]));
    const owner = (await one('ownerOf')).stackReader.readAddressOpt();
    const expiresAt = (await one('expiryOf')).stackReader.readNumber();
    const syncNonce = (await one('syncNonceOf')).stackReader.readNumber();
    return { owner, expiresAt, syncNonce };
}
const collectionMinter = async (): Promise<Address> =>
    (await s.bc.runGetMethod(s.collection, 'minter', [])).stackReader.readAddress();

/** The item's own TEP-81 answer, one hop, no walk — a cross-check on the walk.
 *  The collection consumes the whole label, so the item is asked for the
 *  SELF-REFERENCE byte (a single \0) and nothing else; handing it the label
 *  bytes instead makes `dnsresolve` return (0, null) for a parsing reason and a
 *  "the name is dark" assertion would then pass without testing anything. */
async function itemResolvesWallet(item: Address): Promise<boolean> {
    const sub = beginCell().storeBuffer(Buffer.from([0])).endCell();
    const r = await s.bc.runGetMethod(item, 'dnsresolve',
        [{ type: 'slice', cell: sub } as any, { type: 'int', value: CATEGORY_WALLET } as any]);
    if (r.exitCode !== 0) return false;
    const e: any = r.stack[1];
    return (e?.type === 'cell' ? e.cell : null) !== null;
}

// ------------------------------------------------- the walk a wallet performs
const client = async (address: string, _m: string,
                      args: { subdomain: Buffer; category: bigint }) => {
    const sub = beginCell().storeBuffer(args.subdomain).endCell();
    const r = await s.bc.runGetMethod(Address.parse(address), 'dnsresolve',
        [{ type: 'slice', cell: sub } as any, { type: 'int', value: args.category } as any]);
    if (r.exitCode !== 0) throw new Error(`exit_code ${r.exitCode}`);
    const bits = Number((r.stack[0] as any).value);
    const e: any = r.stack[1];
    return { bits, data: (e?.type === 'cell' ? e.cell : null) as Cell | null };
};

/** The launch config (docs/LAUNCH_READINESS.md:163): the `.ton` parent delegates
 *  to OUR collection, which routes to the per-name item. */
async function delegateParentToCollection() {
    const owner = Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9');
    const body = beginCell()
        .storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
        .storeUint(CAT_NEXT_RESOLVER, 256)
        .storeRef(beginCell().storeUint(TAG_NEXT_RESOLVER, 16).storeAddress(s.collection).endCell())
        .endCell();
    const r = await s.bc.sendMessage(internal({
        from: owner, to: MAINNET_FOUNDATION_ITEM.address, value: GRAM('0.05'), body,
    }));
    const tx = r.transactions.find((t: any) =>
        t.inMessage?.info?.dest?.toString() === MAINNET_FOUNDATION_ITEM.address.toString());
    return (tx?.description as any)?.computePhase?.exitCode;
}

/** `foundation.ton` stands in for `emojiverse.ton`: same code, same collection,
 *  same root — only the label differs. Five hops of production bytecode. */
const walletWalk = (name: string) =>
    resolve(client, MAINNET_ROOT.address.toString(), `${name}.foundation.ton`);

/** print a walk in one line, whichever way it went */
const walkLine = (r: Awaited<ReturnType<typeof walletWalk>>) =>
    `ok=${r.ok} address=${r.address?.toString() ?? 'NOTHING'} reason=${r.reason ?? '-'} `
    + `hops=${r.hops.length} lastBits=${r.hops[r.hops.length - 1]?.resolvedBits} `
    + `lastRecord=${r.hops[r.hops.length - 1]?.record}`;

// ------------------------------------------------------------- registration
async function register(buyer: SandboxContract<TreasuryContract>, name: string,
                        emojiCount: number, years = 1) {
    const nameHash = regNameHash(name);
    const salt = BigInt('0x' + createHash('sha256')
        .update(name + buyer.address.toString() + s.bc.now).digest('hex').slice(0, 32));
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.15'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    s.bc.now! += 120;
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
        [{ type: 'int', value: BigInt(emojiCount) } as any,
         { type: 'int', value: BigInt(years) } as any])).stackReader.readBigNumber();
    const res = await buyer.send({ to: s.registrar, value: price + GRAM('1'),
        body: revealBody({ nameHash, salt, emojiCount, numYears: years, newOwner: buyer.address,
            name, content,
            signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey,
                                         sigUntil(), s.registrar, buyer.address) }) });
    return { nameHash, res, exit: exitOrRefusal(res, s.registrar), item: s.itemAddr(nameHash) };
}
const renewPrice = async (emojiCount: number, years: number) =>
    (await s.bc.runGetMethod(s.registrar, 'priceRenew',
        [{ type: 'int', value: BigInt(emojiCount) } as any,
         { type: 'int', value: BigInt(years) } as any])).stackReader.readBigNumber();

/** SINGLES ARE AUCTION-ONLY — `Reveal` refuses emojiCount 1 — so the only way to
 *  put one in a holder's hands (and the only way to reach `MakePermanent`, which
 *  refuses every other tier) is to list it and settle it. */
async function auctionTo(buyer: SandboxContract<TreasuryContract>, name: string) {
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    const list = await s.admin.send({ to: s.registrar, value: GRAM('0.5'), body: startAuctionBody({
        nameHash, emojiCount: 1, numYears: 1, startBid: MIN_AUCTION_START_BID, duration: H24,
        name, content,
        signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey,
                                     sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
    expect(exitOrRefusal(list, s.registrar), 'list the single').toBe(0);
    const bid = await buyer.send({ to: s.registrar, value: MIN_AUCTION_START_BID,
        body: placeBidBody(nameHash) });
    expect(exitOrRefusal(bid, s.registrar), 'bid').toBe(0);
    s.bc.now! += H24 + 10;
    const res = await mallory.send({ to: s.registrar, value: GRAM('0.5'), body: settleAuctionBody(nameHash) });
    return { nameHash, res, exit: exitOrRefusal(res, s.registrar), item: s.itemAddr(nameHash) };
}
/** Reveal for the ordinary tiers, the auction for singles. */
const acquire = (buyer: SandboxContract<TreasuryContract>, name: string, emojiCount: number) =>
    emojiCount === 1 ? auctionTo(buyer, name) : register(buyer, name, emojiCount);

/** Rotate the collection's minter THROUGH THE PRODUCTION PATH: handover locked,
 *  so SetMinter only STAGES and the 48h timelock must elapse before the
 *  permissionless ApplyMinter lands it. No bootstrap shortcut anywhere. */
async function rotateMinterLocked(to: Address) {
    await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: setMinterBody(to) });
    s.bc.now! += COLLECTION_HANDOVER_TIMELOCK + 10;
    await mallory.send({ to: s.collection, value: GRAM('0.1'), body: applyMinterBody() });
    expect((await collectionMinter()).toString(), 'minter rotated').toBe(to.toString());
}

/**
 * THE DIVERGED STATE, built entirely from ops the contracts accept:
 *   alice registers, sets a wallet record, the name lapses completely;
 *   the operator rotates the minter away (staged + 48h + apply);
 *   bob buys the lapsed name at the SAME registrar and PAYS for it — the mint
 *     is refused by the collection because the registrar is no longer minter,
 *     so the registry moves to bob and the item does not;
 *   the operator rotates the minter back.
 * Result: registry owned by bob at nonce N+1, item owned by alice at nonce N,
 * past grace, still holding alice's wallet record. Dark, and fail-safe.
 */
async function divergedName(name = NAME, emojiCount = 2) {
    const { item, nameHash } = await acquire(alice, name, emojiCount);
    await alice.send({ to: item, value: GRAM('0.2'),
        body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
    const a0 = await itemState(item);
    expect(a0.recordCount, 'alice really set a record').toBe(1);

    s.bc.now = a0.expiresAt + GRACE + 10;               // the name lapses completely
    await rotateMinterLocked(mallory.address);
    const r = await acquire(bob, name, emojiCount);
    expect(r.exit, 'the registrar accepts and charges bob').toBe(0);
    await rotateMinterLocked(s.registrar);

    const reg = await regRecord(nameHash);
    const it0 = await itemState(item);
    expect(reg.owner!.toString(), 'registry -> bob').toBe(bob.address.toString());
    expect(it0.owner!.toString(), 'item still -> alice').toBe(alice.address.toString());
    expect(it0.recordCount, "alice's record is still on the item").toBe(1);
    expect(it0.syncNonce, 'and the two are provably out of step').not.toBe(reg.syncNonce);
    expect(it0.inGrace, 'the item is past grace, so the record is masked').toBe(false);
    return { item, nameHash, reg, it0 };
}

beforeEach(async () => {
    s = await deployStack({ fund: '150' });
    alice = await s.bc.treasury('alice');
    bob = await s.bc.treasury('bob');
    mallory = await s.bc.treasury('mallory');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    // production posture: pull the one-way handover lock immediately after wiring
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: lockHandoverBody() });
    for (const a of MAINNET_DNS_ACCOUNTS) {
        const { code, data } = cells(a);
        await s.bc.setShardAccount(a.address, createShardAccount({
            address: a.address, code, data, balance: GRAM('100'), workchain: a.address.workChain,
        }));
    }
});

// ===========================================================================
describe('R16-2 · A DIVERGED item: every authoritative extension now WIPES', () => {
    it('A1 the permissionless PushTerm leaves recordCount 0 and the whole walk dark', async () => {
        expect(await delegateParentToCollection(), 'parent delegation').toBe(0);
        const { item, nameHash, reg, it0 } = await divergedName();
        const before = await walletWalk(NAME);
        console.log(`\n[A1] diverged: item nonce ${it0.syncNonce} vs registry nonce ${reg.syncNonce}; ` +
            `records ${it0.recordCount}; walk before -> ${walkLine(before)}`);
        expect(before.ok, 'fail-safe: dark before anyone touches it').toBe(false);

        const cost0 = await mallory.getBalance();
        const push = await mallory.send({ to: s.registrar,
            value: PUSH_TERM_MIN_VALUE + GRAM('0.05'), body: pushTermBody(nameHash) });
        const spent = cost0 - (await mallory.getBalance());
        const st = await itemState(item);
        const walk = await walletWalk(NAME);
        console.log(`[A1] PushTerm by a STRANGER for ${g(spent)} GRAM -> registrar ${exitOf(push, s.registrar)}, ` +
            `collection ${exitOf(push, s.collection)}, item ${exitOf(push, item)}`);
        console.log(`[A1] item: exp ${it0.expiresAt} -> ${st.expiresAt} (registry ${reg.expiresAt}), ` +
            `inGrace ${it0.inGrace} -> ${st.inGrace}, records ${it0.recordCount} -> ${st.recordCount}, ` +
            `owner still ${st.owner!.equals(alice.address) ? 'ALICE' : st.owner!.toString()}`);
        console.log(`[A1] >>> walk after -> ${walkLine(walk)}`);
        console.log(`[A1]     payer / registry owner: ${bob.address.toString()}`);
        console.log(`[A1]     lapsed prior holder   : ${alice.address.toString()}`);

        // the message still lands — this is a record gate, not a delivery gate
        expect(exitOf(push, item), 'the extension itself is still accepted').toBe(0);
        // R23-5 CLOSED THE HALF R16-2 LEFT OPEN, so these two lines inverted. They
        // used to read "and the term still lands" (== reg.expiresAt) and "the item
        // is dragged back inside grace, as before" (true) — R16-2 gated only the
        // record WIPE on the nonce, so the term write was still unconditional and
        // this message re-armed `isWithinGrace()` on an item that belongs to the
        // PREVIOUS issuance and still holds the PREVIOUS owner. That is not
        // harmless with the records gone: a re-armed item passes AskTransfer's
        // owner / nonce / grace checks, so alice could still SELL the name bob
        // paid for and the buyer could write a fresh record over it. The term
        // write is now gated on the same nonce, so nothing about this item moves.
        expect(st.expiresAt, 'R23-5: the term does NOT land on a stale issuance').toBe(it0.expiresAt);
        expect(st.inGrace, 'R23-5: and the item is NOT dragged back inside grace').toBe(false);
        // THE FIX
        expect(st.recordCount, "alice's record is wiped").toBe(0);
        expect(await itemResolvesWallet(item), 'the item itself answers no wallet record').toBe(false);
        // asserted on the WALK, not just the count: five hops of production
        // bytecode from the real config-#4 root, exactly what a wallet does.
        expect(walk.ok, 'the full walk resolves to NOTHING').toBe(false);
        expect(walk.address, 'no address at all — least of all alice').toBeNull();
    });

    it('A2 the HONEST trigger — bob renewing his OWN name — wipes and stays dark too', async () => {
        expect(await delegateParentToCollection(), 'parent delegation').toBe(0);
        const { item, nameHash, it0 } = await divergedName();
        expect((await walletWalk(NAME)).ok, 'dark before any trigger').toBe(false);

        // NOT PushTerm. The most ordinary paid op in the system, sent by the person
        // who actually owns the name, with no attacker anywhere in the loop.
        const price = await renewPrice(2, 1);
        const r = await bob.send({ to: s.registrar, value: price + GRAM('1'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        const st = await itemState(item);
        const walk = await walletWalk(NAME);
        const reg = await regRecord(nameHash);
        console.log(`\n[A2] bob renews his own name for ${g(price)} GRAM -> registrar ` +
            `${exitOrRefusal(r, s.registrar)}, item ${exitOf(r, item)}; item exp ${it0.expiresAt} -> ` +
            `${st.expiresAt} (registry ${reg.expiresAt}), inGrace=${st.inGrace}, ` +
            `records ${it0.recordCount} -> ${st.recordCount}`);
        console.log(`[A2] >>> walk after -> ${walkLine(walk)}`);

        expect(exitOrRefusal(r, s.registrar), 'the renewal is accepted and paid').toBe(0);
        expect(exitOf(r, item), 'and reaches the item').toBe(0);
        expect(st.recordCount, "alice's record is wiped by bob's own renewal").toBe(0);
        expect(await itemResolvesWallet(item)).toBe(false);
        expect(walk.ok, 'resolution stays dark').toBe(false);
        expect(walk.address).toBeNull();
    });

    it('A3 MakePermanent on a diverged SINGLE wipes as well', async () => {
        expect(await delegateParentToCollection(), 'parent delegation').toBe(0);
        const { item, nameHash, it0 } = await divergedName(SINGLE, 1);
        expect((await walletWalk(SINGLE)).ok, 'dark before any trigger').toBe(false);

        const r = await bob.send({ to: s.registrar, value: DEFAULT_PERMANENT_PRICE + GRAM('1'),
            body: makePermanentBody(nameHash) });
        const st = await itemState(item);
        const walk = await walletWalk(SINGLE);
        console.log(`\n[A3] bob MakePermanent for ${g(DEFAULT_PERMANENT_PRICE)} GRAM -> registrar ` +
            `${exitOrRefusal(r, s.registrar)}, item ${exitOf(r, item)}; item exp ${it0.expiresAt} -> ` +
            `${st.expiresAt} (PERMANENT_EXPIRY = 4294967295), inGrace=${st.inGrace}, ` +
            `records ${it0.recordCount} -> ${st.recordCount}`);
        console.log(`[A3] >>> walk after -> ${walkLine(walk)}`);

        expect(exitOrRefusal(r, s.registrar), 'the upgrade is accepted and paid').toBe(0);
        expect(exitOf(r, item), 'and reaches the item').toBe(0);
        // R23-5: this line read "the permanent sentinel lands" (0xffffffff). It was
        // the worst case of the residual R16-2 could not close from the wipe alone
        // — a permanent name can never be re-registered, so the auto-heal never
        // fires again and a re-armed, alice-owned, permanently-live item would have
        // been the end state forever. The term write is now gated on the issuance,
        // so the sentinel does not reach an item this message is not about; the
        // item stays lapsed and, crucially, stays ADOPTABLE, which is the repair.
        expect(st.expiresAt, 'R23-5: the sentinel does NOT land on a stale issuance')
            .toBe(it0.expiresAt);
        expect(st.inGrace, 'R23-5: so the item is not made permanently live').toBe(false);
        expect(st.recordCount, "alice's record is wiped").toBe(0);
        expect(await itemResolvesWallet(item)).toBe(false);
        expect(walk.ok, 'resolution stays dark').toBe(false);
        expect(walk.address).toBeNull();
    });

    // -----------------------------------------------------------------------
    // R21-I2 · A4 WAS RED ON A CLEAN TREE AND NOBODY HAD SEEN IT.
    //
    // A4 used to read "the ADMIN-originated (non-authoritative) extension wipes
    // exactly as it always did" and drove `s.admin -> collection UpdateExpiryReq`.
    // R17-8 then REMOVED the admin arm of that handler entirely
    // (emoji_nft_collection.tolk: `assert (in.senderAddress == storage.minter)
    // throw ERR_NOT_MINTER`), because an instant, un-timelocked, LockHandover-exempt
    // admin write could inflate a LIVE item's term by nine years with no way back.
    //
    // From that moment the admin's message never reached the item, `exitOf(r, item)`
    // was `undefined`, and A4 failed with "expected undefined to be +0". It has
    // been red ever since — through rounds 18, 19 and 20 — and was never observed,
    // because the root vitest config only includes tests/** and nothing in CI ran
    // audit/**. This is the same class of miss R16 recorded a near-miss for; the
    // difference is that this time the pin was not merely disarmed, it was FAILING,
    // and the failure was still invisible. R21-I1 wires audit/** into `npm run ci`
    // so this cannot recur.
    //
    // The pin is re-pointed, not weakened: A4 now pins R17-8's refusal, and A5
    // carries A4's original claim (an authoritative extension against a DIFFERENT
    // issuance wipes) onto the minter — the only sender that arm still has.
    // -----------------------------------------------------------------------
    it('A4 R17-8: the ADMIN arm of UpdateExpiryReq is GONE — refused 402, the item is untouched', async () => {
        const { item, it0 } = await divergedName();
        const newExp = it0.expiresAt + YEAR;
        const r = await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: updateExpiryBody({ nameHash: regNameHash(NAME), newExpiresAt: newExp,
                                     syncNonce: it0.syncNonce }) });
        const st = await itemState(item);
        console.log(`\n[A4] ADMIN UpdateExpiryReq (R17-8 removed this arm) -> ` +
            `collection ${exitOf(r, s.collection)}, item ${exitOf(r, item) ?? 'NO MESSAGE REACHED IT'}; ` +
            `exp ${it0.expiresAt} -> ${st.expiresAt}, records ${it0.recordCount} -> ${st.recordCount}`);

        expect(exitOf(r, s.collection), 'the collection refuses the admin: 402 ERR_NOT_MINTER').toBe(402);
        expect(exitOf(r, item), 'and NOTHING is relayed to the item').toBeUndefined();
        expect(st.expiresAt, 'so the term does not move').toBe(it0.expiresAt);
        // The item is past grace here, so its records are masked either way; the
        // point is that the admin could not have un-masked them even in principle.
        expect(st.recordCount, 'and the record set is exactly as it was').toBe(it0.recordCount);
    });

    it('A5 the MINTER arm: an authoritative extension for a DIFFERENT issuance still wipes', async () => {
        // A4's original claim, re-pointed at the only sender the arm still accepts.
        //
        // `authoritative` is now hardcoded `true` on this relay (R17-8 made the
        // minter the only possible sender), so `authoritative` alone can no longer
        // distinguish anything — the WHOLE of the R16-2 protection is the nonce
        // comparison. Revert the gate to R12-1-FIX's `!msg.authoritative` and this
        // assertion is the one that goes red.
        //
        // The minter is the registrar contract, which has no way to be told "relay
        // this exact body", so the sender is forged with `internal({ from })` — the
        // same technique this file already uses to drive the mainnet `.ton` item.
        // A1-A3 drive the same wipe end-to-end through real, paid, permissionless
        // ops; this one isolates the gate.
        const { item, it0, reg } = await divergedName();
        const minter = await collectionMinter();
        expect(minter.toString(), 'the minter is the registrar').toBe(s.registrar.toString());
        expect(reg.syncNonce, 'and the registry has moved on from the item')
            .not.toBe(it0.syncNonce);

        const newExp = it0.expiresAt + YEAR;
        const r = await s.bc.sendMessage(internal({
            from: minter, to: s.collection, value: GRAM('0.2'),
            // exactly what the registrar stamps: the REGISTRY's nonce, not the item's
            body: updateExpiryBody({ nameHash: regNameHash(NAME), newExpiresAt: newExp,
                                     syncNonce: reg.syncNonce }),
        }));
        const st = await itemState(item);
        console.log(`\n[A5] MINTER UpdateExpiryReq carrying the REGISTRY nonce (${reg.syncNonce}) ` +
            `against an item at nonce ${it0.syncNonce} -> collection ${exitOf(r, s.collection)}, ` +
            `item ${exitOf(r, item)}; exp ${it0.expiresAt} -> ${st.expiresAt}, ` +
            `records ${it0.recordCount} -> ${st.recordCount}`);

        expect(exitOf(r, s.collection), 'the minter is accepted').toBe(0);
        expect(exitOf(r, item), 'and the relay lands on the item').toBe(0);
        // R23-5: these two read "the term is written" (newExp) and "which drags the
        // item back inside grace, as before" (true). Same inversion as A1/A3 — the
        // nonce now gates the term write as well as the record wipe, so an
        // authoritative extension for an issuance this item is not holding writes
        // nothing at all. Delivery is unchanged (exit 0 above): it is a write gate,
        // not a delivery gate.
        expect(st.expiresAt, 'R23-5: the term is NOT written for another issuance')
            .toBe(it0.expiresAt);
        expect(st.inGrace, 'R23-5: and the item is not dragged back inside grace').toBe(false);
        // THE FIX: authoritative is true, but the issuance does not match, so no exemption.
        expect(st.recordCount, "a mismatched issuance buys no exemption — alice's record is wiped").toBe(0);
        expect(await itemResolvesWallet(item), 'and the item answers no wallet record').toBe(false);
    });
});

// ===========================================================================
describe('R16-2 · IN-STEP items are untouched (no over-fix)', () => {
    it('B1 R12-1-FIX: a renewal in the last seconds of grace that lands PAST grace KEEPS its records',
       async () => {
        // THE CASE THE FIX MUST NOT BREAK, reproduced the way R12SixFixBlackhat E6
        // does it: the registrar rules on grace at ACCEPTANCE, the item re-rules at
        // DELIVERY two hops and several seconds later against its own still-old
        // expiresAt. Before R12-1-FIX this wiped a PAYING holder's records. The
        // exemption that saves them is exactly the one R16-2 gates — so if the gate
        // were too tight, this is where it would show.
        expect(await delegateParentToCollection(), 'parent delegation').toBe(0);
        const { item, nameHash } = await register(alice, NAME, 2);
        await alice.send({ to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        const a0 = await itemState(item);
        const reg0 = await regRecord(nameHash);
        expect(a0.syncNonce, 'IN STEP: item nonce == registry nonce').toBe(reg0.syncNonce);
        expect(a0.recordCount).toBe(1);

        s.bc.now = a0.expiresAt + GRACE - 2;             // two seconds of grace left
        const price = await renewPrice(2, 1);
        const it = await s.bc.sendMessageIter(internal({ from: alice.address, to: s.registrar,
            value: price + GRAM('1'), body: renewV2Body({ nameHash, numYears: 1 }), bounce: true }));
        await it.next();                                 // the registrar tx ONLY: it ACCEPTS
        const regExpiry = (await regRecord(nameHash)).expiresAt;
        expect(regExpiry, 'the registrar took the money and extended the term')
            .toBeGreaterThan(a0.expiresAt);

        s.bc.now! += 4;                                  // grace elapses IN FLIGHT
        expect(s.bc.now!, 'the item is now past its own grace edge')
            .toBeGreaterThan(a0.expiresAt + GRACE);
        for (;;) { const r = await it.next(); if (r.done) break; }

        const st = await itemState(item);
        const walk = await walletWalk(NAME);
        console.log(`\n[B1] renewal accepted at grace-2, delivered at grace+2: item exp ${a0.expiresAt} -> ` +
            `${st.expiresAt} (registry ${regExpiry}), nonce ${st.syncNonce} (registry ` +
            `${(await regRecord(nameHash)).syncNonce}), records ${a0.recordCount} -> ${st.recordCount}`);
        console.log(`[B1] >>> walk after -> ${walkLine(walk)}`);
        expect(st.expiresAt, 'the term did land').toBe(regExpiry);
        expect(st.recordCount, 'a PAYING in-step holder keeps their records').toBe(1);
        expect(await itemResolvesWallet(item), 'and the item still answers').toBe(true);
        expect(walk.ok, 'and the full walk still resolves').toBe(true);
        expect(walk.address!.toString(), 'to alice, who paid').toBe(alice.address.toString());
    });

    it('B2 an ordinary healthy renewal on a LIVE in-step name keeps its records', async () => {
        expect(await delegateParentToCollection(), 'parent delegation').toBe(0);
        const { item, nameHash } = await register(alice, NAME, 2);
        await alice.send({ to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        const a0 = await itemState(item);
        const price = await renewPrice(2, 1);
        const r = await alice.send({ to: s.registrar, value: price + GRAM('1'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        const st = await itemState(item);
        const walk = await walletWalk(NAME);
        console.log(`\n[B2] live in-step renewal -> registrar ${exitOrRefusal(r, s.registrar)}, item ` +
            `${exitOf(r, item)}; exp ${a0.expiresAt} -> ${st.expiresAt}, records ${a0.recordCount} -> ` +
            `${st.recordCount}; walk -> ${walkLine(walk)}`);
        expect(exitOf(r, item)).toBe(0);
        expect(st.expiresAt, 'a year added').toBe(a0.expiresAt + YEAR);
        expect(st.recordCount).toBe(1);
        expect(walk.ok).toBe(true);
        expect(walk.address!.toString()).toBe(alice.address.toString());
    });

    it('B3 PushTerm and MakePermanent on an IN-STEP name are harmless too', async () => {
        // the same two ops as A1/A3, aimed at an item that IS the current issuance
        const { item, nameHash } = await register(alice, NAME, 2);
        await alice.send({ to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        const a0 = await itemState(item);
        const push = await mallory.send({ to: s.registrar,
            value: PUSH_TERM_MIN_VALUE + GRAM('0.05'), body: pushTermBody(nameHash) });
        const afterPush = await itemState(item);

        const { item: sItem, nameHash: sHash } = await auctionTo(alice, SINGLE);
        await alice.send({ to: sItem, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        const perm = await alice.send({ to: s.registrar, value: DEFAULT_PERMANENT_PRICE + GRAM('1'),
            body: makePermanentBody(sHash) });
        const afterPerm = await itemState(sItem);

        console.log(`\n[B3] in-step PushTerm -> item ${exitOf(push, item)}, records ${a0.recordCount} -> ` +
            `${afterPush.recordCount}, exp ${a0.expiresAt} -> ${afterPush.expiresAt}`);
        console.log(`[B3] in-step MakePermanent -> item ${exitOf(perm, sItem)}, records ` +
            `${afterPerm.recordCount}, exp ${afterPerm.expiresAt} (permanent sentinel), inGrace=${afterPerm.inGrace}`);
        expect(afterPush.recordCount, 'in-step PushTerm keeps records').toBe(1);
        expect(afterPush.expiresAt, 'and is a no-op on the term').toBe(a0.expiresAt);
        expect(exitOf(perm, sItem)).toBe(0);
        expect(afterPerm.expiresAt).toBe(0xffffffff);
        expect(afterPerm.recordCount, 'in-step MakePermanent keeps records').toBe(1);
    });
});
