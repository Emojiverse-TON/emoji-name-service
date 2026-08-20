// R14Batch2Fixes.spec.ts — REGRESSION PINS FOR THE R14 DESIGN-LEVEL FIXES.
//
//   R14-1  the attestation names the ISSUANCE PATH, so a signature minted for
//          one of Reveal / StartAuction / AdminMint / AdminImport is
//          structurally invalid on the other three
//   R14-2  SweepCommitment pays a bounty out of the swept commitment's own
//          deposit, and COMMIT_MIN_VALUE rises 0.02 -> 0.05
//   R14-3  AdoptItem (0x29) — permissionless repair of an item that is not from
//          the current issuance, guarded on the item by a nonce mismatch
//   R14-4  AdminImport carries syncNonce and isReserved, so a migration is
//          lossless
//   R14-5  SettleAuction binds the normalization policy the lot was listed under
//   R14-6  the item refuses the dns_next_resolver category, and the TEP-81
//          client we hand integrators cannot be walked in a circle
//   R14-7  SetRoyalty stages behind the 48h handover timelock and is cleared by
//          AcceptAdmin
//
// House rule: every assertion is a MEASUREMENT — an exit code, an owner address,
// a balance delta, a record count — never a reading of the source, and every
// block states the number it produced BEFORE the fix so a regression reads as a
// story rather than as a bare inequality.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell, Dictionary, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
  deployStack, GRAM, YEAR, GRACE, exitOrRefusal, exitOf as computeExit,
  registerOps, Stack, attest, ATT_PURPOSE, sigUntil, ADMIN_PATH_VALUE } from './_fixture';
import {
  regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
  signAttestationV2, startAuctionBody, placeBidBody, settleAuctionBody,
  adminMintBody, adminImportBody, sweepCommitmentBody, adoptItemBody,
  ADOPT_ITEM_MIN_VALUE, setNormalizationPolicyBody, lockNormalizationPolicyBody,
  setNftCollectionBody,
} from '../wrappers/EmojiRegistrarV4';
import {
  itemAddress, mintBody, resyncOwnerBody, itemSetRecordBody, transferBody,
  setRoyaltyBody, applyRoyaltyBody, cancelRoyaltyBody, lockHandoverBody,
  changeAdminBody, acceptAdminBody, COLLECTION_HANDOVER_TIMELOCK, announceMinterBody } from '../wrappers/EmojiNft';
import { walletRecordCell, CATEGORY } from '../wrappers/EmojiResolverV2';
import { resolve } from '../wrappers/tonDnsClient';
import { ITEM_CODE } from './_fixture';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;
let mallory: SandboxContract<TreasuryContract>;

const g = (n: bigint) => (Number(n) / 1e9).toFixed(9);
const item = (h: bigint) => itemAddress(ITEM_CODE(), h, s.collection);

async function num(addr: Address, method: string, args: bigint[] = []): Promise<bigint> {
  const r = await s.bc.runGetMethod(addr, method,
    args.map((v) => ({ type: 'int', value: v } as any)));
  return r.stackReader.readBigNumber();
}
async function regOwner(h: bigint): Promise<Address> {
  return (await s.bc.runGetMethod(s.registrar, 'ownerOf',
    [{ type: 'int', value: h } as any])).stackReader.readAddress();
}
/** get_nft_data -> (init, index, collection, owner, content) */
async function itemOwner(h: bigint): Promise<Address | null> {
  const r = await s.bc.runGetMethod(item(h), 'get_nft_data', []);
  r.stackReader.readBoolean(); r.stackReader.readBigNumber(); r.stackReader.readAddress();
  return r.stackReader.readAddressOpt();
}
/** get_tier -> (emojiCount, syncNonce) */
async function itemNonce(h: bigint): Promise<number> {
  const r = await s.bc.runGetMethod(item(h), 'get_tier', []);
  r.stackReader.readNumber();
  return r.stackReader.readNumber();
}
async function itemTier(h: bigint): Promise<number> {
  return (await s.bc.runGetMethod(item(h), 'get_tier', [])).stackReader.readNumber();
}
/** get_name_record -> (expiresAt, isReserved, inGrace) */
async function itemRecord(h: bigint) {
  const r = await s.bc.runGetMethod(item(h), 'get_name_record', []);
  return { expiresAt: r.stackReader.readNumber(), reserved: r.stackReader.readBoolean(),
           inGrace: r.stackReader.readBoolean() };
}
async function itemRecords(h: bigint) {
  const r = await s.bc.runGetMethod(item(h), 'get_records', []);
  return { count: r.stackReader.readNumber(), dict: r.stackReader.readCellOpt() };
}
/** Buy a name the normal way. Returns the nameHash. */
async function register(name: string, count: number, buyer: SandboxContract<TreasuryContract>,
                        years = 1): Promise<bigint> {
  const h = regNameHash(name), content = uriSuffixCell(name), salt = 0x5a17n;
  await buyer.send({ to: s.registrar, value: GRAM('0.1'),
    body: commitBody(commitmentHash(h, salt, buyer.address)) });
  s.bc.now! += 120;
  const price = await num(s.registrar, 'priceRegister', [BigInt(count), BigInt(years)]);
  const ops = await registerOps(s.bc, s.registrar, name);
  const r = await buyer.send({ to: s.registrar, value: price + ops + GRAM('1'),
    body: revealBody({ nameHash: h, salt, emojiCount: count, numYears: years,
      newOwner: buyer.address, name, content,
      signature: attest(h, count, content, s.signer.secretKey, undefined, s.registrar, buyer.address) }) });
  expect(exitOrRefusal(r, s.registrar), `register ${name}`).toBe(0);
  return h;
}

beforeEach(async () => {
  s = await deployStack({ fund: '200' });
  alice = await s.bc.treasury('alice');
  bob = await s.bc.treasury('bob');
  mallory = await s.bc.treasury('mallory');
  // deployStack leaves cfg.nftCollection unset (V7-18 makes wiring an explicit,
  // one-way-ish admin act); every NFT-facing assertion below needs it wired.
  await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
    body: setNftCollectionBody(s.collection) });
  // R24-4: staging is only half the wiring — the collection must acknowledge.
  await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
});

// ===========================================================================
// R14-1 — the attestation binds the ISSUANCE PATH
// ===========================================================================
describe('R14-1 · one signature, one door', () => {
  // BEFORE THE FIX: all four handlers verified the IDENTICAL preimage, so a
  // single signature was simultaneously valid on all four. The measured attack
  // needed no key leak — an AdminImport attestation, which is by necessity
  // generated in bulk for the whole registry and handed to a migration script,
  // was accepted verbatim in a public Reveal (exit 0, name issued to the
  // replayer) for the price of the list price on a name the migrant owned.
  //
  // Each case below mints an attestation for exactly one path and drives it at
  // all four. The matrix must be diagonal.
  const NAME = '\u{1F680}\u{1F319}';       // 🚀🌙, tier 2
  const SINGLE = '\u{1F31F}';              // 🌟, tier 1 (auction / AdminMint only)

  async function tryReveal(sig: Buffer, name: string, count: number,
                           who: SandboxContract<TreasuryContract>): Promise<number | undefined> {
    const h = regNameHash(name), content = uriSuffixCell(name), salt = 0xbeefn;
    await who.send({ to: s.registrar, value: GRAM('0.1'),
      body: commitBody(commitmentHash(h, salt, who.address)) });
    s.bc.now! += 120;
    const price = await num(s.registrar, 'priceRegister', [BigInt(count), 1n]);
    const ops = await registerOps(s.bc, s.registrar, name);
    const r = await who.send({ to: s.registrar, value: price + ops + GRAM('1'),
      body: revealBody({ nameHash: h, salt, emojiCount: count, numYears: 1,
        newOwner: who.address, name, content, signature: sig }) });
    return exitOrRefusal(r, s.registrar);
  }
  const tryAuction = async (sig: Buffer, name: string, count: number) =>
    computeExit(await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
      body: startAuctionBody({ nameHash: regNameHash(name), emojiCount: count, numYears: 1,
        startBid: GRAM('300'), duration: 86400, name, content: uriSuffixCell(name),
        signature: sig }) }), s.registrar);
  const tryAdminMint = async (sig: Buffer, name: string, count: number) =>
    computeExit(await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
      body: adminMintBody({ nameHash: regNameHash(name), emojiCount: count, numYears: 1,
        owner: alice.address, name, content: uriSuffixCell(name), signature: sig }) }),
      s.registrar);
  const tryImport = async (sig: Buffer, name: string, count: number) =>
    computeExit(await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
      body: adminImportBody({ nameHash: regNameHash(name), emojiCount: count,
        expiresAt: s.bc.now! + YEAR, owner: alice.address, name,
        content: uriSuffixCell(name), signature: sig }) }), s.registrar);

  // R24-1: the attestation now also binds the PAYER, so this helper takes the
  // address that will send the message. Every row below binds the sender of the
  // leg that is EXPECTED TO SUCCEED, which keeps the matrix diagonal for the
  // reason it was written to test: on A3/A4/A5 all three doors are admin-sent, so
  // the sender is identical across the row and PURPOSE is the only variable.
  const mint = (name: string, count: number, purpose: number, sender: Address) =>
    signAttestationV2(regNameHash(name), count, uriSuffixCell(name), s.signer.secretKey,
                      sigUntil(), s.registrar, sender, 0n, purpose);

  it('A1 an AdminImport attestation is REFUSED in a public Reveal — the exploit', async () => {
    // BEFORE: exit 0, and 🚀🌙 belonged to mallory. The migrant's name, taken
    // with a signature that leaked out of an operator's batch job.
    const sig = mint(NAME, 2, ATT_PURPOSE.adminImport, s.admin.address);
    expect(await tryReveal(sig, NAME, 2, mallory), 'replayed import sig on Reveal').toBe(402);
    expect(await num(s.registrar, 'isRegistered', [regNameHash(NAME)])).toBe(0n);
    // R24-1 CONFOUNDS THE ROW ABOVE, SO THE PURPOSE IS RE-ISOLATED HERE. That
    // signature is refused for two independent reasons now — wrong door AND
    // wrong payer. This second leg removes the payer variable: the import
    // attestation is minted FOR mallory, mallory spends it, and it is still 402,
    // which can only be the purpose byte. (The reveal is refused before the
    // commitment is consumed, so the same salt is still live.)
    const boundToMallory = mint(NAME, 2, ATT_PURPOSE.adminImport, mallory.address);
    expect(await tryReveal(boundToMallory, NAME, 2, mallory),
           'import sig bound to the RIGHT payer is still refused on Reveal').toBe(402);
    expect(await num(s.registrar, 'isRegistered', [regNameHash(NAME)])).toBe(0n);
  });

  it('A2 a Reveal attestation is REFUSED on all three admin paths', async () => {
    // BEFORE: every one of these was exit 0. The direction matters as much as
    // A1's: a harvested Reveal signature was a valid AdminImport preimage, so a
    // compromised admin key could write an arbitrary expiry for any name the
    // signer had ever attested.
    const sig = mint(NAME, 2, ATT_PURPOSE.reveal, alice.address);
    expect(await tryAuction(sig, NAME, 2), 'reveal sig on StartAuction').toBe(402);
    expect(await tryAdminMint(sig, NAME, 2), 'reveal sig on AdminMint').toBe(402);
    expect(await tryImport(sig, NAME, 2), 'reveal sig on AdminImport').toBe(402);
    // ...and it still works where it belongs.
    expect(await tryReveal(sig, NAME, 2, alice), 'reveal sig on Reveal').toBe(0);
  });

  it('A3 a StartAuction attestation opens only StartAuction', async () => {
    const sig = mint(SINGLE, 1, ATT_PURPOSE.startAuction, s.admin.address);
    expect(await tryAdminMint(sig, SINGLE, 1), 'auction sig on AdminMint').toBe(402);
    expect(await tryImport(sig, SINGLE, 1), 'auction sig on AdminImport').toBe(402);
    // singles are locked on the public path (427), which is a different refusal
    // and would mask 402 — so the Reveal leg of this row is covered by A2.
    expect(await tryAuction(sig, SINGLE, 1), 'auction sig on StartAuction').toBe(0);
  });

  it('A4 an AdminMint attestation opens only AdminMint', async () => {
    const sig = mint(SINGLE, 1, ATT_PURPOSE.adminMint, s.admin.address);
    expect(await tryAuction(sig, SINGLE, 1), 'mint sig on StartAuction').toBe(402);
    expect(await tryImport(sig, SINGLE, 1), 'mint sig on AdminImport').toBe(402);
    expect(await tryAdminMint(sig, SINGLE, 1), 'mint sig on AdminMint').toBe(0);
  });

  it('A5 an AdminImport attestation opens only AdminImport', async () => {
    const sig = mint(NAME, 2, ATT_PURPOSE.adminImport, s.admin.address);
    expect(await tryAuction(sig, NAME, 2), 'import sig on StartAuction').toBe(402);
    expect(await tryAdminMint(sig, NAME, 2), 'import sig on AdminMint').toBe(402);
    expect(await tryImport(sig, NAME, 2), 'import sig on AdminImport').toBe(0);
  });

  it('A6 the purpose is inside the SIGNED preimage, not a wire field', async () => {
    // The purpose byte lives in the domain cell the signer hashes, alongside the
    // registrar address (V7-29). It is never transmitted, so there is nothing an
    // attacker can edit in the message to change which door a signature opens.
    const a = signAttestationV2(regNameHash(NAME), 2, uriSuffixCell(NAME), s.signer.secretKey,
                                sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.reveal);
    const b = signAttestationV2(regNameHash(NAME), 2, uriSuffixCell(NAME), s.signer.secretKey,
                                sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport);
    expect(a.equals(b)).toBe(false);
    // and the bodies are byte-identical apart from the signature ref
    const bodyA = adminImportBody({ nameHash: regNameHash(NAME), emojiCount: 2,
      expiresAt: s.bc.now! + YEAR, owner: alice.address, name: NAME,
      content: uriSuffixCell(NAME), signature: a });
    const bodyB = adminImportBody({ nameHash: regNameHash(NAME), emojiCount: 2,
      expiresAt: s.bc.now! + YEAR, owner: alice.address, name: NAME,
      content: uriSuffixCell(NAME), signature: b });
    expect(bodyA.bits.toString()).toBe(bodyB.bits.toString());
  });
});

// ===========================================================================
// R14-2 — commitment bloat, and the bounty that makes cleanup automatic
// ===========================================================================
describe('R14-2 · sweeping pays for itself', () => {
  const COMMIT_MIN_VALUE = 50_000_000n;   // was 20_000_000n
  const SWEEP_BOUNTY = 20_000_000n;

  it('B1 the commit floor rose 0.02 -> 0.05, and 0.02 is now refused', async () => {
    // BEFORE: 0.02 GRAM bought 2 cells of permanent account state, against the
    // 1.5 GRAM a NAME pays for the same 2 cells — a 75x discount on the only
    // finite resource in the system. R11Scale measured the consequence: ~721
    // GRAM filled the registrar to TON's 65,536-cell ceiling, after which every
    // state-writing message aborts in the ACTION phase with result code 50 and
    // `totalNames()` never moves, so a monitor built on it is blind.
    const cmt = commitmentHash(regNameHash('\u{1F98A}\u{1F98A}'), 1n, alice.address);
    const low = await alice.send({ to: s.registrar, value: COMMIT_MIN_VALUE - 1n,
      body: commitBody(cmt) });
    // R14B1-1: the floor REFUNDS now instead of throwing. Commit is the one op a
    // user can fire twice by accident and the only one they send before they have
    // a name, and a throw kept the whole deposit whenever the wallet stripped the
    // bounce flag (measured: 0 of 0.15 GRAM back on a double tap). Same floor,
    // same code, read off the refusal channel.
    expect(exitOrRefusal(low, s.registrar), '0.049999999 refused').toBe(406);
    const ok = await alice.send({ to: s.registrar, value: COMMIT_MIN_VALUE,
      body: commitBody(cmt) });
    expect(computeExit(ok, s.registrar), '0.05 accepted').toBe(0);
  });

  it('B2 a sweep PAYS the sweeper, out of the deposit it reclaims', async () => {
    // BEFORE: SweepCommitment existed, was permissionless, and returned the
    // sweeper NOTHING — measured net -0.0009 GRAM per sweep, which is why in
    // practice nobody ran it and the cells sat there until an operator noticed.
    // A permissionless cleanup that nobody is paid to perform is not a defence.
    const cmt = commitmentHash(regNameHash('\u{1F41B}\u{1F41B}'), 7n, mallory.address);
    await mallory.send({ to: s.registrar, value: COMMIT_MIN_VALUE, body: commitBody(cmt) });
    s.bc.now! += 86400 + 10;                       // past the default commitMaxAge

    const before = await bob.getBalance();
    const r = await bob.send({ to: s.registrar, value: GRAM('0.02'),
      body: sweepCommitmentBody(cmt) });
    expect(computeExit(r, s.registrar), 'sweep accepted').toBe(0);
    const after = await bob.getBalance();
    const net = after - before;
    console.log(`\n[B2] sweeper net: ${g(net)} GRAM (bounty ${g(SWEEP_BOUNTY)} less gas)`);
    expect(net, 'the sweeper must come out AHEAD').toBeGreaterThan(0n);
    // profit is bounded by the bounty — no path pays more than the constant
    expect(net).toBeLessThan(SWEEP_BOUNTY);
    // and the commitment is gone. R14-2: a duplicate sweep — which is what a
    // LOST RACE looks like, and racing is rational now that sweeping pays — is
    // refunded rather than confiscated. Before: 0.02 GRAM in, 0 back, every time.
    const loserBefore = await mallory.getBalance();
    const again = await mallory.send({ to: s.registrar, value: GRAM('0.02'),
      body: sweepCommitmentBody(cmt) });
    expect(exitOrRefusal(again, s.registrar), 'lost race, legibly').toBe(413);
    const loserNet = (await mallory.getBalance()) - loserBefore;
    console.log(`[B2] race loser net: ${g(loserNet)} GRAM (was -0.02 flat)`);
    expect(loserNet, 'the loser keeps all but gas').toBeGreaterThan(-GRAM('0.005'));
  });

  it('B3 the payout can never exceed what the commitment deposited', async () => {
    // The whole safety argument is a compile-time inequality, not a runtime
    // check: Commit refuses anything under COMMIT_MIN_VALUE, and SWEEP_BOUNTY is
    // a constant strictly below it. Measured end-to-end on the registrar's own
    // balance: one commit + one sweep must leave it UP, never down.
    const cmt = commitmentHash(regNameHash('\u{1F408}\u{1F408}'), 9n, mallory.address);
    const b0 = (await s.bc.getContract(s.registrar)).balance;
    await mallory.send({ to: s.registrar, value: COMMIT_MIN_VALUE, body: commitBody(cmt) });
    s.bc.now! += 86400 + 10;
    await bob.send({ to: s.registrar, value: GRAM('0.02'), body: sweepCommitmentBody(cmt) });
    const b1 = (await s.bc.getContract(s.registrar)).balance;
    console.log(`[B3] registrar balance ${g(b0)} -> ${g(b1)} across commit+sweep`);
    expect(b1, 'the contract nets the difference, it does not fund the sweeper')
      .toBeGreaterThan(b0);
  });

  it('B3b the bounty clears the sweep cost at MAINNET gas, with margin', async () => {
    // The sandbox runs at 1/6 of mainnet gas, so a bounty sized against a
    // sandbox measurement would be a bounty sized against the wrong number. This
    // re-runs one sweep with params 21 and 25 rewritten to the mainnet schedule
    // (400 nanoton/gas, the same rewrite R11Operability's E-block uses) so the
    // margin is quoted where it has to hold.
    legacyFees(s.bc);
    const cmt = commitmentHash(regNameHash('\u{1F369}\u{1F369}'), 21n, mallory.address);
    await mallory.send({ to: s.registrar, value: COMMIT_MIN_VALUE, body: commitBody(cmt) });
    s.bc.now! += 86400 + 10;
    const before = await bob.getBalance();
    const r = await bob.send({ to: s.registrar, value: GRAM('0.02'),
      body: sweepCommitmentBody(cmt) });
    expect(computeExit(r, s.registrar)).toBe(0);
    const net = (await bob.getBalance()) - before;
    const gas = r.transactions
      .filter((t: any) => t.address.toString(16).padStart(64, '0') === s.registrar.hash.toString('hex'))
      .reduce((a: bigint, t: any) => a + BigInt((t.description as any)?.computePhase?.gasUsed ?? 0), 0n);
    console.log(`\n[B3b] MAINNET gas: sweep used ${gas} gas `
              + `(${g(LEGACY_GAS(gas))} GRAM of compute); sweeper net ${g(net)} `
              + `on a ${g(SWEEP_BOUNTY)} bounty`);
    expect(net, 'still profitable at 6x the sandbox gas price').toBeGreaterThan(0n);
  });

  it('B4 a still-live commitment cannot be swept for the bounty', async () => {
    // The bounty must not become a way to destroy an honest buyer's commitment
    // before they can reveal against it. The window guard is unchanged; this
    // pins that the payout did not quietly open it.
    const cmt = commitmentHash(regNameHash('\u{1F984}\u{1F984}'), 11n, alice.address);
    await alice.send({ to: s.registrar, value: COMMIT_MIN_VALUE, body: commitBody(cmt) });
    s.bc.now! += 3600;
    const r = await mallory.send({ to: s.registrar, value: GRAM('0.02'),
      body: sweepCommitmentBody(cmt) });
    // R14B1-2: refunded rather than thrown — R14-2 made sweeping a race, and this
    // arm is that race one block early. The window guard itself is unchanged.
    expect(exitOrRefusal(r, s.registrar), 'sweep inside the window').toBe(426);
  });

  it('B5 a full commit -> reveal still works at the new floor', async () => {
    // The floor is also the Commit handler's gas ceiling. Raising it must not
    // break the one flow every buyer takes.
    const h = await register('\u{1F340}\u{1F340}', 2, alice);
    expect((await regOwner(h)).toString()).toBe(alice.address.toString());
  });
});

// ===========================================================================
// R14-4 — a migration that preserves what the holder paid for
// ===========================================================================
describe('R14-4 · AdminImport carries the sync history and the reserved flag', () => {
  const NAME = '\u{1F3E0}\u{1F3E0}';
  const h = () => regNameHash(NAME);
  const impSig = () => signAttestationV2(h(), 2, uriSuffixCell(NAME), s.signer.secretKey,
                                         sigUntil(), s.registrar,
                                         s.admin.address,   // R24-1: AdminImport is admin-sent
                                         0n, ATT_PURPOSE.adminImport);

  it('D1 an imported nonce survives a later transfer — the registry follows the NFT', async () => {
    // BEFORE: issueName hardcoded 1 for an unseen name, so every name that had
    // ever been transferred (nonce >= 2 on its item) imported as nonce 1. The
    // item then relayed its own nonce on the next transfer, the F-12 guard
    // dropped it, and the registry kept the SELLER — permanently, with
    // AdminImport unable to overwrite and no SETCODE to fix it.
    const r = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
      body: adminImportBody({ nameHash: h(), emojiCount: 2, expiresAt: s.bc.now! + YEAR,
        syncNonce: 7, owner: alice.address, name: NAME, content: uriSuffixCell(NAME),
        signature: impSig() }) });
    expect(computeExit(r, s.registrar)).toBe(0);
    expect(await num(s.registrar, 'syncNonceOf', [h()]), 'registry nonce').toBe(7n);
    expect(await itemNonce(h()), 'item nonce').toBe(7);

    // now sell it: the item relays nonce 7, the registry holds 7, so it lands.
    const t = await alice.send({ to: item(h()), value: GRAM('0.5'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address,
                           forwardTonAmount: 0n }) });
    expect(computeExit(t, item(h())), 'transfer').toBe(0);
    expect((await itemOwner(h()))!.toString()).toBe(bob.address.toString());
    expect((await regOwner(h())).toString(), 'registry followed the NFT')
      .toBe(bob.address.toString());
  });

  it('D2 the same import WITHOUT the nonce reproduces the old divergence', async () => {
    // The control. `syncNonce` omitted means "no history" (0), which derives 1 —
    // correct for a name that never had an item, and exactly the bug for one that
    // did. Kept as a test so the difference is visible rather than asserted.
    const r = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
      body: adminImportBody({ nameHash: h(), emojiCount: 2, expiresAt: s.bc.now! + YEAR,
        owner: alice.address, name: NAME, content: uriSuffixCell(NAME),
        signature: impSig() }) });
    expect(computeExit(r, s.registrar)).toBe(0);
    expect(await num(s.registrar, 'syncNonceOf', [h()])).toBe(1n);
  });

  it('D3 a reserved single stays reserved through an import', async () => {
    // BEFORE: sendMint hardcoded isReserved false, so a reserved foundation
    // single imported `true -> false` and deployed TRANSFERABLE. R7-5 forbids
    // flipping the flag back ON mid-life (it is a seizure primitive), so the
    // foundation's hold was gone with no op able to restore it.
    const N = '\u{1F451}';                       // 👑, a single
    const hs = regNameHash(N);
    const sig = signAttestationV2(hs, 1, uriSuffixCell(N), s.signer.secretKey,
                                  sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport);
    const r = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
      body: adminImportBody({ nameHash: hs, emojiCount: 1, expiresAt: s.bc.now! + YEAR,
        isReserved: true, owner: alice.address, name: N, content: uriSuffixCell(N),
        signature: sig }) });
    expect(computeExit(r, s.registrar)).toBe(0);
    expect((await itemRecord(hs)).reserved, 'isReserved carried across').toBe(true);
    // and the item is genuinely non-transferable, which is what the flag means
    const t = await alice.send({ to: itemAddress(ITEM_CODE(), hs, s.collection),
      value: GRAM('0.5'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address,
                           forwardTonAmount: 0n }) });
    expect(computeExit(t, itemAddress(ITEM_CODE(), hs, s.collection)),
           'reserved item refuses transfer').toBe(403);
  });

  it('D4 an ordinary issuance is unaffected: nonce still starts at 1, never reserved', async () => {
    const hh = await register('\u{1F955}\u{1F955}', 2, alice);
    expect(await num(s.registrar, 'syncNonceOf', [hh])).toBe(1n);
    expect((await itemRecord(hh)).reserved).toBe(false);
  });

  it('D5 a carried nonce cannot rewrite a LIVE record and step around F-12', async () => {
    // `carryNonce` is honoured only for a name this registry has never seen, and
    // AdminImport refuses any name already present (405). Both guards, measured.
    const hh = await register('\u{1F9C1}\u{1F9C1}', 2, alice);
    expect(await num(s.registrar, 'syncNonceOf', [hh])).toBe(1n);
    const N = '\u{1F9C1}\u{1F9C1}';
    const sig = signAttestationV2(hh, 2, uriSuffixCell(N), s.signer.secretKey,
                                  sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport);
    const r = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
      body: adminImportBody({ nameHash: hh, emojiCount: 2, expiresAt: s.bc.now! + YEAR,
        syncNonce: 999, owner: mallory.address, name: N, content: uriSuffixCell(N),
        signature: sig }) });
    expect(computeExit(r, s.registrar), 'import over a live name').toBe(405);
    expect(await num(s.registrar, 'syncNonceOf', [hh])).toBe(1n);
    expect((await regOwner(hh)).toString()).toBe(alice.address.toString());
  });
});

// ===========================================================================
// R14-3 — AdoptItem
// ===========================================================================
describe('R14-3 · AdoptItem repairs an item that is not from the current issuance', () => {
  // THE DEPLOY WINDOW is the state both repairable divergences live in: a name
  // registered while `cfg.nftCollection` is still unset has NO item, and V7-18b
  // deliberately allows the FIRST wiring afterwards. Everything the admin can
  // then do to that item — including R13X-2's nonce-0 mint — is done to an item
  // the registrar has never written to.
  //
  // Note this is also why an admin Mint onto a LIVE item is not the reproduction:
  // R13X-2 records that control case as item exit 411 ERR_STILL_VALID, registry
  // unchanged. The seizure primitive only ever reached items that did not exist.
  async function deployWindow() {
    s = await deployStack({ fund: '200' });
    alice = await s.bc.treasury('alice');
    bob = await s.bc.treasury('bob');
    mallory = await s.bc.treasury('mallory');
  }
  /** register in the deploy window, then wire the collection.
   *  Takes no treasury: `deployWindow` rebinds `alice`/`bob`/`mallory` to a NEW
   *  Blockchain, and a SandboxContract captured before that call would send on
   *  the old one — which fails as a commit-timing error and reads as a bug in
   *  the thing under test. */
  async function orphaned(name: string) {
    await deployWindow();
    const h = await register(name, 2, alice);
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
      body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    return h;
  }
  /** the R13X-2 admin mint: creates the item with the nonce-0 sentinel */
  async function adminMintItem(h: bigint, name: string, owner: Address) {
    const m = await s.admin.send({ to: s.collection, value: GRAM('0.2'),
      body: mintBody({ nameHash: h, owner, expiresAt: s.bc.now! + YEAR,
        isReserved: false, emojiCount: 2, syncNonce: 1,
        individualContent: uriSuffixCell(name) }) });
    expect(computeExit(m, item(h)), 'admin mint lands on a never-deployed item').toBe(0);
    expect(await itemNonce(h), 'R13X-2 sentinel').toBe(0);
  }

  it('C1 an admin-minted item (nonce 0) can be adopted back — R13X-2 left it dead', async () => {
    // BEFORE: R13X-2 correctly made an ADMIN-originated collection Mint stamp
    // syncNonce 0, closing a seizure path. But 0 can never equal a live record's
    // nonce, so the F-12 guard drops that item's relays FOREVER, and the only
    // previous repair — an admin mint — is the thing that causes it. Measured
    // below and unchanged by this fix: item owner mallory, registry owner alice,
    // ResyncOwner exit 0 and the registry does not move. AdminImport cannot
    // overwrite (405) and LockImports closes even that.
    const N = '\u{1F3AF}\u{1F3AF}';
    const h = await orphaned(N);
    await adminMintItem(h, N, mallory.address);
    expect((await itemOwner(h))!.toString()).toBe(mallory.address.toString());
    expect(await num(s.registrar, 'syncNonceOf', [h])).toBe(1n);

    await mallory.send({ to: item(h), value: GRAM('0.2'), body: resyncOwnerBody() });
    expect((await regOwner(h)).toString(), 'F-12 drops the nonce-0 relay')
      .toBe(alice.address.toString());

    // AFTER: anyone can heal it, and every field comes from `names`.
    const a = await bob.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'),
      body: adoptItemBody(h) });
    expect(computeExit(a, s.registrar), 'AdoptItem').toBe(0);
    expect(computeExit(a, item(h)), 'the item accepts the repair').toBe(0);
    expect((await itemOwner(h))!.toString(), 'item restored to the paying holder')
      .toBe(alice.address.toString());
    expect(await itemNonce(h), 'nonce back in step with the registry').toBe(1);
    expect((await regOwner(h)).toString()).toBe(alice.address.toString());
    // and the link is LIVE again: a real transfer now relays and lands
    await alice.send({ to: item(h), value: GRAM('0.5'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address,
                           forwardTonAmount: 0n }) });
    expect((await regOwner(h)).toString(), 'the registry follows the NFT again')
      .toBe(bob.address.toString());
  });

  it('C2 adopt DOES cover a name whose item was never minted — R17-1, the round\'s HIGH', async () => {
    // R17-1 / R18-I1. THIS TEST USED TO PIN THE HIGH.
    //
    // It asserted item exit 405 and called the refusal "the honest boundary",
    // reasoning that a first mint driven from the registry would deploy an item
    // with no TEP-64 suffix, and that letting the permissionless caller supply
    // one would let a stranger fix a wrong URI onto a holder's name.
    //
    // The content argument survives; the REFUSAL did not. Three independent R17
    // specialists converged on the same state: a buyer whose mint died at the
    // collection (every registrar -> collection message is NoBounce, so a
    // minter/nftCollection disagreement throws 402, KEEPS the value and returns
    // exit 0 to the buyer) held a registry record they could never sell, never
    // set a record on, and never repair — 405 from AdoptItem, 405 from PushTerm,
    // 405 from AskTransfer, forever, with the registrar keeping 0.219 GRAM. And
    // `wrappers/EmojiRegistrarV4.ts:591-595` plus the contract's own comment both
    // advertised this op as handling exactly that case, "or with no item at all".
    //
    // The nonce guard is VACUOUS when there is nothing to seize: a null owner is
    // not a party to any transfer, so pushing the registry's owner down onto it
    // cannot invert the direction of truth. The branch now first-inits.
    //
    // The content residual is kept and pinned below: the repaired orphan carries
    // NO individual content, because there was never a truthful place to get one.
    // That is a metadata gap, not an ownership one.
    const NAME = '\u{1F4E6}\u{1F4E6}';
    const h = await orphaned(NAME);
    // precondition: the account does not exist at all — `get_nft_data` cannot even
    // be called on it, which is R17-1's first symptom for an indexer.
    expect((await s.bc.getContract(item(h))).accountState?.type ?? 'uninit').toBe('uninit');
    const a = await bob.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'),
      body: adoptItemBody(h) });
    expect(computeExit(a, s.registrar), 'the registrar forwards').toBe(0);
    expect(computeExit(a, item(h)), 'the item first-inits instead of answering 405').toBe(0);
    expect((await itemOwner(h))!.toString(), 'the paying holder gets their NFT')
      .toBe(alice.address.toString());
    expect(await itemNonce(h), 'in step with the registry').toBe(1);

    // THE RESIDUAL, PINNED: no individual content. `isReserved` and `content` are
    // untouched on the first-init path because the registrar holds neither, and
    // AdoptItem is permissionless — inventing a suffix here is R17-4's hazard on
    // purpose. The collection's admin `Mint` supplies it afterwards.
    const d = await s.bc.runGetMethod(item(h), 'get_nft_data', []);
    d.stackReader.readBoolean(); d.stackReader.readBigNumber();
    d.stackReader.readAddress(); d.stackReader.readAddressOpt();
    expect(d.stackReader.readCell().bits.length, 'repaired orphan carries no suffix').toBe(0);

    // AND IT IS A WORKING NAME, NOT A HUSK — the thing R17-1 said was impossible.
    await alice.send({ to: item(h), value: GRAM('0.5'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address,
                           forwardTonAmount: 0n }) });
    expect((await itemOwner(h))!.toString()).toBe(bob.address.toString());
    expect((await regOwner(h)).toString(), 'and the registry follows it')
      .toBe(bob.address.toString());

    // …and the repair is still one-shot: a replay finds the nonces equal (421).
    const replay = await bob.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'),
      body: adoptItemBody(h) });
    expect(computeExit(replay, item(h)), 'adopt stays idempotent').toBe(421);
  });

  it('C3 adopt is REFUSED when the item is in step — it cannot reassign a live name', async () => {
    // THE PROPERTY THAT MAKES IT SAFE TO BE PERMISSIONLESS.
    //
    // Pushing an owner DOWNWARDS inverts the system's direction of truth:
    // ownership belongs to the item, the term belongs to the registrar. A buyer
    // who took the NFT on a marketplace after a dropped relay is the true owner
    // while `names` still shows the seller — and an unguarded re-mint from
    // `names` would hand the NFT back to the seller for one message. The item's
    // nonce comparison is what separates that case from a genuine repair.
    const N = '\u{1F511}\u{1F511}';
    const h = await register(N, 2, alice);
    await alice.send({ to: item(h), value: GRAM('0.5'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address,
                           forwardTonAmount: 0n }) });
    expect((await itemOwner(h))!.toString()).toBe(bob.address.toString());
    expect((await regOwner(h)).toString()).toBe(bob.address.toString());

    const a = await mallory.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'),
      body: adoptItemBody(h) });
    expect(computeExit(a, s.registrar), 'registrar accepts and forwards').toBe(0);
    expect(computeExit(a, item(h)), 'the ITEM refuses: already in sync').toBe(421);
    expect((await itemOwner(h))!.toString(), 'the NFT did not move')
      .toBe(bob.address.toString());
  });

  it('C4 adopt is idempotent — a replay finds the nonces equal and is a no-op', async () => {
    const N = '\u{1F501}\u{1F501}';
    const h = await orphaned(N);
    await adminMintItem(h, N, mallory.address);
    const first = await bob.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'),
      body: adoptItemBody(h) });
    expect(computeExit(first, item(h)), 'first adopt lands').toBe(0);
    const second = await bob.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'),
      body: adoptItemBody(h) });
    expect(computeExit(second, item(h)), 'replay refused').toBe(421);
    expect((await itemOwner(h))!.toString()).toBe(alice.address.toString());
  });

  it('C5 adopt does NOT wipe records when the owner is unchanged — no free grief', async () => {
    // If adopt wiped unconditionally, any stranger could erase a live holder's
    // wallet binding for the price of one message, on any name whose item
    // happened to be out of step. The wipe exists so a name issued to a NEW
    // holder never resolves to the previous one; with the owner unchanged there
    // is no new holder — the same reasoning renewal (UpdateExpiry) and the
    // resolver's same-owner SyncNameOwner already apply (R8-7).
    const N = '\u{1F4DD}\u{1F4DD}';
    const h = await orphaned(N);
    await adminMintItem(h, N, alice.address);          // out of step, SAME owner
    await alice.send({ to: item(h), value: GRAM('0.2'),
      body: itemSetRecordBody({ category: CATEGORY.wallet,
                                record: walletRecordCell(alice.address) }) });
    expect((await itemRecords(h)).count).toBe(1);

    const a = await mallory.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'),
      body: adoptItemBody(h) });
    expect(computeExit(a, item(h)), 'adopt lands').toBe(0);
    expect(await itemNonce(h)).toBe(1);
    expect((await itemRecords(h)).count, "the holder's record survived").toBe(1);
  });

  it('C6 adopt DOES wipe records when the owner changes — a seized item is cleaned', async () => {
    // The other half of the same rule: when adopt takes the item back off an
    // admin-mint squatter, the squatter's records must not survive on the
    // rightful holder's name.
    const N = '\u{1F9F9}\u{1F9F9}';
    const h = await orphaned(N);
    await adminMintItem(h, N, mallory.address);
    await mallory.send({ to: item(h), value: GRAM('0.2'),
      body: itemSetRecordBody({ category: CATEGORY.wallet,
                                record: walletRecordCell(mallory.address) }) });
    expect((await itemRecords(h)).count).toBe(1);

    await bob.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'),
      body: adoptItemBody(h) });
    expect((await itemOwner(h))!.toString()).toBe(alice.address.toString());
    expect((await itemRecords(h)).count, "the squatter's record is gone").toBe(0);
  });

  it('C7 adopt refuses an unknown name, an under-funded call and an unwired collection', async () => {
    const unknown = regNameHash('\u{1F31E}\u{1F31E}');
    const r1 = await bob.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'),
      body: adoptItemBody(unknown) });
    expect(exitOrRefusal(r1, s.registrar), 'unknown name').toBe(407);

    const h = await register('\u{1F30A}\u{1F30A}', 2, alice);
    const r2 = await bob.send({ to: s.registrar, value: GRAM('0.05'), body: adoptItemBody(h) });
    expect(exitOrRefusal(r2, s.registrar), 'under-funded refunds, never throws').toBe(406);

    // V7-18b forbids repointing a live collection, so the unwired case is only
    // reachable from the deploy window — which is exactly where it matters.
    await deployWindow();
    const h2 = await register('\u{1F30B}\u{1F30B}', 2, alice);
    const r3 = await bob.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'),
      body: adoptItemBody(h2) });
    expect(exitOrRefusal(r3, s.registrar), 'no collection wired').toBe(464);
  });

  it('C8 an ADMIN Mint cannot borrow the adopt branch', async () => {
    // `adopt` is stamped false by the collection for any sender that is not the
    // minter, for the same reason R13X-2 stamps syncNonce 0: the adopt branch
    // skips the content overwrite and the record wipe, which is only correct
    // when the registrar is re-asserting a record it holds. The decisive
    // measurement is the nonce — the adopt branch writes `msg.syncNonce` (1),
    // the ordinary path writes the R13X-2 sentinel (0).
    const N = '\u{1F6E1}\u{1F6E1}';
    const h = await orphaned(N);
    const m = await s.admin.send({ to: s.collection, value: GRAM('0.2'),
      body: mintBody({ nameHash: h, owner: mallory.address, expiresAt: s.bc.now! + YEAR,
        isReserved: false, emojiCount: 2, syncNonce: 1, adopt: true,
        individualContent: uriSuffixCell(N) }) });
    expect(computeExit(m, item(h)), 'lands on the ordinary reassign path').toBe(0);
    expect(await itemNonce(h), 'still the R13X-2 sentinel, not the adopt path').toBe(0);
  });
});

// ===========================================================================
// R14-5 — the settled name is issued under the policy in force, or refused
// ===========================================================================
describe('R14-5 · SettleAuction binds the policy the lot was listed under', () => {
  const LOT = '\u{1F31F}';   // 🌟, a single — auction-only

  async function listAndBid(policy: bigint = 0n): Promise<bigint> {
    const h = regNameHash(LOT);
    // V7-29: the attestation binds the policy in force at listing time.
    const sig = signAttestationV2(h, 1, uriSuffixCell(LOT), s.signer.secretKey,
                                  sigUntil(), s.registrar, s.admin.address, policy, ATT_PURPOSE.startAuction);
    const r = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
      body: startAuctionBody({ nameHash: h, emojiCount: 1, numYears: 1,
        startBid: GRAM('300'), duration: 86400, name: LOT, content: uriSuffixCell(LOT),
        signature: sig }) });
    expect(computeExit(r, s.registrar), 'list').toBe(0);
    await alice.send({ to: s.registrar, value: GRAM('300'), body: placeBidBody(h) });
    return h;
  }

  it('E1 a lot settles normally when the policy has not moved', async () => {
    const h = await listAndBid();
    s.bc.now! += 86400 + 10;
    const r = await bob.send({ to: s.registrar, value: GRAM('0.5'),
      body: settleAuctionBody(h) });
    expect(exitOrRefusal(r, s.registrar), 'settle').toBe(0);
    expect((await regOwner(h)).toString()).toBe(alice.address.toString());
  });

  // R24-2 REVERSED THIS AND THE TEST IS INVERTED IN PLACE.
  //
  // ORIGINAL TITLE: 'E2 a policy change REFUSES the settle and refunds the winner
  // in full'. R14-5's reasoning about the RISK was sound — a lot listed under
  // policy v1 and minted after v2 was published and locked is a name issued
  // under a ruleset the project has publicly disowned — but the REMEDY was an
  // admin primitive for voiding a won auction:
  //
  //   admin lists 🚀 at 150 -> Alice bids 150 -> the window closes and Alice is
  //   the winner -> the admin, unhappy with 150, sends SetNormalizationPolicy
  //   (plain admin op, no timelock, no per-lot targeting) -> ANY settler now
  //   triggers the abort -> Alice is refunded, the lot is deleted, the name is
  //   free, and AdminMint takes it permanently.
  //
  // That is a free option on every bid, exercisable AFTER the clearing price is
  // public — and `CancelAuction` twenty lines below refuses any lot holding a
  // bid precisely so a bidder can never be stranded, so this was a second,
  // unguarded door to the outcome the first door forbids. Settle is unreachable
  // with `endsAt == 0` and `endsAt` stays 0 until the FIRST BID, so the branch
  // could only ever fire when a bidder's money was already custodied.
  //
  // Both live references agree that a lot with stakes is untouchable: telemint
  // snapshots `auction_config` into item state and refuses cancellation once
  // there are stakes; ton-blockchain/dns-contract refuses even a VALIDATOR-VOTED
  // seizure while an auction is in flight (413).
  //
  // So the compare is gone and the lot settles under the policy in force at the
  // hammer.
  //
  // R24-7 ADDENDUM — THE SNAPSHOT ITSELF IS GONE TOO, AND THAT IS THE POINT.
  // The paragraph above used to end "the snapshot itself stays and is still
  // asserted — E3 reads it — it simply no longer voids anything". A 256-bit
  // inline field nothing reads is not free: `Auction` is a DICT VALUE, so the
  // key label plus the whole struct must fit ONE 1023-bit cell, and with the
  // orphan present a lot listed at a large `startBid` overflowed at the first
  // bid (exit 8, AFTER `PlaceBid` accepted the money). R24-7 deleted the field
  // and the `auctionPolicyHash` getter with it; E3 below is inverted to pin the
  // removal. The lot-level assertion here becomes the property that is now the
  // real invariant: the lot is UNTOUCHED by a policy change, which is visible in
  // `auctionOf` rather than in a snapshot nothing enforces.
  it('E2 R24-2: a policy change does NOT void a won lot — it settles under the snapshot', async () => {
    const h = await listAndBid();
    // was: `auctionPolicyHash(h) === 0n` (the listing-time snapshot). R24-7
    // removed the field; the lot's own terms are what must survive the policy
    // change, so read those instead — same subject, a field that still exists.
    const lot0 = await s.bc.runGetMethod(s.registrar, 'auctionOf', [{ type: 'int', value: h } as any]);
    lot0.stackReader.readAddressOpt();                       // highBidder
    const hammer0 = lot0.stackReader.readBigNumber();        // highBid
    expect(hammer0, 'the lot carries a live bid before the policy moves').toBe(GRAM('300'));

    await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
      body: setNormalizationPolicyBody(0x1234n) });
    await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
      body: lockNormalizationPolicyBody() });
    expect(await num(s.registrar, 'normalizationPolicy'), 'the live policy really moved').toBe(0x1234n);
    s.bc.now! += 86400 + 10;

    const before = await alice.getBalance();
    const r = await bob.send({ to: s.registrar, value: GRAM('0.5'),
      body: settleAuctionBody(h) });
    expect(exitOrRefusal(r, s.registrar), 'settle runs').toBe(0);
    const back = (await alice.getBalance()) - before;
    console.log(`\n[E2] winner received ${g(back)} back of a 300 GRAM hammer (expect ~0)`);
    // was: `back > 299.999` — the winner was refunded and the lot deleted.
    expect(back, 'the winner must NOT be refunded: they won').toBeLessThan(GRAM('0.01'));
    expect(await num(s.registrar, 'isRegistered', [h]), 'the name IS issued').toBe(-1n);
    const owner = (await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
      .stackReader.readAddress();
    expect(owner.toString(), 'and it belongs to the winner').toBe(alice.address.toString());
    expect(await num(s.registrar, 'hasAuction', [h]), 'the lot is consumed').toBe(0n);
  });

  // R24-7 INVERTED THIS TEST IN PLACE.
  //
  // ORIGINAL TITLE: 'E3 the lot snapshot is readable, so an admin can see what a
  // policy change costs'. It asserted `auctionPolicyHash(h) == 0xabcd` for a lot
  // listed under that policy, and `0` for a name with no lot.
  //
  // The premise died with R24-2: "what a policy change costs" was the SETTLE
  // ABORT, and once that compare was gone the getter answered a question with no
  // consequence attached — its own docstring still described the abort, so it was
  // precisely the reading an operator would have acted on. R24-7 then deleted the
  // field for a second, harder reason: 256 inline bits in a DICT VALUE whose leaf
  // must fit 1023 bits, which is what made a large-`startBid` lot overflow (exit
  // 8) the moment a bid landed. Getter and field went together.
  //
  // So the test now pins the REMOVAL, which is the property that must not
  // regress: re-adding the field is re-adding the overflow. A missing get-method
  // is exit 11 out of TVM, and @ton/sandbox surfaces that as a throw.
  it('E3 R24-7: the lot policy snapshot and its getter are GONE (removing them is what fits the leaf)', async () => {
    await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
      body: setNormalizationPolicyBody(0xabcdn) });
    const h = await listAndBid(0xabcdn);
    await expect(num(s.registrar, 'auctionPolicyHash', [h]))
      .rejects.toThrow(/exit_code: 11/);
    await expect(num(s.registrar, 'auctionPolicyHash', [regNameHash('\u{1F600}')]))
      .rejects.toThrow(/exit_code: 11/);
    // ...and the lot it used to describe is intact and readable through the
    // getter that survived, so nothing an operator actually needs was lost.
    expect(await num(s.registrar, 'hasAuction', [h]), 'the lot is live').toBe(-1n);
    const lot = await s.bc.runGetMethod(s.registrar, 'auctionOf', [{ type: 'int', value: h } as any]);
    expect(lot.stackReader.readAddressOpt()?.toString(), 'high bidder').toBe(alice.address.toString());
  });

  it('E4 an auction that outlives its attestation still settles — expiry is NOT re-checked', async () => {
    // Deliberate, and argued in the handler. `sigValidUntil` is a replay defence
    // on the LISTING message, which StartAuction already consumed. Re-checking it
    // at settle would make every real auction unsettleable, because the signer
    // issues short-lived attestations and the lot's own window runs for days.
    const h = regNameHash(LOT);
    const until = s.bc.now! + 600;
    const sig = signAttestationV2(h, 1, uriSuffixCell(LOT), s.signer.secretKey,
                                  until, s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
    await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
      body: startAuctionBody({ nameHash: h, emojiCount: 1, numYears: 1,
        startBid: GRAM('300'), duration: 86400, sigValidUntil: until, name: LOT,
        content: uriSuffixCell(LOT), signature: sig }) });
    await alice.send({ to: s.registrar, value: GRAM('300'), body: placeBidBody(h) });
    s.bc.now! += 86400 + 10;                   // long past `until`
    const r = await bob.send({ to: s.registrar, value: GRAM('0.5'),
      body: settleAuctionBody(h) });
    expect(exitOrRefusal(r, s.registrar)).toBe(0);
    expect((await regOwner(h)).toString()).toBe(alice.address.toString());
  });
});

// ===========================================================================
// R14-6 — no resolver cycles
// ===========================================================================
describe('R14-6 · a name cannot delegate, and the client cannot be walked in a circle', () => {
  it('F1 the item REFUSES a dns_next_resolver record', async () => {
    // BEFORE: exit 0. The record sat in one of the eight category slots, was
    // returned as a terminal answer (this item always reports the whole query
    // resolved, because it is one name and answers only for itself), and pointed
    // a naive TEP-81 client at another name — or at itself.
    const h = await register('\u{1F517}\u{1F517}', 2, alice);
    const nextResolver = beginCell()
      .storeUint(0xba93, 16).storeAddress(item(h)).endCell();
    const r = await alice.send({ to: item(h), value: GRAM('0.2'),
      body: itemSetRecordBody({ category: CATEGORY.dnsNextResolver, record: nextResolver }) });
    expect(computeExit(r, item(h)), 'delegation category refused').toBe(422);
    expect((await itemRecords(h)).count, 'no slot consumed, no rent charged').toBe(0);
  });

  it('F2 every other category still works, including one carrying that TAG', async () => {
    // The 0xba93 record TAG is deliberately NOT sniffed under other categories.
    // Records are opaque by design, a tag check would be incomplete (nest it one
    // cell down and it vanishes), and a next_resolver-shaped cell filed under
    // `wallet` is simply a malformed wallet record. The client is what has to be
    // robust to it — see F3.
    const h = await register('\u{1F4CD}\u{1F4CD}', 2, alice);
    const ok = await alice.send({ to: item(h), value: GRAM('0.2'),
      body: itemSetRecordBody({ category: CATEGORY.wallet,
                                record: walletRecordCell(alice.address) }) });
    expect(computeExit(ok, item(h))).toBe(0);
    const odd = await alice.send({ to: item(h), value: GRAM('0.2'),
      body: itemSetRecordBody({ category: CATEGORY.profile,
        record: beginCell().storeUint(0xba93, 16).storeAddress(alice.address).endCell() }) });
    expect(computeExit(odd, item(h)), 'a malformed record is still just a record').toBe(0);
    expect((await itemRecords(h)).count).toBe(2);
  });

  it('F3 the client we hand integrators cannot be kept walking', async () => {
    // BEFORE: `maxHops` was the ONLY thing stopping the walk, and it is a
    // DEFAULT PARAMETER on a function we hand to other teams. The reply that
    // kept the loop alive was a resolver claiming MORE resolved bits than it was
    // asked: `query.subarray(bits / 8)` then yields an EMPTY buffer, after which
    // the query never shrinks again and A -> B -> A ran to the hop cap. Measured
    // with the cap raised to 1,000,000: 1,000,000 get-method calls.
    //
    // With the over-claim refused, the query STRICTLY shrinks on every
    // delegation, so the walk is bounded by the name's own length regardless of
    // `maxHops`. The visited-set is defence in depth on top of that — it cannot
    // fire while the over-claim guard holds, which is the point.
    const A = new Address(0, Buffer.alloc(32, 0xaa)).toString();
    const B = new Address(0, Buffer.alloc(32, 0xbb)).toString();
    const nextTo = (addr: string) => beginCell().storeUint(0xba93, 16)
      .storeAddress(Address.parse(addr)).endCell();

    let calls = 0;
    const overclaim = async (at: string) => {
      calls++;
      return { bits: 4096, data: nextTo(at === A ? B : A) };
    };
    const r1 = await resolve((at) => overclaim(at), A, 'x.emoji', undefined, 1_000_000);
    expect(r1.ok).toBe(false);
    expect(r1.reason, 'refused, not walked').toMatch(/resolved bits/);
    expect(calls, 'one call, then stop').toBe(1);

    // and a hostile chain that plays by the rules still terminates on the name's
    // own length, with the hop budget effectively unlimited
    calls = 0;
    const chain = async (at: string) => { calls++; return { bits: 8, data: nextTo(at === A ? B : A) }; };
    const r2 = await resolve((at) => chain(at), A, 'x.emoji', undefined, 1_000_000);
    expect(r2.ok).toBe(false);
    console.log(`\n[F3] hostile delegation chain terminated after ${calls} calls `
              + `(hop budget was 1,000,000): ${r2.reason}`);
    expect(calls, 'bounded by the query length, not by maxHops').toBeLessThan(20);
  });
});

// ===========================================================================
// R14-7 — SetRoyalty stages
// ===========================================================================
describe('R14-7 · SetRoyalty is neither instant nor retroactive once handover is locked', () => {
  /** handover_royalty() -> (num, den, dest, at) */
  async function pendingRoyalty() {
    const r = await s.bc.runGetMethod(s.collection, 'handover_royalty', []);
    return { num: r.stackReader.readNumber(), den: r.stackReader.readNumber(),
             dest: r.stackReader.readAddressOpt(), at: r.stackReader.readNumber() };
  }
  async function royalty() {
    const r = await s.bc.runGetMethod(s.collection, 'royalty_params', []);
    return { num: r.stackReader.readNumber(), den: r.stackReader.readNumber(),
             dest: r.stackReader.readAddress() };
  }

  it('G1 before LockHandover it still applies immediately — the bootstrap carve-out', async () => {
    const r = await s.admin.send({ to: s.collection, value: GRAM('0.1'),
      body: setRoyaltyBody({ numerator: 7, denominator: 100, destination: bob.address }) });
    expect(computeExit(r, s.collection)).toBe(0);
    expect((await royalty()).num).toBe(7);
    expect((await pendingRoyalty()).at, 'nothing staged').toBe(0);
  });

  it('G2 after LockHandover it STAGES for 48h and does not touch live items', async () => {
    // BEFORE: exit 0 and `get_royalty_params` reported the new split in the SAME
    // BLOCK, retroactively, for every item the collection had ever minted —
    // measured 5% -> 25% with LockHandover already pulled. `get_royalty_params`
    // is read at SALE time, so a holder listing an NFT could have their proceeds
    // re-cut between listing and sale with no warning. Every sibling setter
    // (SetMinter R7-11, SetResolver R8-1, SetContent R9-5) already staged; this
    // was the last instant one, and LockHandover did not cover it at all.
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: lockHandoverBody() });
    const r = await s.admin.send({ to: s.collection, value: GRAM('0.1'),
      body: setRoyaltyBody({ numerator: 25, denominator: 100, destination: mallory.address }) });
    expect(computeExit(r, s.collection)).toBe(0);
    expect((await royalty()).num, 'live royalty UNMOVED').toBe(5);
    const p = await pendingRoyalty();
    expect(p.num).toBe(25);
    expect(p.dest!.toString()).toBe(mallory.address.toString());
    expect(p.at, 'visible for the full 48 hours').toBe(s.bc.now! + COLLECTION_HANDOVER_TIMELOCK);

    // early apply is refused
    expect(computeExit(await bob.send({ to: s.collection, value: GRAM('0.1'),
      body: applyRoyaltyBody() }), s.collection), 'early').toBe(411);
    s.bc.now! += COLLECTION_HANDOVER_TIMELOCK;
    expect(computeExit(await bob.send({ to: s.collection, value: GRAM('0.1'),
      body: applyRoyaltyBody() }), s.collection), 'permissionless finish').toBe(0);
    expect((await royalty()).num).toBe(25);
  });

  it('G3 the admin can cancel a staged royalty; a stranger cannot', async () => {
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: lockHandoverBody() });
    await s.admin.send({ to: s.collection, value: GRAM('0.1'),
      body: setRoyaltyBody({ numerator: 25, denominator: 100, destination: mallory.address }) });
    expect(computeExit(await mallory.send({ to: s.collection, value: GRAM('0.1'),
      body: cancelRoyaltyBody() }), s.collection), 'stranger').toBe(401);
    expect(computeExit(await s.admin.send({ to: s.collection, value: GRAM('0.1'),
      body: cancelRoyaltyBody() }), s.collection), 'admin').toBe(0);
    expect((await pendingRoyalty()).at).toBe(0);
    expect((await royalty()).num).toBe(5);
  });

  it('G4 AcceptAdmin clears a staged royalty — R8-6/R9-5 rule, seventh slot', async () => {
    // The delayed-action key R7-12 describes, pointed at the secondary-sale
    // proceeds of every name: the outgoing admin stages a maximal
    // royalty (the 30% R7-6 ceiling) minutes before the successor accepts, and
    // 48 hours later ANYONE fires ApplyRoyalty. Both prior staged slots shipped
    // without this half on their first draft; it is here from the start.
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: lockHandoverBody() });
    await s.admin.send({ to: s.collection, value: GRAM('0.1'),
      body: changeAdminBody(bob.address) });
    await s.admin.send({ to: s.collection, value: GRAM('0.1'),
      body: setRoyaltyBody({ numerator: 30, denominator: 100, destination: mallory.address }) });
    expect((await pendingRoyalty()).num).toBe(30);

    s.bc.now! += COLLECTION_HANDOVER_TIMELOCK;
    expect(computeExit(await bob.send({ to: s.collection, value: GRAM('0.1'),
      body: acceptAdminBody() }), s.collection)).toBe(0);
    expect((await pendingRoyalty()).at, 'the successor inherits nothing unapproved').toBe(0);
    expect(computeExit(await mallory.send({ to: s.collection, value: GRAM('0.1'),
      body: applyRoyaltyBody() }), s.collection), 'nothing left to apply').toBe(412);
    expect((await royalty()).num).toBe(5);
  });

  it('G5 the R7-6 value bounds still bind, and now bind at STAGING time', async () => {
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: lockHandoverBody() });
    const r = await s.admin.send({ to: s.collection, value: GRAM('0.1'),
      body: setRoyaltyBody({ numerator: 101, denominator: 100, destination: bob.address }) });
    expect(computeExit(r, s.collection), 'rejected before it is ever staged').toBe(405);
    expect((await pendingRoyalty()).at).toBe(0);
  });
});

// R23 — the pessimistic row, by name. B3b's whole claim is that a budget
// survives the WORSE schedule; the header this replaces already said "any
// constant sized against a sandbox measurement is sized against the wrong
// number", which was right about the direction and wrong about which row was
// mainnet. See tests/_chainfees.ts.
import { legacyFees, gasCost, gasBudget, MAINNET_LEGACY_6X } from './_chainfees';

// R23b — gas cost and its inverse, PRICED FROM THE SCHEDULE THIS FILE INSTALLS
// rather than from a `* 400n` written into each log line and assert.
//
// `400` was the basechain price until 2026-04-29. Thirteen sites across the
// suite spelled it into a multiplication or a divisor; two of them were live
// assertions, so a config vote moved a test's PASS boundary silently. These are
// exact against the old literals on the legacy row (its flat tranche is exactly
// 100 gas x 400 nanoton, so `gasCost(LEGACY, g) === 400n * g` for g >= 100) —
// the numbers in this file did not move, only where they come from.
const LEGACY_GAS = (gas: bigint) => gasCost(MAINNET_LEGACY_6X, gas);
const LEGACY_BUDGET = (value: bigint) => gasBudget(MAINNET_LEGACY_6X, value);

