// IndependentAudit.spec.ts — a fresh, independent end-to-end audit written from
// scratch (not derived from the project's own suites). Two goals:
//   1. Walk the full client/user journey and assert the intended thing happens.
//   2. Re-derive the economic + safety invariants and pin them independently.
import { describe, it, expect, beforeEach } from 'vitest';
import { createHash } from 'crypto';
import { Address, beginCell, Cell } from '@ton/core';

// sha256 of the raw UTF-8 bytes == the slice bitsHash the contract binds against
// (nameCell stores byte-aligned data with no refs). This is what regNameHash does
// internally, but WITHOUT normalization, so we can craft deliberately-illegal names.
const rawHash = (bytes: string) =>
  BigInt('0x' + createHash('sha256').update(Buffer.from(bytes, 'utf8')).digest('hex'));
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
// R10-1: paid handlers now REFUND rather than throw on rejection (a throw keeps
// the payment when the sender's wallet strips the bounce flag), so the reason
// travels in the RejectedRefund body. `exitOrRefusal` reports whichever
// mechanism the contract used, keeping assertions about WHAT was refused.
import { deployStack, GRAM, YEAR, GRACE, exitOrRefusal as exitOf, rejectionReason, Stack, sigUntil } from './_fixture';
import {
  regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, renewV2Body,
  startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody,
  makePermanentBody, setNftCollectionBody, addResolverBody, signAttestationV2, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import { walletRecordCell, CATEGORY_WALLET, setRecordBody, parseWalletRecord } from '../wrappers/EmojiResolverV2';
import { transferBody , announceMinterBody } from '../wrappers/EmojiNft';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;
let carol: SandboxContract<TreasuryContract>;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
  (await s.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any)))
    .stackReader.readBigNumber();
const bool = async (a: Address, m: string, args: (number | bigint)[] = []) =>
  (await s.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any)))
    .stackReader.readBoolean();

function suffix(label: string): Cell {
  return beginCell().storeBuffer(Buffer.from(label, 'utf8')).storeUint(0, 8).endCell();
}
async function walletRecordOf(label: string): Promise<Cell | null> {
  const r = await s.bc.runGetMethod(s.resolver, 'dnsresolve', [
    { type: 'slice', cell: suffix(label) } as any,
    { type: 'int', value: CATEGORY_WALLET } as any,
  ]);
  r.stackReader.readNumber();
  return r.stackReader.readCellOpt();
}
async function ownerAtRegistrar(h: bigint): Promise<string | null> {
  try {
    const r = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]);
    return r.stackReader.readAddress().toString();
  } catch { return null; }
}
async function ownerAtResolver(h: bigint): Promise<string | null> {
  const r = await s.bc.runGetMethod(s.resolver, 'name_owner', [{ type: 'int', value: h } as any]);
  return r.stackReader.readAddressOpt()?.toString() ?? null;
}
async function itemOwner(h: bigint): Promise<string | null> {
  const r = await s.bc.runGetMethod(s.itemAddr(h), 'get_nft_data', []);
  const st = r.stackReader;
  st.readNumber(); st.readBigNumber(); st.readAddress();
  return st.readAddressOpt()?.toString() ?? null;
}
async function register(buyer: SandboxContract<TreasuryContract>, name: string, count: number, years = 1) {
  const nameHash = regNameHash(name);
  const salt = BigInt('0x' + Buffer.from(name + Math.random()).toString('hex').slice(0, 40));
  const content = uriSuffixCell(name);
  await buyer.send({ to: s.registrar, value: GRAM('0.1'),
    body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
  s.bc.now! += 120;
  const price = await num(s.registrar, 'priceRegister', [count, years]);
  const res = await buyer.send({ to: s.registrar, value: price + GRAM('0.6'),
    body: revealBody({ nameHash, salt, emojiCount: count, numYears: years, newOwner: buyer.address,
      name, content, signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
  return { nameHash, price, exit: exitOf(res, s.registrar), res, content };
}

beforeEach(async () => {
  s = await deployStack({ fund: '80' });
  alice = await s.bc.treasury('alice');
  bob = await s.bc.treasury('bob');
  carol = await s.bc.treasury('carol');
  await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
  // R24-4: staging is only half the wiring — the collection must acknowledge.
  await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
  await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
});

describe('A. full client lifecycle: register → resolve → renew → transfer', () => {
  it('register binds registry + item + resolver, and DNS resolves after the owner sets a record', async () => {
    const { nameHash, exit } = await register(alice, '🚀🌙', 2, 2);
    expect(exit).toBe(0);
    // three sources of truth all agree the owner is alice
    expect(await ownerAtRegistrar(nameHash)).toBe(alice.address.toString());
    expect(await ownerAtResolver(nameHash)).toBe(alice.address.toString());
    expect(await itemOwner(nameHash)).toBe(alice.address.toString());
    // freshly registered → no record yet (matches spec: buyer sets their own)
    expect(await walletRecordOf('🚀🌙')).toBeNull();
    // owner sets a wallet record; DNS now returns it
    await alice.send({ to: s.resolver, value: GRAM('0.1'),
      body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
    const rec = await walletRecordOf('🚀🌙');
    expect(rec).not.toBeNull();
    expect(parseWalletRecord(rec!).toString()).toBe(alice.address.toString());
  });

  it('renewal extends the term and PRESERVES the holder record (no wipe)', async () => {
    const { nameHash } = await register(alice, '🎨🎭', 2, 1);
    await alice.send({ to: s.resolver, value: GRAM('0.1'),
      body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
    const before = await num(s.registrar, 'expiryOf', [nameHash]);
    const price = await num(s.registrar, 'priceRenew', [2, 3]);
    const r = await alice.send({ to: s.registrar, value: price + GRAM('0.6'),
      body: renewV2Body({ nameHash, numYears: 3 }) });
    expect(exitOf(r, s.registrar)).toBe(0);
    expect(await num(s.registrar, 'expiryOf', [nameHash])).toBe(before + BigInt(3 * YEAR));
    // record must survive a renewal
    expect(await walletRecordOf('🎨🎭')).not.toBeNull();
  });

  it('NFT transfer moves ownership everywhere and WIPES the seller record', async () => {
    const { nameHash } = await register(alice, '🌊🐋', 2, 1);
    await alice.send({ to: s.resolver, value: GRAM('0.1'),
      body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
    expect(await walletRecordOf('🌊🐋')).not.toBeNull();
    // alice transfers the item NFT to bob
    const r = await alice.send({ to: s.itemAddr(nameHash), value: GRAM('0.6'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: GRAM('0.01') }) });
    expect(exitOf(r, s.itemAddr(nameHash))).toBe(0);
    // ownership follows the NFT at all three layers
    expect(await itemOwner(nameHash)).toBe(bob.address.toString());
    expect(await ownerAtRegistrar(nameHash)).toBe(bob.address.toString());
    expect(await ownerAtResolver(nameHash)).toBe(bob.address.toString());
    // seller's record is gone — name no longer resolves to alice
    expect(await walletRecordOf('🌊🐋')).toBeNull();
    // bob can now set his own; alice cannot (403)
    const aliceTry = await alice.send({ to: s.resolver, value: GRAM('0.1'),
      body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
    expect(exitOf(aliceTry, s.resolver)).toBe(403);
    const bobSet = await bob.send({ to: s.resolver, value: GRAM('0.1'),
      body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET, record: walletRecordCell(bob.address) }) });
    expect(exitOf(bobSet, s.resolver)).toBe(0);
    expect(parseWalletRecord((await walletRecordOf('🌊🐋'))!).toString()).toBe(bob.address.toString());
  });

  it('a lapsed name stops resolving after expiry + grace', async () => {
    const { nameHash } = await register(alice, '🔔🔕', 2, 1);
    await alice.send({ to: s.resolver, value: GRAM('0.1'),
      body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
    expect(await walletRecordOf('🔔🔕')).not.toBeNull();
    s.bc.now! += YEAR + GRACE + 10;
    expect(await walletRecordOf('🔔🔕')).toBeNull();
    expect(await ownerAtResolver(nameHash)).toBeNull();
  });
});

describe('B. singles auction: start → bid → outbid refund → settle', () => {
  it('runs an English auction and settles the name to the winner', async () => {
    const name = '🔥';
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    const start = await s.admin.send({ to: s.registrar, value: GRAM('1'),
      body: startAuctionBody({ nameHash, emojiCount: 1, numYears: 1, startBid: GRAM('150'), duration: 86400,
        name, content, signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
    expect(exitOf(start, s.registrar)).toBe(0);
    // first bid must be >= 150; next must be +5%
    expect(await num(s.registrar, 'minNextBid', [nameHash])).toBe(GRAM('150'));
    await bob.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(nameHash) });
    expect(await num(s.registrar, 'minNextBid', [nameHash])).toBe(GRAM('157.5'));
    // carol outbids; bob must be refunded ~150 (made whole via PAY_FEES_SEPARATELY)
    const carolBid = await carol.send({ to: s.registrar, value: GRAM('157.5'), body: placeBidBody(nameHash) });
    let refundToBob = 0n;
    for (const t of carolBid.transactions)
      for (const m of t.outMessages.values())
        if (m.info.dest?.toString() === bob.address.toString()) refundToBob += (m.info as any).value?.coins ?? 0n;
    expect(refundToBob).toBe(GRAM('150')); // exact — outbid bidder made whole
    // advance past close and settle (permissionless)
    s.bc.now! += 86400 + 10;
    const settle = await alice.send({ to: s.registrar, value: GRAM('0.1'), body: settleAuctionBody(nameHash) });
    expect(exitOf(settle, s.registrar)).toBe(0);
    expect(await ownerAtRegistrar(nameHash)).toBe(carol.address.toString());
    expect(await bool(s.registrar, 'isRegistered', [nameHash])).toBe(true);
    // winner holds a tier-1 name and can upgrade it to permanent
    expect(await num(s.registrar, 'emojiCountOf', [nameHash])).toBe(1n);
    const perm = await num(s.registrar, 'permanentPrice');
    const mk = await carol.send({ to: s.registrar, value: perm + GRAM('0.6'), body: makePermanentBody(nameHash) });
    expect(exitOf(mk, s.registrar)).toBe(0);
    expect(await bool(s.registrar, 'isPermanent', [nameHash])).toBe(true);
  });

  it('a bid below the required raise is refunded, not accepted', async () => {
    const name = '💎';
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    await s.admin.send({ to: s.registrar, value: GRAM('1'),
      body: startAuctionBody({ nameHash, emojiCount: 1, numYears: 1, startBid: GRAM('150'), duration: 86400,
        name, content, signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
    await bob.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(nameHash) });
    // carol tries 155 (< 157.5) — must be rejected/refunded and NOT become high bidder
    const low = await carol.send({ to: s.registrar, value: GRAM('155'), body: placeBidBody(nameHash) });
    expect(rejectionReason(low, carol.address)).toBe(432); // ERR_BID_TOO_LOW
    expect(await num(s.registrar, 'minNextBid', [nameHash])).toBe(GRAM('157.5')); // still bob's high
  });
});

describe('C. safety invariants (independently re-derived)', () => {
  it('pricing getters match the authoritative schedule', async () => {
    // (first-year, renewal) per tier, in GRAM
    const table: Record<number, [number, number]> = {
      2: [20, 10], 3: [15, 7.5], 4: [5, 3], 5: [3, 1.5], 6: [1.5, 0.75], 7: [1.5, 0.75],
    };
    for (const [countStr, [fy, ry]] of Object.entries(table)) {
      const count = Number(countStr);
      expect(await num(s.registrar, 'priceRegister', [count, 1])).toBe(GRAM(fy));
      // N-year register = firstYear + (N-1)*renewal
      expect(await num(s.registrar, 'priceRegister', [count, 3])).toBe(GRAM(fy) + 2n * GRAM(ry));
      expect(await num(s.registrar, 'priceRenew', [count, 4])).toBe(4n * GRAM(ry));
    }
    // singles have no first-year price (auction-only)
    expect(await num(s.registrar, 'priceRegister', [1, 1])).toBe(0n);
  });

  it('singles are locked from public registration (auction/AdminMint only)', async () => {
    const name = '👑';
    const nameHash = regNameHash(name);
    const salt = 12345n;
    const content = uriSuffixCell(name);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
      body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
    s.bc.now! += 120;
    const r = await alice.send({ to: s.registrar, value: GRAM('200'),
      body: revealBody({ nameHash, salt, emojiCount: 1, numYears: 1, newOwner: alice.address, name, content,
        signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address) }) });
    expect(exitOf(r, s.registrar)).toBe(427); // ERR_SINGLE_LOCKED (hard throw, pre-state-write)
    expect(await bool(s.registrar, 'isRegistered', [nameHash])).toBe(false);
  });

  it('a tier LIE (attest 3 for a 2-emoji name) is refused by the on-chain segmenter', async () => {
    const name = '🚀🌙'; // genuinely 2 units
    const nameHash = regNameHash(name);
    const salt = 999n;
    const content = uriSuffixCell(name);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
      body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
    s.bc.now! += 120;
    const r = await alice.send({ to: s.registrar, value: GRAM('40'),
      body: revealBody({ nameHash, salt, emojiCount: 3, numYears: 1, newOwner: alice.address, name, content,
        signature: signAttestationV2(nameHash, 3, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address) }) });
    // attested-tier != segmented-tier → hard throw 456 (not a soft refund path)
    expect(exitOf(r, s.registrar)).toBe(456);
  });

  it('a non-emoji ASCII name ("paypal") cannot mint even with a valid signature', async () => {
    // signer is honest in normal flow; here we FORGE a signature with the real key
    // over a non-emoji name to prove the TVM floor (R9-2) stops it regardless.
    const raw = beginCell().storeBuffer(Buffer.from('paypal', 'utf8')).endCell();
    const nameHash = rawHash('paypal'); // the bit-hash the contract binds against
    const salt = 555n;
    const content = uriSuffixCell('paypal');
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
      body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
    s.bc.now! += 120;
    const r = await alice.send({ to: s.registrar, value: GRAM('40'),
      body: revealBody({ nameHash, salt, emojiCount: 6, numYears: 1, newOwner: alice.address, rawName: raw, content,
        signature: signAttestationV2(nameHash, 6, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address) }) });
    expect(exitOf(r, s.registrar)).toBe(462); // ERR_NOT_EMOJI_CODEPOINT
    expect(await bool(s.registrar, 'isRegistered', [nameHash])).toBe(false);
  });

  it('renewal cannot push total term past the 10-year horizon', async () => {
    const { nameHash } = await register(alice, '🍀🍎', 2, 5);
    // already 5y; renew 5 more = 10y (ok), then any more must fail with 448
    const p5 = await num(s.registrar, 'priceRenew', [2, 5]);
    const ok = await alice.send({ to: s.registrar, value: p5 + GRAM('0.6'), body: renewV2Body({ nameHash, numYears: 5 }) });
    expect(exitOf(ok, s.registrar)).toBe(0);
    const p1 = await num(s.registrar, 'priceRenew', [2, 1]);
    const tooLong = await alice.send({ to: s.registrar, value: p1 + GRAM('0.6'), body: renewV2Body({ nameHash, numYears: 1 }) });
    expect(exitOf(tooLong, s.registrar)).toBe(448); // ERR_TERM_TOO_LONG
  });

  it('skin-tone names are rejected in TVM even with a valid signature', async () => {
    // emojiCount 1 would hit the singles-lock (427) first, so use a 2-unit name
    // whose first unit carries a skin tone to reach the TVM skin-tone gate.
    const salt = 777n;
    const content = uriSuffixCell('x'); // arbitrary safe content
    const raw2 = beginCell().storeBuffer(Buffer.from('👍🏽👍', 'utf8')).endCell();
    const nh2 = rawHash('👍🏽👍');
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
      body: commitBody(commitmentHash(nh2, salt, alice.address)) });
    s.bc.now! += 120;
    const r2 = await alice.send({ to: s.registrar, value: GRAM('40'),
      body: revealBody({ nameHash: nh2, salt, emojiCount: 2, numYears: 1, newOwner: alice.address, rawName: raw2, content,
        signature: signAttestationV2(nh2, 2, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address) }) });
    expect(exitOf(r2, s.registrar)).toBe(440); // ERR_SKIN_TONE_BLOCKED
  });
});
