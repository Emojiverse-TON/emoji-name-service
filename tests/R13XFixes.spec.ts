// R13XFixes.spec.ts — REGRESSION PINS FOR THE FIXES LANDED AFTER THE R13
// CROSS-CONTRACT SWEEP.
//
//   R13X-1  PushTerm (0x28) — permissionless term heal on the registrar, the
//           missing mirror of the item's ResyncOwner
//   R13X-2  an ADMIN-originated collection Mint stamps syncNonce 0, so the relay
//           it produces can never be adopted by the registrar
//   R13X-5  ApplyMinter / CancelMinter no longer discard a staged SetResolver
//   R13X-6  the registrar returns value on an uninterpretable body instead of
//           keeping it
//
// Every assertion is a MEASUREMENT — exit code, owner address, expiresAt,
// balance delta — never a reading of the source. Each block states what the
// number was BEFORE the fix, so a regression reads as a story rather than as a
// bare inequality.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import {
  deployStack, GRAM, YEAR, GRACE, exitOrRefusal, exitOf as computeExit, Stack, sigUntil } from './_fixture';
import {
  regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
  signAttestationV2, setNftCollectionBody, renewV2Body, pushTermBody,
  PUSH_TERM_MIN_VALUE, RegV4Op,
} from '../wrappers/EmojiRegistrarV4';
import {
  itemSetRecordBody, itemAddress, mintBody, resyncOwnerBody, setMinterBody,
  applyMinterBody, cancelMinterBody, setResolverBody, applyResolverBody,
  lockHandoverBody, Op, announceMinterBody } from '../wrappers/EmojiNft';
import { walletRecordCell, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;
let mallory: SandboxContract<TreasuryContract>;

const Z = Buffer.from([0]);
const subOf = (b: Buffer) => beginCell().storeBuffer(b).endCell();
const modelA = (n: string) => Buffer.concat([Z, Buffer.from(n, 'utf8'), Z]);
const g = (n: bigint) => (Number(n) / 1e9).toFixed(9);

async function getRecords(item: Address) {
  const r = await s.bc.runGetMethod(item, 'get_records', []);
  return { count: r.stackReader.readNumber(), dict: r.stackReader.readCellOpt() };
}
async function itemExpiry(item: Address) {
  const r = await s.bc.runGetMethod(item, 'get_name_record', []);
  return { expiresAt: r.stackReader.readNumber(), reserved: r.stackReader.readBoolean(),
           inGrace: r.stackReader.readBoolean() };
}
async function regExpiry(nameHash: bigint) {
  return (await s.bc.runGetMethod(s.registrar, 'expiryOf',
    [{ type: 'int', value: nameHash } as any])).stackReader.readNumber();
}
async function regOwner(nameHash: bigint): Promise<Address> {
  return (await s.bc.runGetMethod(s.registrar, 'ownerOf',
    [{ type: 'int', value: nameHash } as any])).stackReader.readAddress();
}
async function resolveAt(addr: Address, sub: Cell, category: bigint) {
  try {
    const r = await s.bc.runGetMethod(addr, 'dnsresolve', [
      { type: 'slice', cell: sub } as any, { type: 'int', value: category } as any]);
    if (r.exitCode !== 0) return { bits: -1, cell: null as Cell | null, exit: r.exitCode };
    return { bits: r.stackReader.readNumber(), cell: r.stackReader.readCellOpt(), exit: 0 };
  } catch {
    return { bits: -1, cell: null as Cell | null, exit: NaN };
  }
}

/** collection_resolver() -> (resolver, pendingResolver, pendingResolverAt) */
async function pendingResolver(): Promise<Address | null> {
  const r = await s.bc.runGetMethod(s.collection, 'collection_resolver', []);
  r.stackReader.readAddressOpt();
  return r.stackReader.readAddressOpt();
}
async function activeResolver(): Promise<Address | null> {
  const r = await s.bc.runGetMethod(s.collection, 'collection_resolver', []);
  return r.stackReader.readAddressOpt();
}

async function register(buyer: SandboxContract<TreasuryContract>, name: string,
                        count: number, years = 1) {
  const nameHash = regNameHash(name);
  const salt = BigInt('0x' + Buffer.from(name + Math.random()).toString('hex').slice(0, 40));
  const content = uriSuffixCell(name);
  await buyer.send({ to: s.registrar, value: GRAM('0.1'),
    body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
  s.bc.now! += 120;
  const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
    [{ type: 'int', value: BigInt(count) } as any, { type: 'int', value: BigInt(years) } as any]))
    .stackReader.readBigNumber();
  const res = await buyer.send({ to: s.registrar, value: price + GRAM('0.6'),
    body: revealBody({ nameHash, salt, emojiCount: count, numYears: years, newOwner: buyer.address,
      name, content,
      signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
  return { nameHash, exit: exitOrRefusal(res, s.registrar), item: s.itemAddr(nameHash) };
}

const renewPrice = async (count: number, years: number) =>
  (await s.bc.runGetMethod(s.registrar, 'priceRenew',
    [{ type: 'int', value: BigInt(count) } as any, { type: 'int', value: BigInt(years) } as any]))
    .stackReader.readBigNumber();

/** Break the minter link the way the documented v5 migration does: rotate the
 *  collection's minter away from the registrar. Handover is unlocked at deploy,
 *  so SetMinter applies instantly. */
async function rotateMinterAway(to: Address) {
  await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: setMinterBody(to) });
}

beforeEach(async () => {
  s = await deployStack({ fund: '80' });
  alice = await s.bc.treasury('alice');
  bob = await s.bc.treasury('bob');
  mallory = await s.bc.treasury('mallory');
  await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
  // R24-4: staging is only half the wiring — the collection must acknowledge.
  await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
});

// ===========================================================================
describe('R13X-1 · PushTerm — the permissionless term heal', () => {
  // The bug: sendMint and the renewal's UpdateExpiryReqFwd are NoBounce and
  // unacknowledged, and `names` is written FIRST. If the collection then refuses
  // the hop, the registrar has taken the money, extended its own record, and has
  // no way to learn or to retry. ResyncOwner re-drove the OWNER upwards; nothing
  // re-drove the TERM downwards, and issueName is gated behind
  // assertAvailableForIssue so the name can never re-mint itself.

  it('X1a reproduces the divergence: a PAID renewal that the collection refuses', async () => {
    const { item, nameHash } = await register(alice, '🚀🌙', 2);
    const before = await itemExpiry(item);
    await rotateMinterAway(mallory.address);

    const price = await renewPrice(2, 1);
    const balBefore = await alice.getBalance();
    const r = await alice.send({ to: s.registrar, value: price + GRAM('1'),
      body: renewV2Body({ nameHash, numYears: 1 }) });
    const paid = balBefore - (await alice.getBalance());

    console.log(`[X1a] alice paid ${g(paid)} GRAM — registrar exit ${computeExit(r, s.registrar)}, ` +
                `collection exit ${computeExit(r, s.collection)}; ` +
                `registrar expiresAt ${await regExpiry(nameHash)}, item ${(await itemExpiry(item)).expiresAt}`);
    expect(computeExit(r, s.registrar), 'the registrar accepts and charges').toBe(0);
    expect(computeExit(r, s.collection), 'the collection refuses — ERR_NOT_MINTER').toBe(402);
    expect(await regExpiry(nameHash)).toBeGreaterThan(before.expiresAt);
    expect((await itemExpiry(item)).expiresAt, 'the item never moved').toBe(before.expiresAt);
    expect(r.transactions.filter((t: any) => t.inMessage?.info?.bounced).length,
      'and no bounce told anyone').toBe(0);
  });

  it('X1b PushTerm repairs it once the wiring is correct again — from a STRANGER', async () => {
    const { item, nameHash } = await register(alice, '🎨🎭', 2);
    await alice.send({ to: item, value: GRAM('0.15'),
      body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
    await rotateMinterAway(mallory.address);
    await alice.send({ to: s.registrar, value: (await renewPrice(2, 1)) + GRAM('1'),
      body: renewV2Body({ nameHash, numYears: 1 }) });
    const diverged = (await itemExpiry(item)).expiresAt;
    const truth = await regExpiry(nameHash);
    expect(diverged).toBeLessThan(truth);

    // operator notices and restores the minter
    await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: setMinterBody(s.registrar) });
    // ...and ANYONE can now heal it. mallory pays; alice benefits.
    const r = await mallory.send({ to: s.registrar, value: PUSH_TERM_MIN_VALUE + GRAM('0.05'),
      body: pushTermBody(nameHash) });
    const healed = await itemExpiry(item);
    console.log(`[X1b] stranger PushTerm -> registrar ${computeExit(r, s.registrar)}, ` +
                `collection ${computeExit(r, s.collection)}, item ${computeExit(r, item)}; ` +
                `item expiresAt ${diverged} -> ${healed.expiresAt} (registrar ${truth})`);
    expect(computeExit(r, s.registrar)).toBe(0);
    expect(healed.expiresAt, 'the item now agrees with the registry').toBe(truth);
    expect((await getRecords(item)).count,
      'and the heal is authoritative, so records survive (R12-1-FIX)').toBe(1);
  });

  it('X1c the divergence is otherwise UNRECOVERABLE — every registrar repair is closed', async () => {
    const { item, nameHash } = await register(alice, '⭐🌟', 2);
    await rotateMinterAway(mallory.address);
    await alice.send({ to: s.registrar, value: (await renewPrice(2, 1)) + GRAM('1'),
      body: renewV2Body({ nameHash, numYears: 1 }) });
    const stale = await itemExpiry(item);

    // walk to the item's STALE grace boundary. The registry says the name is
    // alice's and current; the item says it is dead.
    s.bc.now = stale.expiresAt + GRACE + 10;
    const avail = (await s.bc.runGetMethod(s.registrar, 'isAvailable',
      [{ type: 'int', value: nameHash } as any])).stackReader.readBoolean();
    const walk = await resolveAt(item, subOf(modelA('⭐🌟')), CATEGORY_WALLET);
    console.log(`[X1c] registrar available=${avail} (still alice's), ` +
                `item inGrace=${(await itemExpiry(item)).inGrace}, dnsresolve bits=${walk.bits}`);
    expect(avail, 'nobody else can buy it').toBe(false);
    expect(walk.bits, 'and it resolves nowhere').toBe(0);
    // this is the state PushTerm exists to exit
    await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: setMinterBody(s.registrar) });
    await mallory.send({ to: s.registrar, value: PUSH_TERM_MIN_VALUE + GRAM('0.05'),
      body: pushTermBody(nameHash) });
    expect((await itemExpiry(item)).expiresAt).toBe(await regExpiry(nameHash));
    expect((await itemExpiry(item)).inGrace, 'alive again').toBe(true);
  });

  it('X1d writes NO state and cannot forge a term — it only ever re-asserts `names`', async () => {
    const { item, nameHash } = await register(alice, '🔥🐍', 2);
    const truth = await regExpiry(nameHash);
    const ownerBefore = await regOwner(nameHash);
    // ten strangers hammer it
    for (let i = 0; i < 10; i++) {
      await mallory.send({ to: s.registrar, value: PUSH_TERM_MIN_VALUE + GRAM('0.05'),
        body: pushTermBody(nameHash, BigInt(i)) });
    }
    console.log(`[X1d] 10 replays -> registrar expiresAt ${await regExpiry(nameHash)} (was ${truth}), ` +
                `item ${(await itemExpiry(item)).expiresAt}, owner unchanged=${(await regOwner(nameHash)).equals(ownerBefore)}`);
    expect(await regExpiry(nameHash), 'the registrar wrote nothing').toBe(truth);
    expect((await itemExpiry(item)).expiresAt).toBe(truth);
    expect((await regOwner(nameHash)).equals(ownerBefore)).toBe(true);
  });

  it('X1e a replay racing a renewal is a no-op, not a corruption (extend-only, 414)', async () => {
    const { item, nameHash } = await register(alice, '🦊🍇', 2);
    const t0 = await regExpiry(nameHash);
    await alice.send({ to: s.registrar, value: (await renewPrice(2, 1)) + GRAM('1'),
      body: renewV2Body({ nameHash, numYears: 1 }) });
    const t1 = await regExpiry(nameHash);
    expect(t1).toBeGreaterThan(t0);
    // a PushTerm that was in flight before the renewal would carry the OLD term.
    // It cannot: PushTerm reads `names` at execution time. But even a hand-built
    // shorter write is refused by the item.
    const r = await mallory.send({ to: s.registrar, value: PUSH_TERM_MIN_VALUE + GRAM('0.05'),
      body: pushTermBody(nameHash) });
    console.log(`[X1e] post-renewal PushTerm -> item exit ${computeExit(r, item)}, ` +
                `expiresAt ${(await itemExpiry(item)).expiresAt} (registrar ${t1})`);
    expect((await itemExpiry(item)).expiresAt, 'never shortened').toBe(t1);
  });

  it('X1f guards: unknown name, no collection, and underfunding all REFUND (never confiscate)', async () => {
    const balBefore = await mallory.getBalance();
    const r1 = await mallory.send({ to: s.registrar, value: PUSH_TERM_MIN_VALUE + GRAM('0.05'),
      body: pushTermBody(0xdeadbeefn) });
    const lostUnknown = balBefore - (await mallory.getBalance());

    const { nameHash } = await register(alice, '🌊🐋', 2);
    const b2 = await mallory.getBalance();
    const r2 = await mallory.send({ to: s.registrar, value: GRAM('0.01'),   // under the floor
      body: pushTermBody(nameHash) });
    const lostUnderfunded = b2 - (await mallory.getBalance());

    console.log(`[X1f] unknown name -> ${computeExit(r1, s.registrar)}, kept ${g(lostUnknown)} GRAM; ` +
                `underfunded -> ${computeExit(r2, s.registrar)}, kept ${g(lostUnderfunded)} GRAM`);
    expect(computeExit(r1, s.registrar), 'ERR_NAME_NOT_FOUND, refunded not thrown').toBe(0);
    expect(computeExit(r2, s.registrar), 'ERR_INSUFFICIENT_PAYMENT, refunded not thrown').toBe(0);
    // R10-1's whole point: a bounce-stripping wallet must not forfeit the value.
    expect(Number(lostUnknown), 'unknown name costs only fees').toBeLessThan(0.02e9);
    expect(Number(lostUnderfunded), 'underfunding costs only fees').toBeLessThan(0.02e9);
  });

  it('X1g PushTerm from a BOUNCE-STRIPPING wallet still refunds (OpenMask shape)', async () => {
    const b = await mallory.getBalance();
    await s.bc.sendMessage(internal({
      from: mallory.address, to: s.registrar, value: PUSH_TERM_MIN_VALUE + GRAM('0.05'),
      body: pushTermBody(0xfeedn), bounce: false }));
    const lost = b - (await mallory.getBalance());
    console.log(`[X1g] bounce-stripped PushTerm on an unknown name -> mallory lost ${g(lost)} GRAM`);
    expect(Number(lost)).toBeLessThan(0.02e9);
  });
});

// ===========================================================================
describe('R13X-2 · an admin Mint cannot hand the registry to the admin', () => {
  // V7-18 closed "point cfg.nftCollection at a wallet you control". The same
  // primitive was still reachable through the REAL collection for any registered
  // name whose item does not exist yet: the item's reassign guard does not run on
  // an uninitialised item, and every input the F-12 nonce check needs is a public
  // getter. Measured before the fix: registrar.owner became mallory.

  async function nftLessRegisteredName(name: string) {
    // the deploy-window cohort: sold BEFORE the collection was wired
    const s2 = await deployStack({ fund: '80' });
    s = s2;
    alice = await s.bc.treasury('alice');
    mallory = await s.bc.treasury('mallory');
    const { nameHash, item } = await register(alice, name, 2);
    // NOW wire it (the registrar deliberately allows a late first wiring)
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
      body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    return { nameHash, item };
  }

  it('X2a the seizure is blocked: the relay carries nonce 0 and the registrar drops it',
     async () => {
    const { nameHash, item } = await nftLessRegisteredName('🐙🐳');
    const ownerBefore = await regOwner(nameHash);
    expect(ownerBefore.equals(alice.address)).toBe(true);
    const deployed = (await s.bc.getContract(item)).accountState?.type;
    expect(deployed, 'the item does not exist — the whole precondition').not.toBe('active');

    // everything the attacker needs is a public getter
    const expires = await regExpiry(nameHash);
    const nonce = (await s.bc.runGetMethod(s.registrar, 'syncNonceOf',
      [{ type: 'int', value: nameHash } as any])).stackReader.readNumber();
    const tier = (await s.bc.runGetMethod(s.registrar, 'emojiCountOf',
      [{ type: 'int', value: nameHash } as any])).stackReader.readNumber();

    const mint = await s.admin.send({ to: s.collection, value: GRAM('1'), body: mintBody({
      nameHash, owner: mallory.address, expiresAt: expires, isReserved: false,
      emojiCount: tier, syncNonce: nonce, individualContent: uriSuffixCell('x') }) });
    const resync = await mallory.send({ to: item, value: GRAM('0.3'), body: resyncOwnerBody() });
    const after = await regOwner(nameHash);

    console.log(`[X2a] read nonce=${nonce} tier=${tier}; admin Mint -> collection ` +
                `${computeExit(mint, s.collection)}, item ${computeExit(mint, item)}; ` +
                `ResyncOwner -> registrar ${computeExit(resync, s.registrar)}; ` +
                `registry owner ${after.equals(alice.address) ? 'ALICE (held)' : 'MALLORY (SEIZED)'}`);
    // BEFORE the fix: registrar exit 0 and owner == mallory.
    expect(after.equals(alice.address), 'the registry did NOT follow the admin mint').toBe(true);
  });

  it('X2b the legitimate MINTER path is untouched — a real transfer still syncs', async () => {
    const { nameHash, item } = await register(alice, '🍔🍟', 2);
    bob = await s.bc.treasury('bob');
    await alice.send({ to: item, value: GRAM('0.3'),
      body: (await import('../wrappers/EmojiNft')).transferBody({ newOwner: bob.address }) });
    const after = await regOwner(nameHash);
    console.log(`[X2b] genuine transfer -> registry owner is ${after.equals(bob.address) ? 'BOB' : 'NOT BOB'}`);
    expect(after.equals(bob.address), 'F-12 still admits the honest relay').toBe(true);
  });

  it('X2c foundation seeding (the admin Mint\'s real use) still works end to end', async () => {
    // a name the registrar has no record of: the item mints, is owned, resolves.
    const nh = 0xf00dba11n;
    const r = await s.admin.send({ to: s.collection, value: GRAM('1'), body: mintBody({
      nameHash: nh, owner: alice.address, expiresAt: 0, isReserved: true,
      emojiCount: 1, syncNonce: 7, individualContent: uriSuffixCell('x') }) });
    const item = s.itemAddr(nh);
    const d = await s.bc.runGetMethod(item, 'get_nft_data', []);
    d.stackReader.readNumber(); d.stackReader.readBigNumber(); d.stackReader.readAddress();
    const owner = d.stackReader.readAddressOpt();
    console.log(`[X2c] foundation seed -> item exit ${computeExit(r, item)}, owner ${owner ? 'SET' : 'null'}`);
    expect(computeExit(r, item)).toBe(0);
    expect(owner!.equals(alice.address)).toBe(true);
  });
});

// ===========================================================================
describe('R13X-5 · a permissionless handler cannot discard staged admin state', () => {
  it('X5a a stranger firing ApplyMinter no longer destroys a matured SetResolver', async () => {
    await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: lockHandoverBody() });
    await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: setResolverBody(s.resolver) });
    await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: setMinterBody(bob.address) });
    s.bc.now! += 48 * 3600 + 10;

    const r = await mallory.send({ to: s.collection, value: GRAM('0.3'), body: applyMinterBody() });
    const stillPending = await pendingResolver();
    console.log(`[X5a] stranger ApplyMinter -> exit ${computeExit(r, s.collection)}, ` +
                `pendingResolver ${stillPending ? 'SURVIVES' : 'DISCARDED'}`);
    expect(computeExit(r, s.collection)).toBe(0);
    // BEFORE the fix this measured DISCARDED — a free grief on the admin.
    expect(stillPending, 'the staged migration survives').not.toBeNull();
    // and it still applies
    await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: applyResolverBody() });
    expect((await activeResolver())!.equals(s.resolver), 'and it still applies').toBe(true);
  });

  it('X5b CancelMinter likewise leaves an unrelated staged resolver alone', async () => {
    await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: lockHandoverBody() });
    await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: setResolverBody(s.resolver) });
    await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: setMinterBody(bob.address) });
    await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: cancelMinterBody() });
    const left = await pendingResolver();
    console.log(`[X5b] CancelMinter -> pendingResolver ${left ? 'SURVIVES' : 'DISCARDED'}`);
    expect(left, 'cancelling a minter change is not a handover').not.toBeNull();
  });

  it('X5c AcceptAdmin STILL clears it — R8-6\'s actual property is untouched', async () => {
    const succ = await s.bc.treasury('successor');
    await s.admin.send({ to: s.collection, value: GRAM('0.3'),
      body: (await import('../wrappers/EmojiNft')).changeAdminBody(succ.address) });
    await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: setResolverBody(mallory.address) });
    s.bc.now! += 48 * 3600 + 10;
    await succ.send({ to: s.collection, value: GRAM('0.3'),
      body: (await import('../wrappers/EmojiNft')).acceptAdminBody() });
    const left = await pendingResolver();
    console.log(`[X5c] AcceptAdmin -> outgoing admin's staged resolver ${left ? 'INHERITED (BAD)' : 'cleared'}`);
    expect(left, 'a successor must not inherit the outgoing admin\'s staged changes').toBeNull();
  });
});

// ===========================================================================
describe('R13X-6 · the registrar returns money it cannot account for', () => {
  it('X6a an unknown opcode is refunded, not kept', async () => {
    const body = beginCell().storeUint(0x0badf00d, 32).storeUint(0n, 64).endCell();
    const before = await mallory.getBalance();
    const r = await mallory.send({ to: s.registrar, value: GRAM('1'), body });
    const lost = before - (await mallory.getBalance());
    console.log(`[X6a] unknown op with 1 GRAM -> exit ${computeExit(r, s.registrar)}, ` +
                `mallory lost ${g(lost)} GRAM`);
    // BEFORE the fix: the registrar kept 0.999616599.
    expect(Number(lost), 'only fees, not the principal').toBeLessThan(0.05e9);
  });

  it('X6b a bounce-STRIPPED unknown opcode is also refunded (the case that mattered)', async () => {
    const before = await mallory.getBalance();
    await s.bc.sendMessage(internal({ from: mallory.address, to: s.registrar, value: GRAM('1'),
      body: beginCell().storeUint(0x0badf00d, 32).storeUint(0n, 64).endCell(), bounce: false }));
    const lost = before - (await mallory.getBalance());
    console.log(`[X6b] bounce-stripped unknown op -> mallory lost ${g(lost)} GRAM`);
    expect(Number(lost)).toBeLessThan(0.05e9);
  });

  it('X6c a genuine top-up is still KEPT — op 0 and empty bodies', async () => {
    const start = (await s.bc.getContract(s.registrar)).balance;
    // wallet text comment (op 0)
    await mallory.send({ to: s.registrar, value: GRAM('1'),
      body: beginCell().storeUint(0, 32).storeStringTail('thanks').endCell() });
    // no body at all
    await mallory.send({ to: s.registrar, value: GRAM('1'), body: beginCell().endCell() });
    const end = (await s.bc.getContract(s.registrar)).balance;
    console.log(`[X6c] two 1-GRAM top-ups -> registrar balance +${g(end - start)} GRAM`);
    expect(Number(end - start), 'both top-ups landed').toBeGreaterThan(1.9e9);
  });

  it('X6d refunding cannot be turned into a drain — the refund carries only what arrived', async () => {
    const start = (await s.bc.getContract(s.registrar)).balance;
    for (let i = 0; i < 20; i++) {
      await mallory.send({ to: s.registrar, value: GRAM('0.05'),
        body: beginCell().storeUint(0x0badf00d, 32).storeUint(BigInt(i), 64).endCell() });
    }
    const end = (await s.bc.getContract(s.registrar)).balance;
    console.log(`[X6d] 20 refunded junk messages -> registrar balance delta ${g(end - start)} GRAM`);
    expect(Number(end - start), 'the contract never pays out more than it received')
      .toBeLessThanOrEqual(0);
    expect(Number(start - end), 'and the leak per message is a forward fee, not a balance')
      .toBeLessThan(0.1e9);
  });
});
