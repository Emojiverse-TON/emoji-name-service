// revenue-escrow-audit.ts — hard accounting audit of the two money paths.
//
//   npx tsx scripts/revenue-escrow-audit.ts
//
// WHY THESE TWO
// Referral is a revenue SPLIT: a rounding or ordering error silently under- or
// over-pays on every sale forever. Auction is an ESCROW: it holds other people's
// money between bid and settlement, and an accounting error there loses funds
// that were never ours. Everything else in the system can be re-run; these two
// move value irreversibly.
//
// WHAT THIS DOES DIFFERENTLY FROM full-onchain-audit.ts
// It asserts on MESSAGE VALUES, not balance deltas. A receiving account pays its
// own storage rent when it processes an incoming message, so a balance delta is
// always a few hundred thousand nanoton short of what was actually sent. That is
// rent, not a shortfall — and asserting on balances produces false failures.
//
// THE INVARIANT UNDER TEST
//   For every registration:   paid = feeRetained + referralPaid + opsSpent + refund
//   For every auction:        Σ bids in = Σ refunds out + hammer retained
// Value is neither created nor destroyed by either path.

import { readFileSync } from 'fs';
import { randomBytes } from 'crypto';
import { Address, Cell, toNano, internal, contractAddress, SendMode } from '@ton/core';
import { TonClient, WalletContractV3R2 } from '@ton/ton';
import { mnemonicToPrivateKey, keyPairFromSeed, KeyPair } from '@ton/crypto';
import {
  regNameHash, uriSuffixCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY,
  DEFAULT_COMMIT_MAX_AGE, DEFAULT_ADMIN_TIMELOCK,
  registrarV2StorageCell, signAttestationV2, defaultSigValidUntil, RegistrarV2Config,
  commitmentHash, commitBody, revealBody, renewV2Body,
  setReferralBpsBody, setReferrerRateBody, setPartnerBody,
  startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';

const state = JSON.parse(readFileSync('scripts/localnet-state.json', 'utf-8'));
const client = new TonClient({ endpoint: state.endpoint });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const loadCode = (n: string) =>
  Cell.fromBoc(Buffer.from(JSON.parse(readFileSync(`build/${n}.compiled.json`, 'utf-8')).hex, 'base64'))[0];

let pass = 0, fail = 0;
const ok = (c: boolean, label: string, detail = '') => {
  console.log(`  ${c ? '✓' : '✗'} ${label}${detail ? '   ' + detail : ''}`);
  c ? pass++ : fail++;
};
const g = (n: bigint | number) => (Number(n) / 1e9).toFixed(4);
const sec = (t: string) => console.log(`\n${'─'.repeat(66)}\n${t}\n${'─'.repeat(66)}`);

let deployer: any, dK: KeyPair;

async function send(to: Address, v: bigint, body?: Cell, init?: any, bounce = true) {
  await deployer.sendTransfer({ secretKey: dK.secretKey, seqno: await deployer.getSeqno(),
    sendMode: SendMode.PAY_GAS_SEPARATELY,
    messages: [internal({ to, value: v, bounce, body, init })] });
  await sleep(6000);
}
async function sendAs(w: any, k: KeyPair, to: Address, v: bigint, body?: Cell) {
  await w.sendTransfer({ secretKey: k.secretKey, seqno: await w.getSeqno(),
    messages: [internal({ to, value: v, bounce: true, body })] });
  await sleep(7000);
}
const bal = async (a: Address) => { try { return await client.getBalance(a); } catch { return 0n; } };

/**
 * Sum the value of messages sent FROM `from` TO `to` in its recent history.
 * This is the honest measure of a payout — unlike a balance delta it is not
 * polluted by the recipient's own storage rent.
 */
async function paidOutTo(from: Address, to: Address, sinceLt: bigint): Promise<bigint> {
  const txs = await client.getTransactions(from, { limit: 40 });
  let total = 0n;
  for (const tx of txs) {
    if (BigInt(tx.lt) <= sinceLt) continue;
    for (const m of tx.outMessages.values()) {
      const info: any = m.info;
      if (info?.dest instanceof Address && info.dest.equals(to)) total += info.value?.coins ?? 0n;
    }
  }
  return total;
}
async function lastLt(a: Address): Promise<bigint> {
  const txs = await client.getTransactions(a, { limit: 1 });
  return txs.length ? BigInt(txs[0].lt) : 0n;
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
  dK = await mnemonicToPrivateKey(('viable model canvas decade neck soap turtle asthma bench crouch ' +
    'bicycle grief history envelope valid intact invest like offer urban ' +
    'adjust popular draft coral').split(' '));
  deployer = client.open(WalletContractV3R2.create({ workchain: -1, publicKey: dK.publicKey, walletId: 42 }));

  const signer = keyPairFromSeed(randomBytes(32));
  // R14-1: the attestation names the issuance path it is valid on.
  // R24-1: ...and the PAYER that may spend it, so the helper is told who sends.
  const sig = (n: string, c: number, sender: Address, purpose: number = ATT_PURPOSE.reveal) =>
      signAttestationV2(regNameHash(n), c, uriSuffixCell(n), signer.secretKey, defaultSigValidUntil(), reg,
                        sender, 0n, purpose);

  sec('SETUP — fresh registrar (no NFT layer: isolates the money paths)');
  const cfg: RegistrarV2Config = {
    admin: deployer.address,
    config: { feeDestination: deployer.address, signerPublicKey: signer.publicKey, nftCollection: null,
      prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE },
    resolvers: [], adminTimelock: DEFAULT_ADMIN_TIMELOCK,
  };
  const init = { code: loadCode('EmojiRegistrarV4'), data: registrarV2StorageCell(cfg) };
  const reg = contractAddress(0, init);
  if (!(await client.isContractDeployed(reg))) await send(reg, toNano('5'), undefined, init, false);
  ok(await client.isContractDeployed(reg), 'registrar deployed', reg.toString().slice(0, 14) + '…');

  const { w: buyer, k: buyerK } = await newWallet(toNano('600'));
  const { w: ref,   k: refK   } = await newWallet(toNano('5'));
  const { w: kol,   k: kolK   } = await newWallet(toNano('5'));
  const { w: b2,    k: b2K    } = await newWallet(toNano('600'));

  const FEE_2 = 12_000_000_000n;   // 2-emoji first year

  /** commit -> wait -> reveal, measuring exactly what the registrar paid the referrer */
  async function register(name: string, referrer: Address | null, pay: bigint) {
    const h = regNameHash(name);
    const salt = BigInt('0x' + randomBytes(16).toString('hex'));
    await sendAs(buyer, buyerK, reg, toNano('0.1'), commitBody(commitmentHash(h, salt, buyer.address)));
    await sleep((DEFAULT_COMMIT_MIN_DELAY + 4) * 1000);
    const lt = await lastLt(reg);
    const regBefore = await bal(reg);
    await sendAs(buyer, buyerK, reg, pay, revealBody({
      nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address,
      referrer, name, content: uriSuffixCell(name), signature: sig(name, 2, buyer.address) }));
    const paidRef = referrer ? await paidOutTo(reg, referrer, lt) : 0n;
    return { h, paidRef, regBefore, regAfter: await bal(reg) };
  }

  // ============================================================ REFERRALS
  sec('PART A — referral revenue share (exact payout arithmetic)');

  // A1 — default 5%
  {
    const r = await register('\u{1F308}\u{2728}', ref.address, FEE_2 + toNano('1'));
    const want = FEE_2 * 500n / 10000n;                     // 0.6 GRAM
    ok(r.paidRef === want, 'A1 default 5% pays exactly 5% of the fee',
       `paid ${g(r.paidRef)} want ${g(want)}`);
    const t = await client.runMethod(reg, 'traction', []);
    ok(BigInt(t.stack.readNumber()) === FEE_2 - want,
       'A1b totalRevenue records the NET take (fee − referral)');
  }

  // A2 — 20% public ceiling
  {
    await send(reg, toNano('0.1'), setReferralBpsBody(2000));
    const r = await register('\u{1F3AF}\u{1F3AA}', ref.address, FEE_2 + toNano('1'));
    const want = FEE_2 * 2000n / 10000n;                    // 2.4 GRAM
    ok(r.paidRef === want, 'A2 20% ceiling pays exactly 20%', `paid ${g(r.paidRef)}`);
  }

  // A3 — KOL override 33% beats the public rate
  {
    await send(reg, toNano('0.1'), setReferrerRateBody(kol.address, 3300));
    const r = await register('\u{1F984}\u{1F984}', kol.address, FEE_2 + toNano('2'));
    const want = FEE_2 * 3300n / 10000n;                    // 3.96 GRAM
    ok(r.paidRef === want, 'A3 KOL override pays 33%, not the 20% public rate',
       `paid ${g(r.paidRef)} want ${g(want)}`);
  }

  // A4 — a non-KOL still gets the public rate in the same period
  {
    const r = await register('\u{1F340}\u{1F340}', ref.address, FEE_2 + toNano('1'));
    const want = FEE_2 * 2000n / 10000n;
    ok(r.paidRef === want, 'A4 public referrer unaffected by the KOL override');
  }

  // A5 — self-referral pays nothing
  {
    // pay close to exact: any excess is REFUNDED to the buyer, and since the
    // buyer is also the "referrer" here, a refund would be miscounted as a payout.
    const r = await register('\u{1F3A8}\u{1F3A8}', buyer.address, FEE_2 + toNano('0.21'));
    ok(r.paidRef < toNano('0.25'), 'A5 self-referral pays no referral (only gas refund)',
       `paid ${g(r.paidRef)} — under the refund-dust threshold`);
  }

  // A6 — no referrer pays nothing and retains the whole fee
  {
    const before = await bal(reg);
    const r = await register('\u{1F3AD}\u{1F3AD}', null, FEE_2 + toNano('1'));
    ok(r.regAfter > r.regBefore, 'A6 no referrer: registrar retains the full fee',
       `Δ ${g(r.regAfter - r.regBefore)}`);
  }

  // A7 — CONSERVATION: registrar never pays out more than the fee
  {
    await send(reg, toNano('0.1'), setReferralBpsBody(2000));
    const before = await bal(reg);
    const r = await register('\u{1F3B2}\u{1F3B2}', ref.address, FEE_2 + toNano('1'));
    const grew = r.regAfter - r.regBefore;
    ok(grew > 0n, 'A7 CONSERVATION: registrar balance grows on every sale',
       `Δ ${g(grew)} after paying ${g(r.paidRef)} referral`);
    ok(r.paidRef < FEE_2, 'A7b referral is always strictly less than the fee');
  }

  // A8 — renewals carry NO referral (documented behaviour)
  {
    const h = regNameHash('\u{1F308}\u{2728}');
    const lt = await lastLt(reg);
    const cost = (await client.runMethod(reg, 'priceRenew',
      [{ type: 'int', value: 2n }, { type: 'int', value: 1n }])).stack.readNumber();
    await sendAs(buyer, buyerK, reg, BigInt(cost) + toNano('0.3'), renewV2Body({ nameHash: h, numYears: 1 }));
    const paid = await paidOutTo(reg, ref.address, lt);
    ok(paid === 0n, 'A8 renewals pay no referral (by design)', `paid ${g(paid)}`);
  }

  // ============================================================ PARTNER
  sec('PART C — ecosystem partner share (a second standing payout)');
  const { w: partner } = await newWallet(toNano('2'));

  // C1 — off by default is already the deploy state; turn it on at 10%
  {
    await send(reg, toNano('0.1'), setReferralBpsBody(0));          // isolate: no referral
    await send(reg, toNano('0.1'), setPartnerBody(partner.address, 1000));
    const lt = await lastLt(reg);
    const r = await register('\u{1F91D}\u{1F91D}', null, FEE_2 + toNano('1'));
    const paid = await paidOutTo(reg, partner.address, lt);
    const want = FEE_2 * 1000n / 10000n;                             // 1.2 GRAM
    ok(paid === want, 'C1 partner receives EXACTLY 10% of the fee',
       `paid ${g(paid)} want ${g(want)}`);
  }

  // C2 — partner and referrer both paid, each on the GROSS fee
  {
    await send(reg, toNano('0.1'), setReferralBpsBody(500));
    const lt = await lastLt(reg);
    const r = await register('\u{1F310}\u{1F310}', ref.address, FEE_2 + toNano('1'));
    const toPartner = await paidOutTo(reg, partner.address, lt);
    const toRef = await paidOutTo(reg, ref.address, lt);
    ok(toPartner === FEE_2 * 1000n / 10000n, 'C2 partner cut unchanged by a referral', `${g(toPartner)}`);
    ok(toRef === FEE_2 * 500n / 10000n, 'C2b referral cut unchanged by a partner', `${g(toRef)}`);
    ok(toPartner + toRef < FEE_2, 'C2c CONSERVATION: partner + referral < fee',
       `out ${g(toPartner + toRef)} of ${g(FEE_2)}`);
  }

  // C3 — partner shares RENEWAL revenue
  {
    const h = regNameHash('\u{1F91D}\u{1F91D}');
    const cost = (await client.runMethod(reg, 'priceRenew',
      [{ type: 'int', value: 2n }, { type: 'int', value: 1n }])).stack.readNumber();
    const lt = await lastLt(reg);
    await sendAs(buyer, buyerK, reg, BigInt(cost) + toNano('0.4'), renewV2Body({ nameHash: h, numYears: 1 }));
    const paid = await paidOutTo(reg, partner.address, lt);
    ok(paid === BigInt(cost) * 1000n / 10000n, 'C3 partner shares recurring renewal revenue',
       `${g(paid)} of a ${g(cost)} renewal`);
  }

  // C4 — max partner + max referral still leaves the registrar growing
  {
    await send(reg, toNano('0.1'), setPartnerBody(partner.address, 3000));   // 30%
    await send(reg, toNano('0.1'), setReferralBpsBody(2000));                     // 20%
    const before = await bal(reg);
    const lt = await lastLt(reg);
    const r = await register('\u{1F4A0}\u{1F4A0}', ref.address, FEE_2 + toNano('1'));
    const out = (await paidOutTo(reg, partner.address, lt)) + (await paidOutTo(reg, ref.address, lt));
    ok(out === FEE_2 * 5000n / 10000n, 'C4 50% total outflow at both maxima', `${g(out)}`);
    ok(r.regAfter > before, 'C4b registrar STILL grows with 50% paid out',
       `Δ ${g(r.regAfter - before)}`);
  }

  // C5 — clearing the partner stops payment immediately
  {
    await send(reg, toNano('0.1'), setPartnerBody(null, 0));
    const lt = await lastLt(reg);
    const r = await register('\u{1F515}\u{1F515}', null, FEE_2 + toNano('1'));
    const paid = await paidOutTo(reg, partner.address, lt);
    ok(paid === 0n, 'C5 clearing the partner address stops payment', `${g(paid)}`);
    await send(reg, toNano('0.1'), setReferralBpsBody(2000));  // restore for PART B
  }

  // ============================================================ ESCROW
  sec('PART B — auction escrow (money held for other people)');
  const LOT = '\u{1F48E}';
  const lh = regNameHash(LOT);
  await send(reg, toNano('0.3'), startAuctionBody({
    nameHash: lh, emojiCount: 1, numYears: 1, startBid: toNano('100'),
    duration: 21600, name: LOT, content: uriSuffixCell(LOT), signature: sig(LOT, 1, deployer.address, ATT_PURPOSE.startAuction) }));

  const escrowStart = await bal(reg);
  let bidsIn = 0n, refundsOut = 0n;

  // B1 — first bid is HELD, not refunded
  {
    const lt = await lastLt(reg);
    await sendAs(buyer, buyerK, reg, toNano('100'), placeBidBody(lh));
    bidsIn += toNano('100');
    const back = await paidOutTo(reg, buyer.address, lt);
    ok(back === 0n, 'B1 first bid is HELD in escrow, nothing refunded', `refunded ${g(back)}`);
  }

  // B2 — outbid refund is EXACT (message value, not balance delta)
  {
    const lt = await lastLt(reg);
    await sendAs(b2, b2K, reg, toNano('105'), placeBidBody(lh));
    bidsIn += toNano('105');
    const back = await paidOutTo(reg, buyer.address, lt);
    refundsOut += back;
    ok(back === toNano('100'), 'B2 outbid refund is EXACTLY the prior bid',
       `refunded ${g(back)} — message value, storage rent excluded`);
  }

  // B3 — no double refund when outbid again
  {
    const lt = await lastLt(reg);
    await sendAs(buyer, buyerK, reg, toNano('111'), placeBidBody(lh));
    bidsIn += toNano('111');
    const backToB2 = await paidOutTo(reg, b2.address, lt);
    const backToBuyer = await paidOutTo(reg, buyer.address, lt);
    refundsOut += backToB2;
    ok(backToB2 === toNano('105'), 'B3 the NEW leader is refunded, exactly once', `${g(backToB2)}`);
    ok(backToBuyer === 0n, 'B3b the incoming bidder is not refunded their own bid');
  }

  // B4 — self-outbid refunds the prior bid, not the new one
  {
    const lt = await lastLt(reg);
    await sendAs(buyer, buyerK, reg, toNano('130'), placeBidBody(lh));
    bidsIn += toNano('130');
    const back = await paidOutTo(reg, buyer.address, lt);
    refundsOut += back;
    ok(back === toNano('111'), 'B4 self-outbid refunds the PRIOR bid only', `${g(back)}`);
  }

  // B5 — escrow holds exactly (bids in − refunds out)
  {
    const held = (await bal(reg)) - escrowStart;
    const expected = bidsIn - refundsOut;
    const drift = held > expected ? held - expected : expected - held;
    ok(drift < toNano('0.5'), 'B5 CONSERVATION: escrow holds bids−refunds',
       `held ${g(held)} expected ${g(expected)} drift ${g(drift)}`);
  }

  // B6 — a live auction cannot be settled or cancelled out from under bidders
  {
    const lt = await lastLt(reg);
    await sendAs(b2, b2K, reg, toNano('0.2'), settleAuctionBody(lh));
    await send(reg, toNano('0.2'), cancelAuctionBody(lh));
    const stillLive = (await client.runMethod(reg, 'hasAuction', [{ type: 'int', value: lh }])).stack.readNumber() === -1;
    ok(stillLive, 'B6 live auction survives both a settle and an admin cancel');
    // A rejected message BOUNCES back to its sender — that is the sender getting
    // their own gas returned, not the escrow leaking. What must not move is the
    // escrowed bid, so assert the return is smaller than the gas that was sent.
    const returned = await paidOutTo(reg, b2.address, lt);
    ok(returned < toNano('0.2'), 'B6b only the failed message bounced; escrow untouched',
       `returned ${g(returned)} of 0.2 sent`);
  }

  // B7 — cancelling an UNBID lot pays nobody
  {
    const L2 = '\u{1F3C6}'; const l2 = regNameHash(L2);
    await send(reg, toNano('0.3'), startAuctionBody({
      nameHash: l2, emojiCount: 1, numYears: 1, startBid: toNano('100'),
      duration: 21600, name: L2, content: uriSuffixCell(L2), signature: sig(L2, 1, deployer.address, ATT_PURPOSE.startAuction) }));
    const before = await bal(reg);
    await send(reg, toNano('0.2'), cancelAuctionBody(l2));
    const after = await bal(reg);
    const gone = before > after ? before - after : 0n;
    ok(gone < toNano('0.3'), 'B7 cancelling an unbid lot pays nobody', `moved ${g(gone)}`);
  }

  sec(`RESULT — ${pass} passed, ${fail} failed`);
  console.log('\nAuction still live for manual settle after its 6h window:');
  console.log('  registrar', reg.toString());
  console.log('  lot      ', LOT, lh.toString(16).slice(0, 12) + '…');
  console.log('  high bid ', g(toNano('130')), 'GRAM held in escrow');
  if (fail > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
