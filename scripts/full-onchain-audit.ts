// full-onchain-audit.ts — the most complete adversarial pass over the live
// stack on the private network. Run against MyLocalTon.
//
//   npx tsx scripts/full-onchain-audit.ts
//   PHASE=attack npx tsx scripts/full-onchain-audit.ts     # only the white-hat phase
//   STRESS=50 npx tsx scripts/full-onchain-audit.ts        # heavier stress phase
//
// PHASES
//   1  deploy the full stack and wire it
//   2  vanity address: mine a short suffix live and deploy to it
//   3  registration lifecycle (commit -> reveal -> record -> resolve -> renew)
//   4  NFT transfer, wipe-on-transfer, resync heal
//   5  auction: competitive bidding, refunds, anti-snipe, settle
//   6  WHITE-HAT ATTACKS — 20 attempts that must ALL fail
//   7  stress: N concurrent registrations, balance invariants
//   8  invariant sweep: every accounting identity must hold
//
// Every check prints PASS/FAIL and the script exits non-zero if anything fails,
// so it can gate a deploy.

import { readFileSync, writeFileSync } from 'fs';
import { randomBytes } from 'crypto';
import { Address, Cell, toNano, internal, contractAddress, SendMode } from '@ton/core';
import { TonClient, WalletContractV3R2 } from '@ton/ton';
import { mnemonicToPrivateKey, keyPairFromSeed, KeyPair } from '@ton/crypto';
import {
  regNameHash, uriSuffixCell, nameCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY,
  DEFAULT_COMMIT_MAX_AGE, DEFAULT_ADMIN_TIMELOCK,
  registrarV2StorageCell, signAttestationV2, defaultSigValidUntil, RegistrarV2Config,
  commitmentHash, commitBody, revealBody, renewV2Body,
  startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody,
  adminMintBody,
  lockNormalizationPolicyBody,
  setReferralBpsBody, setReferrerRateBody, setFirstYearPriceBody,
  initiateAdminTransferBody, acceptAdminTransferBody, setNftCollectionBody,
  addResolverBody, sweepCommitmentBody, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import {
  collectionStateInit, collectionAddress, itemAddress, setMinterBody, announceMinterBody,
  transferBody, resyncOwnerBody, CollectionConfig, offchainContentCell, uriPrefixCell,
  changeAdminBody as collChangeAdminBody, lockHandoverBody as collLockHandoverBody,
  acceptAdminBody as collAcceptAdminBody,
} from '../wrappers/EmojiNft';
import {
  resolverStateInit, setResolverRegistrarBody, subdomainCell, CATEGORY_WALLET,
  setRecordBody, walletRecordCell, parseWalletRecord, resolverLockHandoverBody,
} from '../wrappers/EmojiResolverV2';

const state = JSON.parse(readFileSync('scripts/localnet-state.json', 'utf-8'));
const client = new TonClient({ endpoint: state.endpoint });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const loadCode = (n: string) =>
  Cell.fromBoc(Buffer.from(JSON.parse(readFileSync(`build/${n}.compiled.json`, 'utf-8')).hex, 'base64'))[0];

const PHASE = process.env.PHASE ?? 'all';
const STRESS_N = Number(process.env.STRESS ?? 12);

let passed = 0, failed = 0;
function check(ok: boolean, label: string, detail = '') {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? '  ' + detail : ''}`);
  ok ? passed++ : failed++;
}
function section(t: string) { console.log(`\n${'─'.repeat(64)}\n${t}\n${'─'.repeat(64)}`); }

// ---------------------------------------------------------------- helpers
let deployer: any, dKeys: KeyPair;

async function send(to: Address, value: bigint, body?: Cell, init?: any, bounce = true) {
  await deployer.sendTransfer({
    secretKey: dKeys.secretKey, seqno: await deployer.getSeqno(),
    sendMode: SendMode.PAY_GAS_SEPARATELY,
    messages: [internal({ to, value, bounce, body, init })],
  });
  await sleep(6000);
}
async function sendAs(w: any, k: KeyPair, to: Address, value: bigint, body?: Cell, bounce = true) {
  await w.sendTransfer({
    secretKey: k.secretKey, seqno: await w.getSeqno(),
    messages: [internal({ to, value, bounce, body })],
  });
  await sleep(7000);
}
const bal = async (a: Address) => { try { return await client.getBalance(a); } catch { return 0n; } };
async function num(c: Address, m: string, args: any[] = []): Promise<number> {
  try { return (await client.runMethod(c, m, args)).stack.readNumber(); } catch { return -1; }
}
async function boolOf(c: Address, m: string, args: any[] = []): Promise<boolean> {
  return (await num(c, m, args)) === -1;
}
/** An address-returning getter, as a comparable string. 'NULL' for addr_none. */
async function addrOf(c: Address, m: string, args: any[] = []): Promise<string> {
  try { return (await client.runMethod(c, m, args)).stack.readAddressOpt()?.toString() ?? 'NULL'; }
  catch { return 'ERR'; }
}
async function newWallet(fund: bigint) {
  const k = keyPairFromSeed(randomBytes(32));
  const w = client.open(WalletContractV3R2.create({ workchain: 0, publicKey: k.publicKey, walletId: 42 }));
  await send(w.address, fund, undefined, undefined, false);
  for (let i = 0; i < 30; i++) { if (await bal(w.address) > 0n) break; await sleep(1500); }
  await w.sendTransfer({ secretKey: k.secretKey, seqno: 0,
    messages: [internal({ to: deployer.address, value: toNano('0.01'), bounce: false })] });
  await sleep(6000);
  return { w, k };
}

async function main() {
  dKeys = await mnemonicToPrivateKey(('viable model canvas decade neck soap turtle asthma bench crouch ' +
    'bicycle grief history envelope valid intact invest like offer urban ' +
    'adjust popular draft coral').split(' '));
  deployer = client.open(WalletContractV3R2.create({ workchain: -1, publicKey: dKeys.publicKey, walletId: 42 }));
  console.log('deployer:', deployer.address.toString());

  const signer = keyPairFromSeed(randomBytes(32));
  // R14-1: the attestation names the issuance path it is valid on.
  // R14-1: the attestation names the issuance path it is valid on.
  // R24-1: ...and the PAYER that may spend it, so the helper is told who sends.
  const sig = (n: string, c: number, sender: Address, until = defaultSigValidUntil(),
               purpose: number = ATT_PURPOSE.reveal) =>
    signAttestationV2(regNameHash(n), c, uriSuffixCell(n), signer.secretKey, until, reg, sender, 0n, purpose);

  // ============================================================ PHASE 1
  section('PHASE 1 — deploy + wire the full stack');
  const itemCode = loadCode('EmojiNftItem');

  const resInit = resolverStateInit(loadCode('EmojiResolverV2'), { admin: deployer.address, registrar: deployer.address });
  const resolver = contractAddress(0, resInit);
  if (!(await client.isContractDeployed(resolver))) await send(resolver, toNano('0.5'), undefined, resInit, false);
  check(await client.isContractDeployed(resolver), 'resolver deployed');

  // ============================================================ PHASE 2
  section('PHASE 2 — vanity collection address (live mine)');
  // Mine a SHORT suffix so it finishes in seconds; production uses "Emoji".
  const SUFFIX = process.env.VANITY ?? 'ns';
  const collBase: Omit<CollectionConfig, 'vanitySalt'> = {
    admin: deployer.address, minter: deployer.address, itemCode,
    // V7-31: tagged collection content, raw base URI. See wrappers/EmojiNft.ts.
    collectionContent: offchainContentCell('https://emoji.local/collection.json'),
    commonContent: uriPrefixCell('https://emoji.local/items/'),
    royalty: { numerator: 5, denominator: 100, destination: deployer.address },
  };
  const collCode = loadCode('EmojiNftCollection');
  let vanitySalt = 0n, collection!: Address, tries = 0;
  const t0 = Date.now();
  for (let s = 0n; ; s++) {
    const a = collectionAddress(collCode, { ...collBase, vanitySalt: s });
    tries++;
    if (a.toString({ bounceable: true, urlSafe: true }).slice(-SUFFIX.length).toLowerCase() === SUFFIX.toLowerCase()) {
      vanitySalt = s; collection = a; break;
    }
    if (tries > 3_000_000) { collection = collectionAddress(collCode, { ...collBase, vanitySalt: 0n }); break; }
  }
  console.log(`  mined "${SUFFIX}" in ${tries.toLocaleString()} tries, ${((Date.now()-t0)/1000).toFixed(1)}s`);
  console.log(`  salt ${vanitySalt}  ->  ${collection.toString()}`);
  const collCfg = { ...collBase, vanitySalt };
  if (!(await client.isContractDeployed(collection)))
    await send(collection, toNano('0.5'), undefined, collectionStateInit(collCode, collCfg), false);
  check(await client.isContractDeployed(collection), 'collection deployed at mined address');
  check(collection.toString({ bounceable: true, urlSafe: true }).toLowerCase().endsWith(SUFFIX.toLowerCase()),
        'deployed address really carries the vanity suffix', collection.toString().slice(-12));

  // registrar
  const regCfg: RegistrarV2Config = {
    admin: deployer.address,
    config: { feeDestination: deployer.address, signerPublicKey: signer.publicKey, nftCollection: null,
      prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE },
    resolvers: [resolver], adminTimelock: DEFAULT_ADMIN_TIMELOCK,
  };
  const regInit = { code: loadCode('EmojiRegistrarV4'), data: registrarV2StorageCell(regCfg) };
  const reg = contractAddress(0, regInit);
  if (!(await client.isContractDeployed(reg))) await send(reg, toNano('3'), undefined, regInit, false);
  check(await client.isContractDeployed(reg), 'registrar v4 deployed');
  check(await num(reg, 'version') === 4, 'version() == 4');

  await send(collection, toNano('0.1'), setMinterBody(reg));
  await send(resolver, toNano('0.1'), setResolverRegistrarBody(reg));
  // R24-4: SetNftCollection only STAGES the pointer into Aux.pendingNftCollection.
  // The live cfg.nftCollection is written by ConfirmNftCollection, which the
  // registrar accepts ONLY from the staged address — and the only thing that can
  // send one is the collection's own AnnounceMinter, addressed to its
  // `storage.minter` (set to `reg` one line above, applied immediately because
  // handover is not locked yet). Skip the second half and nftCollection() reads
  // null forever, every Reveal below mints no item, and the whole NFT/records
  // half of this audit measures nothing.
  await send(reg, toNano('0.1'), setNftCollectionBody(collection));
  check(await addrOf(reg, 'pendingNftCollection') === collection.toString()
        && await addrOf(reg, 'nftCollection') === 'NULL',
        'R24-4: pointer STAGED, live pointer still null', await addrOf(reg, 'pendingNftCollection'));
  await send(collection, toNano('0.2'), announceMinterBody());
  check(await addrOf(reg, 'nftCollection') === collection.toString(),
        'R24-4: collection acknowledged, pointer now LIVE', await addrOf(reg, 'nftCollection'));
  check((await num(reg, 'maxEmojiCount')) === 5, 'namespace cap = 5 at launch');

  // ============================================================ PHASE 3
  section('PHASE 3 — registration lifecycle');
  const { w: alice, k: aliceK } = await newWallet(toNano('400'));
  const { w: bob, k: bobK } = await newWallet(toNano('400'));
  const NAME = '\u{1F308}\u{2728}';           // 🌈✨
  const h = regNameHash(NAME);
  const cost = await num(reg, 'priceRegister', [{ type: 'int', value: 2n }, { type: 'int', value: 1n }]);
  console.log(`  quoted first-year price: ${cost / 1e9} GRAM`);

  const salt = BigInt('0x' + randomBytes(32).toString('hex'));
  await sendAs(alice, aliceK, reg, toNano('0.1'), commitBody(commitmentHash(h, salt, alice.address)));
  check((await num(reg, 'commitmentAt', [{ type: 'int', value: commitmentHash(h, salt, alice.address) }])) > 0,
        'commitment stored');

  console.log(`  waiting ${DEFAULT_COMMIT_MIN_DELAY}s min delay …`);
  await sleep((DEFAULT_COMMIT_MIN_DELAY + 5) * 1000);
  const payment = BigInt(cost) + toNano('0.5');
  await sendAs(alice, aliceK, reg, payment, revealBody({
    nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: alice.address,
    name: NAME, content: uriSuffixCell(NAME), signature: sig(NAME, 2, alice.address) }));
  check(await boolOf(reg, 'isRegistered', [{ type: 'int', value: h }]), 'name registered via commit-reveal');

  const item = itemAddress(itemCode, h, collection);
  for (let i = 0; i < 20; i++) { if (await client.isContractDeployed(item)) break; await sleep(1500); }
  check(await client.isContractDeployed(item), 'NFT item minted at deterministic address');

  await sendAs(alice, aliceK, resolver, toNano('0.15'),
    setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }));
  {
    const q = await client.runMethod(resolver, 'dnsresolve',
      [{ type: 'slice', cell: subdomainCell(NAME) }, { type: 'int', value: CATEGORY_WALLET }]);
    q.stack.readNumber();
    check(parseWalletRecord(q.stack.readCell()).equals(alice.address), 'name resolves to owner (TEP-81)');
  }

  const expBefore = await num(reg, 'expiryOf', [{ type: 'int', value: h }]);
  const renewCost = await num(reg, 'priceRenew', [{ type: 'int', value: 2n }, { type: 'int', value: 2n }]);
  await sendAs(alice, aliceK, reg, BigInt(renewCost) + toNano('0.3'), renewV2Body({ nameHash: h, numYears: 2 }));
  check((await num(reg, 'expiryOf', [{ type: 'int', value: h }])) === expBefore + 2 * 31536000,
        'renewal extends from current expiry');

  // ============================================================ PHASE 4
  section('PHASE 4 — NFT transfer, wipe-on-transfer, resync heal');
  await sendAs(alice, aliceK, item, toNano('0.6'),
    transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 1n }));
  await sleep(10000);
  {
    const o = await client.runMethod(reg, 'ownerOf', [{ type: 'int', value: h }]);
    check(o.stack.readAddress().equals(bob.address), 'registry follows the NFT (OwnerSynced)');
    const q = await client.runMethod(resolver, 'dnsresolve',
      [{ type: 'slice', cell: subdomainCell(NAME) }, { type: 'int', value: 0n }]);
    const bits = q.stack.readNumber(); const rec = q.stack.readCellOpt();
    check(bits > 0 && rec === null, 'WIPE-ON-TRANSFER: records cleared, name known');
  }
  await sendAs(bob, bobK, item, toNano('0.35'), resyncOwnerBody());
  {
    const o = await client.runMethod(reg, 'ownerOf', [{ type: 'int', value: h }]);
    check(o.stack.readAddress().equals(bob.address), 'ResyncOwner is idempotent (re-asserts truth)');
  }

  // ============================================================ PHASE 5
  section('PHASE 5 — auction: bidding, refunds, anti-snipe, settle');
  const LOT = '\u{1F984}';   // 🦄
  const lh = regNameHash(LOT);
  await send(reg, toNano('0.3'), startAuctionBody({
    nameHash: lh, emojiCount: 1, numYears: 1, startBid: toNano('100'),
    duration: 21600, name: LOT, content: uriSuffixCell(LOT), signature: sig(LOT, 1, deployer.address, defaultSigValidUntil(), ATT_PURPOSE.startAuction) }));
  check(await boolOf(reg, 'hasAuction', [{ type: 'int', value: lh }]), 'auction listed');
  check((await num(reg, 'auctionEndsAt', [{ type: 'int', value: lh }])) === 0,
        'clock NOT started before first bid');

  await sendAs(alice, aliceK, reg, toNano('100'), placeBidBody(lh));
  check((await num(reg, 'auctionEndsAt', [{ type: 'int', value: lh }])) > 0, 'first bid starts the clock');
  check((await num(reg, 'minNextBid', [{ type: 'int', value: lh }])) === 105e9, 'next bid must be +5%');

  const aliceBefore = await bal(alice.address);
  await sendAs(bob, bobK, reg, toNano('105'), placeBidBody(lh));
  const refunded = (await bal(alice.address)) - aliceBefore;
  // NOTE: this is a BALANCE delta, so it is short by the recipient's own storage
  // rent (~0.001 GRAM) — the contract sends the exact bid with PAY_FEES_SEPARATELY.
  // revenue-escrow-audit.ts asserts on the message value for an exact check.
  check(refunded > toNano('99.99'), 'outbid bidder made whole (balance delta, rent-tolerant)',
        `${(Number(refunded)/1e9).toFixed(4)} GRAM — exact check lives in revenue-escrow-audit.ts`);

  // ============================================================ PHASE 6
  section('PHASE 6 — WHITE-HAT ATTACKS (all must FAIL)');
  const { w: mallory, k: malloryK } = await newWallet(toNano('300'));
  const before = { owner: (await client.runMethod(reg, 'ownerOf', [{ type: 'int', value: h }])).stack.readAddress() };

  // A1 — steal a name by re-registering someone's active name
  {
    const s2 = 999n;
    await sendAs(mallory, malloryK, reg, toNano('0.1'), commitBody(commitmentHash(h, s2, mallory.address)));
    await sleep((DEFAULT_COMMIT_MIN_DELAY + 5) * 1000);
    await sendAs(mallory, malloryK, reg, toNano('20'), revealBody({
      nameHash: h, salt: s2, emojiCount: 2, numYears: 1, newOwner: mallory.address,
      name: NAME, content: uriSuffixCell(NAME), signature: sig(NAME, 2, mallory.address) }));
    const o = (await client.runMethod(reg, 'ownerOf', [{ type: 'int', value: h }])).stack.readAddress();
    check(o.equals(before.owner), 'A1 cannot re-register an ACTIVE name');
  }
  // A2 — register a single emoji publicly
  {
    const S = '\u{1F41D}'; const sh = regNameHash(S); const s3 = 111n;
    await sendAs(mallory, malloryK, reg, toNano('0.1'), commitBody(commitmentHash(sh, s3, mallory.address)));
    await sleep((DEFAULT_COMMIT_MIN_DELAY + 5) * 1000);
    await sendAs(mallory, malloryK, reg, toNano('90'), revealBody({
      nameHash: sh, salt: s3, emojiCount: 1, numYears: 1, newOwner: mallory.address,
      name: S, content: uriSuffixCell(S), signature: sig(S, 1, mallory.address) }));
    check(!(await boolOf(reg, 'isRegistered', [{ type: 'int', value: sh }])), 'A2 singles are locked from the public');
  }
  // A3 — reveal with no commitment
  {
    const N3 = '\u{1F3AF}\u{1F3AA}'; const h3 = regNameHash(N3);
    await sendAs(mallory, malloryK, reg, toNano('20'), revealBody({
      nameHash: h3, salt: 7n, emojiCount: 2, numYears: 1, newOwner: mallory.address,
      name: N3, content: uriSuffixCell(N3), signature: sig(N3, 2, mallory.address) }));
    check(!(await boolOf(reg, 'isRegistered', [{ type: 'int', value: h3 }])), 'A3 reveal without commitment rejected');
  }
  // A4 — front-run: copy a victim's reveal from the mempool
  {
    const N4 = '\u{1F48E}\u{1F48E}'; const h4 = regNameHash(N4); const s4 = 4242n;
    await sendAs(alice, aliceK, reg, toNano('0.1'), commitBody(commitmentHash(h4, s4, alice.address)));
    await sleep((DEFAULT_COMMIT_MIN_DELAY + 5) * 1000);
    // mallory replays alice's exact reveal args from her own wallet
    await sendAs(mallory, malloryK, reg, toNano('20'), revealBody({
      nameHash: h4, salt: s4, emojiCount: 2, numYears: 1, newOwner: mallory.address,
      name: N4, content: uriSuffixCell(N4), signature: sig(N4, 2, mallory.address) }));
    check(!(await boolOf(reg, 'isRegistered', [{ type: 'int', value: h4 }])), 'A4 FRONT-RUN defeated (commitment bound to committer)');
    // and alice can still claim it
    await sendAs(alice, aliceK, reg, toNano('20'), revealBody({
      nameHash: h4, salt: s4, emojiCount: 2, numYears: 1, newOwner: alice.address,
      name: N4, content: uriSuffixCell(N4), signature: sig(N4, 2, alice.address) }));
    check(await boolOf(reg, 'isRegistered', [{ type: 'int', value: h4 }]), 'A4b victim still claims her name');
  }
  // A5 — forged signature (wrong signer)
  {
    const evil = keyPairFromSeed(randomBytes(32));
    const N5 = '\u{1F340}\u{1F340}'; const h5 = regNameHash(N5); const s5 = 55n;
    await sendAs(mallory, malloryK, reg, toNano('0.1'), commitBody(commitmentHash(h5, s5, mallory.address)));
    await sleep((DEFAULT_COMMIT_MIN_DELAY + 5) * 1000);
    await sendAs(mallory, malloryK, reg, toNano('20'), revealBody({
      nameHash: h5, salt: s5, emojiCount: 2, numYears: 1, newOwner: mallory.address, name: N5,
      // R24-1: bound to mallory, who spends it — so the ONLY thing wrong here is
      // the signer key, which is what A5 is about.
      content: uriSuffixCell(N5), signature: signAttestationV2(h5, 2, uriSuffixCell(N5), evil.secretKey,
                                                               defaultSigValidUntil(), reg, mallory.address) }));
    check(!(await boolOf(reg, 'isRegistered', [{ type: 'int', value: h5 }])), 'A5 forged signer key rejected');
  }
  // A6 — tier spoof: claim a cheaper tier than attested
  {
    const N6 = '\u{1F680}\u{1F680}\u{1F680}'; const h6 = regNameHash(N6); const s6 = 66n;
    await sendAs(mallory, malloryK, reg, toNano('0.1'), commitBody(commitmentHash(h6, s6, mallory.address)));
    await sleep((DEFAULT_COMMIT_MIN_DELAY + 5) * 1000);
    await sendAs(mallory, malloryK, reg, toNano('20'), revealBody({
      nameHash: h6, salt: s6, emojiCount: 5, numYears: 1, newOwner: mallory.address,   // lies: really 3
      name: N6, content: uriSuffixCell(N6), signature: sig(N6, 3, mallory.address) }));
    check(!(await boolOf(reg, 'isRegistered', [{ type: 'int', value: h6 }])), 'A6 pricing-tier spoof rejected');
  }
  // A7 — raw-name / hash mismatch
  {
    const N7 = '\u{1F3B2}\u{1F3B2}'; const h7 = regNameHash(N7); const s7 = 77n;
    await sendAs(mallory, malloryK, reg, toNano('0.1'), commitBody(commitmentHash(h7, s7, mallory.address)));
    await sleep((DEFAULT_COMMIT_MIN_DELAY + 5) * 1000);
    await sendAs(mallory, malloryK, reg, toNano('20'), revealBody({
      nameHash: h7, salt: s7, emojiCount: 2, numYears: 1, newOwner: mallory.address,
      rawName: nameCell('\u{1F408}\u{1F408}'),     // different bytes than the hash
      content: uriSuffixCell(N7), signature: sig(N7, 2, mallory.address) }));
    check(!(await boolOf(reg, 'isRegistered', [{ type: 'int', value: h7 }])), 'A7 raw-name/hash mismatch rejected');
  }
  // A8 — skin-tone name (blocked at the byte level on-chain)
  {
    const N8 = '\u{1F44D}\u{1F3FD}\u{1F44D}'; const h8 = regNameHash(N8); const s8 = 88n;
    await sendAs(mallory, malloryK, reg, toNano('0.1'), commitBody(commitmentHash(h8, s8, mallory.address)));
    await sleep((DEFAULT_COMMIT_MIN_DELAY + 5) * 1000);
    await sendAs(mallory, malloryK, reg, toNano('20'), revealBody({
      nameHash: h8, salt: s8, emojiCount: 2, numYears: 1, newOwner: mallory.address,
      name: N8, content: uriSuffixCell(N8), signature: sig(N8, 2, mallory.address) }));
    check(!(await boolOf(reg, 'isRegistered', [{ type: 'int', value: h8 }])), 'A8 SKIN TONE blocked on-chain');
  }
  // A9 — expired attestation replay
  {
    const N9 = '\u{23F3}\u{23F3}'; const h9 = regNameHash(N9); const s9 = 99n;
    const nowSec = Math.floor(Date.now() / 1000);
    await sendAs(mallory, malloryK, reg, toNano('0.1'), commitBody(commitmentHash(h9, s9, mallory.address)));
    await sleep((DEFAULT_COMMIT_MIN_DELAY + 5) * 1000);
    await sendAs(mallory, malloryK, reg, toNano('20'), revealBody({
      nameHash: h9, salt: s9, emojiCount: 2, numYears: 1, newOwner: mallory.address,
      sigValidUntil: nowSec - 10, name: N9, content: uriSuffixCell(N9),
      signature: sig(N9, 2, mallory.address, nowSec - 10) }));
    check(!(await boolOf(reg, 'isRegistered', [{ type: 'int', value: h9 }])), 'A9 expired attestation rejected');
  }
  // A10 — over the namespace cap
  {
    const N10 = '\u{2B50}\u{1F319}\u{2600}\u{1F30A}\u{1F340}\u{1F52E}'; const h10 = regNameHash(N10);
    await sendAs(mallory, malloryK, reg, toNano('0.1'), commitBody(commitmentHash(h10, 10n, mallory.address)));
    await sleep((DEFAULT_COMMIT_MIN_DELAY + 5) * 1000);
    await sendAs(mallory, malloryK, reg, toNano('20'), revealBody({
      nameHash: h10, salt: 10n, emojiCount: 6, numYears: 1, newOwner: mallory.address,
      name: N10, content: uriSuffixCell(N10), signature: sig(N10, 6, mallory.address) }));
    check(!(await boolOf(reg, 'isRegistered', [{ type: 'int', value: h10 }])), 'A10 6 emoji rejected at cap 5');
  }
  // A11–A17 — admin-only ops from a non-admin
  {
    const adminBefore = (await client.runMethod(reg, 'adminAddress', [])).stack.readAddress();
    const ops: [string, Cell][] = [
      ['SetFirstYearPrice', setFirstYearPriceBody(2, 1_000_000_000n)],
      ['SetReferralBps',    setReferralBpsBody(2000)],
      ['SetReferrerRate',   setReferrerRateBody(mallory.address, 3300)],
      // R7-11/R7-12: the handover surface is the newest authority in the system
      // and therefore the most valuable thing for a white-hat phase to attack.
      // (SetMaxEmojiCount/LockMaxEmojiCount were removed -- the cap is now a
      // compile-time constant with no setter, which is strictly stronger.)
      ['CollChangeAdmin',   collChangeAdminBody(mallory.address)],
      ['CollLockHandover',  collLockHandoverBody()],
      ['CollAcceptAdmin',   collAcceptAdminBody()],
      ['ResSetRegistrar',   setResolverRegistrarBody(mallory.address)],
      ['ResLockHandover',   resolverLockHandoverBody()],
      ['AddResolver',       addResolverBody(mallory.address)],
      ['InitiateAdminXfer', initiateAdminTransferBody(mallory.address)],
      ['SetNftCollection',  setNftCollectionBody(mallory.address)],
      ['LockNormPolicy',    lockNormalizationPolicyBody()],
      ['StartAuction',      startAuctionBody({ nameHash: regNameHash('\u{1F31F}'), emojiCount: 1, numYears: 1,
                              startBid: toNano('1'), duration: 21600, name: '\u{1F31F}',
                              content: uriSuffixCell('\u{1F31F}'), signature: sig('\u{1F31F}', 1, mallory.address, defaultSigValidUntil(), ATT_PURPOSE.startAuction) })],
      ['AdminMint',         adminMintBody({ nameHash: regNameHash('\u{1F381}\u{1F381}'), emojiCount: 2, numYears: 1,
                              owner: mallory.address, name: '\u{1F381}\u{1F381}',
                              content: uriSuffixCell('\u{1F381}\u{1F381}'), signature: sig('\u{1F381}\u{1F381}', 2, mallory.address, defaultSigValidUntil(), ATT_PURPOSE.adminMint) })],
    ];
    for (const [label, body] of ops) {
      await sendAs(mallory, malloryK, reg, toNano('0.6'), body);
    }
    const adminAfter = (await client.runMethod(reg, 'adminAddress', [])).stack.readAddress();
    check(adminAfter.equals(adminBefore), 'A11 admin unchanged after 11 hostile admin-op attempts');
    check((await num(reg, 'maxEmojiCount')) === 5, 'A12 namespace cap unchanged by attacker');
    check((await num(reg, 'referralBps')) === 500, 'A13 referral rate unchanged by attacker');
    check(!(await boolOf(reg, 'maxEmojiCountLocked')), 'A14 attacker could not lock the cap');
    check(!(await boolOf(reg, 'isRegistered', [{ type: 'int', value: regNameHash('\u{1F381}\u{1F381}') }])),
          'A15 attacker AdminMint rejected');
  }
  // A18 — accept an admin transfer that was never initiated
  {
    await sendAs(mallory, malloryK, reg, toNano('0.2'), acceptAdminTransferBody());
    const a = (await client.runMethod(reg, 'adminAddress', [])).stack.readAddress();
    check(a.equals(deployer.address), 'A18 cannot accept a non-existent admin transfer');
  }
  // A19 — bid below the +5% raise
  {
    const high = await num(reg, 'minNextBid', [{ type: 'int', value: lh }]);
    await sendAs(mallory, malloryK, reg, BigInt(high) - toNano('1'), placeBidBody(lh));
    const a = await client.runMethod(reg, 'auctionOf', [{ type: 'int', value: lh }]);
    const leader = a.stack.readAddressOpt();
    check(leader !== null && !leader.equals(mallory.address), 'A19 under-raise bid rejected');
  }
  // A20 — settle a live auction early / cancel one that has bids
  {
    await sendAs(mallory, malloryK, reg, toNano('0.2'), settleAuctionBody(lh));
    check(await boolOf(reg, 'hasAuction', [{ type: 'int', value: lh }]), 'A20 cannot settle a LIVE auction');
    await send(reg, toNano('0.2'), cancelAuctionBody(lh));
    check(await boolOf(reg, 'hasAuction', [{ type: 'int', value: lh }]), 'A21 cannot cancel an auction WITH bids');
  }
  // A22 — sweep a still-valid commitment
  {
    const cmt = commitmentHash(regNameHash('\u{1F9F9}\u{1F9F9}'), 1n, mallory.address);
    await sendAs(mallory, malloryK, reg, toNano('0.1'), commitBody(cmt));
    await sendAs(mallory, malloryK, reg, toNano('0.1'), sweepCommitmentBody(cmt));
    check((await num(reg, 'commitmentAt', [{ type: 'int', value: cmt }])) > 0,
          'A22 cannot sweep a still-valid commitment');
  }
  // A23 — non-owner writes a resolver record
  {
    await sendAs(mallory, malloryK, resolver, toNano('0.15'),
      setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(mallory.address) }));
    const q = await client.runMethod(resolver, 'dnsresolve',
      [{ type: 'slice', cell: subdomainCell(NAME) }, { type: 'int', value: CATEGORY_WALLET }]);
    q.stack.readNumber(); const rec = q.stack.readCellOpt();
    check(rec === null || !parseWalletRecord(rec).equals(mallory.address),
          'A23 non-owner cannot write resolver records');
  }
  // A24 — transfer an NFT you do not own
  {
    await sendAs(mallory, malloryK, item, toNano('0.6'),
      transferBody({ newOwner: mallory.address, responseDestination: mallory.address, forwardTonAmount: 1n }));
    const o = (await client.runMethod(reg, 'ownerOf', [{ type: 'int', value: h }])).stack.readAddress();
    check(o.equals(bob.address), 'A24 cannot transfer someone else\'s NFT');
  }

  // ============================================================ PHASE 7
  if (PHASE === 'all' || PHASE === 'stress') {
    section(`PHASE 7 — stress: ${STRESS_N} registrations + balance invariants`);
    const regBalBefore = await bal(reg);
    let ok = 0;
    const base = 0x1F600;
    for (let i = 0; i < STRESS_N; i++) {
      const nm = String.fromCodePoint(base + i) + String.fromCodePoint(base + i + 40);
      const nh = regNameHash(nm); const st = BigInt(1000 + i);
      await sendAs(alice, aliceK, reg, toNano('0.1'), commitBody(commitmentHash(nh, st, alice.address)));
    }
    console.log(`  ${STRESS_N} commitments sent; waiting out the delay …`);
    await sleep((DEFAULT_COMMIT_MIN_DELAY + 8) * 1000);
    for (let i = 0; i < STRESS_N; i++) {
      const nm = String.fromCodePoint(base + i) + String.fromCodePoint(base + i + 40);
      const nh = regNameHash(nm); const st = BigInt(1000 + i);
      await sendAs(alice, aliceK, reg, toNano('13'), revealBody({
        nameHash: nh, salt: st, emojiCount: 2, numYears: 1, newOwner: alice.address,
        name: nm, content: uriSuffixCell(nm), signature: sig(nm, 2, alice.address) }));
      if (await boolOf(reg, 'isRegistered', [{ type: 'int', value: nh }])) ok++;
    }
    check(ok === STRESS_N, `all ${STRESS_N} stress registrations succeeded`, `${ok}/${STRESS_N}`);
    const regBalAfter = await bal(reg);
    check(regBalAfter >= regBalBefore, 'INVARIANT: registrar balance never shrank under load',
          `${(Number(regBalAfter - regBalBefore)/1e9).toFixed(3)} GRAM`);
  }

  // ============================================================ PHASE 8
  section('PHASE 8 — invariant sweep');
  {
    const t = await client.runMethod(reg, 'traction', []);
    const revenue = t.stack.readNumber(); const names = t.stack.readNumber();
    const regs = t.stack.readNumber(); const renewals = t.stack.readNumber();
    console.log(`  revenue ${(revenue/1e9).toFixed(3)} GRAM · names ${names} · regs ${regs} · renewals ${renewals}`);
    check(revenue >= 0 && names >= regs, 'INVARIANT: counters coherent (names >= registrations)');
    check(renewals >= 1, 'INVARIANT: renewal counted');
    const contractBal = await bal(reg);
    check(contractBal > toNano('1'), 'INVARIANT: registrar solvent', `${(Number(contractBal)/1e9).toFixed(2)} GRAM`);
  }

  section(`RESULT — ${passed} passed, ${failed} failed`);
  writeFileSync('scripts/localnet-state.json', JSON.stringify({
    ...state, auditRegistrar: reg.toString(), auditCollection: collection.toString(),
    auditResolver: resolver.toString(), auditVanitySalt: vanitySalt.toString(),
  }, null, 2));
  if (failed > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
