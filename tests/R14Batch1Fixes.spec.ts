// R14Batch1Fixes.spec.ts — REGRESSION PINS FOR THE R14 "BATCH 1" FIXES.
//
//   R14B1-1   Commit refunds instead of confiscating (min-value + duplicate)
//   R14B1-2   SweepCommitment's "not yet expired" arm refunds
//   R14B1-3   ApplySigner's "nothing staged" arm refunds
//   R14B1-4   Reveal's four leading parameter guards refund
//   R14B1-5   the name/URI floor REPORTS instead of throwing, so Reveal refunds
//             the full price; assertCanonicalName survives as a re-throwing shim
//   R14B1-6   U+20E3 must FOLLOW a keycap base, not only be followed by one
//   R14B1-7   nothing above U+10FFFF decodes, in either decoder
//   R14B1-8   checkName stops blessing the empty name, 0 units, count > 7 and a
//             URI suffix that cannot be built
//   R14B1-9   AcceptAdminTransfer resets adminTimelock rather than inheriting it
//   R14B1-10  UpdateSigner reads the effective timelock without persisting it
//   R14B1-11  LockNormalizationPolicy cannot freeze the 0 sentinel
//   R14B1-12  CancelResolver gets the "nothing pending" guard its siblings have
//   R14B1-13  a truncated TEP-62 transfer is refused (708) instead of moving the
//             name and emitting an unparseable notification
//   R14B1-14  the withdrawal reserve scales with totalNames
//   R14B1-15  the register compute budget has a real margin again
//   R14B1-16  an attestation is valid for at most MAX_SIG_WINDOW seconds
//
// House rule, same as R14Batch2Fixes: every assertion is a MEASUREMENT — an exit
// code, a balance delta, an owner address — never a reading of the source, and
// every block states the number it produced BEFORE the fix.
//
// The value-safety blocks all send from a BOUNCE-STRIPPED sender, because that is
// the whole point: a TVM `throw` returns value only when the SENDER set the
// bounce flag, and real wallets strip it (OpenMask, verified live). Asserting the
// exit code changed would prove nothing; these assert the money came back.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import { readFileSync } from 'fs';
import {
  deployStack, GRAM, YEAR, GRACE, exitOrRefusal, exitOf as computeExit,
  rejectionReason, totalReceived, registerOps, Stack, attest, ATT_PURPOSE,
  sigUntil, MAX_SIG_WINDOW, ITEM_CODE,
} from './_fixture';
import {
  regNameHash, nameCell, uriSuffixCell, commitBody, commitmentHash, revealBody,
  signAttestationV2, startAuctionBody, placeBidBody, cancelAuctionBody,
  adminMintBody, adminImportBody,
  sweepCommitmentBody, setNftCollectionBody, updateSignerBody, applySignerBody,
  signSignerRotation, setAdminTimelockBody, initiateAdminTransferBody,
  acceptAdminTransferBody, setNormalizationPolicyBody, lockNormalizationPolicyBody,
  withdrawFeesBody, DEFAULT_ADMIN_TIMELOCK, encodeUriSuffix,
  URI_BYTES_PER_CELL, URI_MAX_CELLS,
} from '../wrappers/EmojiRegistrarV4';
/**
 * emoji_registrar_v4.tolk MAX_NAME_BYTES, mirrored for the arithmetic in H4.
 *
 * R24-3: 111 -> 110. The old derivation was
 * `127 - len("ton\0emojiverse\0") - len("\0")` and forgot TEP-81's LEADING self
 * byte, which every root-walking client prepends — so the real query is
 * `1 + 4 + 11 + N + 1 <= 127`, i.e. `N <= 110`. At 111 the query is 128 bytes =
 * 1024 bits and tonweb throws `BitString overflow` before anything is sent, so a
 * 111-byte name was registrable, mintable and permanently unresolvable.
 *
 * The wrapper now exports the same number; this mirror is kept because H4's
 * point is that the ARITHMETIC still closes, and importing the constant it is
 * checking would make the check circular.
 */
const MAX_NAME_BYTES_MIRROR = 110;
import {
  itemAddress, transferBody, setResolverBody, cancelResolverBody,
  setRoyaltyBody, cancelRoyaltyBody, lockHandoverBody, Op as NftOp, announceMinterBody } from '../wrappers/EmojiNft';
import { CHECK_NAME_ERRORS } from '../integration/emojiZone';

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

/** checkName against the shipped bytecode. Returns the exit code (0 = registrable). */
async function checkName(name: string | Cell, emojiCount: number): Promise<number> {
  const c = typeof name === 'string' ? nameCell(name) : name;
  try {
    const r = await s.bc.runGetMethod(s.registrar, 'checkName',
      [{ type: 'cell', cell: c } as any, { type: 'int', value: BigInt(emojiCount) } as any]);
    return r.exitCode;
  } catch (e: any) {
    const m = /exit_code: (-?\d+)/.exec(e.message ?? '');
    return e.exitCode ?? (m ? +m[1] : -999);
  }
}

/** emojiUnitsOf against the shipped bytecode: the unit count, or the exit code negated. */
async function unitsOf(raw: Cell): Promise<{ units?: number; exit: number }> {
  try {
    const r = await s.bc.runGetMethod(s.registrar, 'emojiUnitsOf', [{ type: 'cell', cell: raw } as any]);
    if (r.exitCode !== 0) return { exit: r.exitCode };
    return { units: r.stackReader.readNumber(), exit: 0 };
  } catch (e: any) {
    const m = /exit_code: (-?\d+)/.exec(e.message ?? '');
    return { exit: e.exitCode ?? (m ? +m[1] : -999) };
  }
}

/** A bounce-STRIPPED send — the shape every real wallet uses. */
function nb(from: Address, to: Address, value: bigint, body: Cell) {
  return s.bc.sendMessage(internal({ from, to, value, body, bounce: false }));
}

/** Buy a name the normal way. Returns the nameHash. */
async function register(name: string, count: number, buyer: SandboxContract<TreasuryContract>,
                        years = 1, salt = 0x5a17n): Promise<bigint> {
  const h = regNameHash(name), content = uriSuffixCell(name);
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

/** A raw codepoint sequence as a name cell — never a literal, tags are invisible. */
const cps = (...c: number[]) => nameCell(String.fromCodePoint(...c));
/** Arbitrary bytes as a name cell, for probes no JS string can hold. */
const bytes = (...b: number[]) => beginCell().storeBuffer(Buffer.from(b)).endCell();

beforeEach(async () => {
  s = await deployStack({ fund: '400' });
  alice = await s.bc.treasury('alice');
  bob = await s.bc.treasury('bob');
  mallory = await s.bc.treasury('mallory');
  await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
  // R24-4: staging is only half the wiring — the collection must acknowledge.
  await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
});

// ===========================================================================
// R14B1-1 — Commit
// ===========================================================================
describe('R14B1-1 · the first message a user sends stopped confiscating', () => {
  const COMMIT_MIN_VALUE = 50_000_000n;

  it('A1 a DOUBLE-TAPPED commit is refunded, not kept (was: 0 of 0.15 GRAM back)', async () => {
    // BEFORE: exit 417 and the registrar kept 0.018772 of a 0.15 GRAM second
    // commit, burning the rest in fees. No attacker required — a slow block and
    // an impatient second click, while the FIRST commitment is still perfectly
    // good and the user's registration is on track.
    const cmt = commitmentHash(regNameHash('\u{1F680}\u{1F319}'), 11n, alice.address);
    const first = await nb(alice.address, s.registrar, GRAM('0.15'), commitBody(cmt));
    expect(computeExit(first, s.registrar), 'first commit lands').toBe(0);

    const dup = await nb(alice.address, s.registrar, GRAM('0.15'), commitBody(cmt));
    expect(exitOrRefusal(dup, s.registrar), 'duplicate is refused with 417').toBe(417);
    const back = totalReceived(dup, alice.address);
    expect(back, `refunded ${g(back)} of 0.15`).toBeGreaterThan(GRAM('0.14'));
  });

  it('A2 an UNDER-FUNDED commit is refunded (was: kept)', async () => {
    // The mirror case: a front end still quoting the pre-R14-2 0.02 floor sends
    // 0.02 against the current 0.05 and the user paid 0.02 for nothing.
    const cmt = commitmentHash(regNameHash('\u{1F41B}\u{1F41B}'), 12n, alice.address);
    const r = await nb(alice.address, s.registrar, COMMIT_MIN_VALUE - 1n, commitBody(cmt));
    expect(exitOrRefusal(r, s.registrar)).toBe(406);
    expect(totalReceived(r, alice.address)).toBeGreaterThan(GRAM('0.045'));
    // and nothing was written
    expect(await num(s.registrar, 'commitmentAt', [cmt])).toBe(0n);
  });

  it('A3 a duplicate commit does NOT reset the original timestamp', async () => {
    // the property the 417 guard exists for, unchanged by the conversion
    const cmt = commitmentHash(regNameHash('\u{1F98A}\u{1F98A}'), 13n, alice.address);
    await alice.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(cmt) });
    const t0 = await num(s.registrar, 'commitmentAt', [cmt]);
    s.bc.now! += 300;
    await nb(alice.address, s.registrar, GRAM('0.1'), commitBody(cmt));
    expect(await num(s.registrar, 'commitmentAt', [cmt]), 'timestamp unmoved').toBe(t0);
  });
});

// ===========================================================================
// R14B1-2 — SweepCommitment, the too-early arm
// ===========================================================================
describe('R14B1-2 · a mistimed sweep gets its stake back', () => {
  it('B1 sweeping a still-valid commitment refunds (was: kept the whole 0.02)', async () => {
    // R14-2 gave the sweep a bounty and converted the NOT-FOUND arm to a refund.
    // This is the same race one block earlier — the commitment is real but has
    // not aged out yet — and it still threw 426, keeping 0.02 GRAM. A bot that
    // mis-times one sweep in two therefore earned nothing at a 0.02 bounty.
    const cmt = commitmentHash(regNameHash('\u{1F419}\u{1F30D}'), 21n, alice.address);
    await alice.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(cmt) });
    s.bc.now! += 60;                                   // nowhere near commitMaxAge

    const r = await nb(bob.address, s.registrar, GRAM('0.02'), sweepCommitmentBody(cmt));
    expect(exitOrRefusal(r, s.registrar)).toBe(426);
    expect(totalReceived(r, bob.address)).toBeGreaterThan(GRAM('0.015'));
    // and the commitment survives, which is the guard's actual job
    expect(await num(s.registrar, 'commitmentAt', [cmt])).not.toBe(0n);
  });

  it('B2 once it HAS expired the sweep still works and still pays the bounty', async () => {
    const cmt = commitmentHash(regNameHash('\u{1F995}\u{1F995}'), 22n, alice.address);
    await alice.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(cmt) });
    s.bc.now! += 86400 + 10;
    const r = await bob.send({ to: s.registrar, value: GRAM('0.02'), body: sweepCommitmentBody(cmt) });
    expect(computeExit(r, s.registrar)).toBe(0);
    expect(await num(s.registrar, 'commitmentAt', [cmt])).toBe(0n);
    expect(totalReceived(r, bob.address)).toBeGreaterThan(GRAM('0.03'));   // stake + bounty
  });
});

// ===========================================================================
// R14B1-3 — ApplySigner
// ===========================================================================
describe('R14B1-3 · the permissionless op stopped keeping the loser’s gas', () => {
  async function stageRotation() {
    const next = keyPairFromSeed(Buffer.alloc(32, 9));
    await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
      body: updateSignerBody(next.publicKey, signSignerRotation(next.secretKey, next.publicKey, s.registrar)) });
    return next;
  }

  it('C1 the LOSER of a keeper race is refunded (was: 0.998943 of 1.0 GRAM kept)', async () => {
    // ApplySigner is permissionless BY DESIGN — its own header says a lost admin
    // key must not be able to strand a good signer — so racing keeper bots are
    // the expected operating mode and exactly one wins. Every loser hit 459 and
    // forfeited its whole message value, and a keeper funds generously precisely
    // so it cannot run out of gas mid-rotation.
    await stageRotation();
    s.bc.now! += DEFAULT_ADMIN_TIMELOCK + 1;
    const winner = await bob.send({ to: s.registrar, value: GRAM('0.2'), body: applySignerBody() });
    expect(computeExit(winner, s.registrar), 'winner applies').toBe(0);

    const loser = await nb(mallory.address, s.registrar, GRAM('1'), applySignerBody());
    expect(exitOrRefusal(loser, s.registrar)).toBe(459);
    const back = totalReceived(loser, mallory.address);
    expect(back, `refunded ${g(back)} of 1.0`).toBeGreaterThan(GRAM('0.99'));
  });

  it('C2 the adjacent 420 guard is DELIBERATELY still a throw', async () => {
    // Documented at the site and out of scope for this batch: firing 420 means
    // the caller mis-read the maturity time rather than lost a race, and the
    // incident runbook's monitoring keys on the compute exit. Pinned so a future
    // conversion is a deliberate act with its own measurement, not a drift.
    await stageRotation();
    const early = await mallory.send({ to: s.registrar, value: GRAM('0.2'), body: applySignerBody() });
    expect(computeExit(early, s.registrar)).toBe(420);
    expect(rejectionReason(early, mallory.address), 'no refund body').toBe(null);
  });
});

// ===========================================================================
// R14B1-4 — Reveal's leading parameter guards
// ===========================================================================
describe('R14B1-4 · the four cheap checks at the top of Reveal', () => {
  /** A bounce-stripped reveal that never gets as far as the funding check. */
  async function badReveal(opts: { name: string; count: number; years?: number; value: bigint }) {
    const h = regNameHash(opts.name), content = uriSuffixCell(opts.name), salt = 31n;
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
      body: commitBody(commitmentHash(h, salt, alice.address)) });
    s.bc.now! += 120;
    return nb(alice.address, s.registrar, opts.value,
      revealBody({ nameHash: h, salt, emojiCount: opts.count, numYears: opts.years ?? 1,
        newOwner: alice.address, name: opts.name, content,
        signature: attest(h, opts.count, content, s.signer.secretKey, undefined, s.registrar,
                          alice.address) }));   // R24-1: bound to the payer
  }

  it('D1 ERR_SINGLE_LOCKED (427) refunds — the measured case', async () => {
    // BEFORE: exit 427 on a non-bounceable 82,200,000 nanoton payment, and the
    // registrar kept 82,054,799 of it. A single is auction-only at a 150 GRAM
    // floor, so a front end that mistakenly offers one for sale sends the tier
    // price it computed; at a 100 GRAM quote this kept over 99 GRAM. And 427 is
    // a POLICY refusal — real name, valid signature, we simply do not sell
    // singles that way.
    const r = await badReveal({ name: '\u{1F680}', count: 1, value: 82_200_000n });
    expect(exitOrRefusal(r, s.registrar)).toBe(427);
    const back = totalReceived(r, alice.address);
    expect(back, `refunded ${g(back)} of 0.082200000`).toBeGreaterThan(78_000_000n);
  });

  it('D2 ERR_BAD_YEARS (404) refunds, both directions', async () => {
    for (const years of [0, 6]) {
      const r = await badReveal({ name: '\u{1F525}\u{1F40D}', count: 2, years, value: GRAM('30') });
      expect(exitOrRefusal(r, s.registrar), `numYears=${years}`).toBe(404);
      expect(totalReceived(r, alice.address)).toBeGreaterThan(GRAM('29'));
    }
  });

  it('D3 ERR_TOO_MANY_EMOJI (435) refunds', async () => {
    const r = await badReveal({ name: '\u{1F525}\u{1F40D}', count: 8, value: GRAM('30') });
    expect(exitOrRefusal(r, s.registrar)).toBe(435);
    expect(totalReceived(r, alice.address)).toBeGreaterThan(GRAM('29'));
  });

  it('D4 ERR_BAD_EMOJI_COUNT (412) refunds', async () => {
    // Converted alongside its three neighbours rather than left throwing: a
    // Reveal at count 0 confiscating while count 1 refunds is the kind of
    // inconsistency the next reader has to re-derive from scratch.
    const r = await badReveal({ name: '\u{1F525}\u{1F40D}', count: 0, value: GRAM('30') });
    expect(exitOrRefusal(r, s.registrar)).toBe(412);
    expect(totalReceived(r, alice.address)).toBeGreaterThan(GRAM('29'));
  });
});

// ===========================================================================
// R14B1-5 — the floor reports; only Reveal refunds
// ===========================================================================
describe('R14B1-5 · the expensive half of Reveal carried the full price', () => {
  /** A bounce-stripped reveal that reaches the name/URI walk with the fee aboard. */
  async function floorReveal(p: { name: string; rawName?: Cell; content?: Cell; count: number }) {
    const h = regNameHash(p.name), content = p.content ?? uriSuffixCell(p.name), salt = 41n;
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
      body: commitBody(commitmentHash(h, salt, alice.address)) });
    s.bc.now! += 120;
    return nb(alice.address, s.registrar, GRAM('30.1'),
      revealBody({ nameHash: h, salt, emojiCount: p.count, numYears: 1,
        newOwner: alice.address, rawName: p.rawName ?? nameCell(p.name), content,
        signature: attest(h, p.count, content, s.signer.secretKey, undefined, s.registrar,
                          alice.address) }));   // R24-1: bound to the payer
  }

  it('E1 a name the SIGNER signed and the floor rejects is refunded in full', async () => {
    // BEFORE: 30.10 GRAM in, 30.10 GRAM kept, 0 back. This is precisely the event
    // the on-chain floor exists to catch — the signer attested something the
    // chain refuses — and the bill went to the buyer, who could not have known.
    const r = await floorReveal({ name: '\u{1F525}\u{1F40D}', rawName: nameCell('paypal'), count: 2 });
    expect(exitOrRefusal(r, s.registrar)).toBe(439);      // rawName does not hash to nameHash
    const back = totalReceived(r, alice.address);
    expect(back, `refunded ${g(back)} of 30.1`).toBeGreaterThan(GRAM('30'));
  });

  it('E2 a bad URI suffix (472 since R20-6b) is refunded, not kept', async () => {
    // R20-6b: 460 -> 472. R20-6 tripled the suffix and the two validators that
    // walk it measured ~262,000 gas EACH on a 100-byte name — together over half
    // of basechain's 1,000,000 limit, which the top-of-namespace case then blew
    // (exit -14). The byte filter is implied by the binding, so the bound paths
    // run shape + binding only and `a/b` now fails as "not the encoding of this
    // name" rather than as "a byte the chain will not carry". BOTH ARE TRUE; the
    // property this test protects — R14B1-5, a refusal REFUNDS rather than
    // keeping the license fee — is the second assertion and is untouched.
    const r = await floorReveal({ name: '\u{1F308}\u{2728}', count: 2,
      content: beginCell().storeBuffer(Buffer.from('a/b')).endCell() });
    expect(exitOrRefusal(r, s.registrar)).toBe(472);
    expect(totalReceived(r, alice.address)).toBeGreaterThan(GRAM('30'));
  });

  it('E3 the ADMIN paths still THROW the identical codes', async () => {
    // The shims are not decoration. On an admin path the admin's own tooling
    // produced the bad name and there is no third party to refund, so a throw is
    // the right signal — and `AdminMint` / `AdminImport` / `StartAuction` must be
    // byte-for-byte unchanged by this fix.
    const NAME = '\u{1F308}\u{2728}';
    const h = regNameHash(NAME);
    const badContent = beginCell().storeBuffer(Buffer.from('a/b')).endCell();
    const mintR = await s.admin.send({ to: s.registrar, value: GRAM('1'),
      body: adminMintBody({ nameHash: h, emojiCount: 2, numYears: 1, owner: alice.address,
        name: NAME, content: badContent,
        signature: attest(h, 2, badContent, s.signer.secretKey, undefined, s.registrar, s.admin.address, 0n,
                          ATT_PURPOSE.adminMint) }) });
    expect(computeExit(mintR, s.registrar), 'AdminMint throws 472').toBe(472);   // R20-6b
    expect(rejectionReason(mintR, s.admin.address), 'and does not refund').toBe(null);

    const impR = await s.admin.send({ to: s.registrar, value: GRAM('1'),
      body: adminImportBody({ nameHash: h, emojiCount: 2, expiresAt: s.bc.now! + YEAR,
        owner: alice.address, name: NAME, content: badContent,
        signature: attest(h, 2, badContent, s.signer.secretKey, undefined, s.registrar, s.admin.address, 0n,
                          ATT_PURPOSE.adminImport) }) });
    expect(computeExit(impR, s.registrar), 'AdminImport throws 472').toBe(472);  // R20-6b

    const aucR = await s.admin.send({ to: s.registrar, value: GRAM('1'),
      body: startAuctionBody({ nameHash: h, emojiCount: 2, numYears: 1,
        startBid: GRAM('200'), duration: 86400, name: NAME, content: badContent,
        signature: attest(h, 2, badContent, s.signer.secretKey, undefined, s.registrar, s.admin.address, 0n,
                          ATT_PURPOSE.startAuction) }) });
    expect(computeExit(aucR, s.registrar), 'StartAuction throws 472').toBe(472); // R20-6b
  });

  it('E4 the checkName getter still throws every documented code', async () => {
    // Its published contract with integrators is "throws the SAME exit code the
    // reveal would". The reveal's channel changed; the getter's must not.
    expect(await checkName('paypal', 6)).toBe(462);
    expect(await checkName('\u{1F44D}\u{1F3FD}\u{1F44D}\u{1F3FD}', 2)).toBe(440);
    expect(await checkName('\u{1F62F}\u{1F62F}', 2)).toBe(450);
    expect(await checkName('\u{1F525}\u{1F40D}', 3)).toBe(456);
    expect(await checkName('\u{1F525}\u{1F40D}', 2)).toBe(0);
  });

  it('E5 a legitimate registration is completely unaffected', async () => {
    const h = await register('\u{1F680}\u{1F319}', 2, alice);
    expect(await num(s.registrar, 'isRegistered', [h])).toBe(-1n);
  });
});

// ===========================================================================
// R14B1-6 — the keycap rule, both directions
// ===========================================================================
describe('R14B1-6 · U+20E3 must FOLLOW a keycap base', () => {
  it('F1 the three measured impostors are refused (was: accepted at 1 unit)', async () => {
    // R9-2 asserted "an ASCII base must be followed by U+20E3" and never the
    // converse, so the combining keycap mark could decorate ANYTHING. It is a
    // continuer, so it opens no unit and changes no tier — it changes only the
    // bytes, and therefore only the nameHash. Each of these registered as a
    // 1-unit name that renders as a boxed version of a real one.
    expect(await checkName(cps(0x1F680, 0x20E3), 1), '1F680 20E3').toBe(463);
    expect(await checkName(cps(0x2764, 0xFE0F, 0x20E3), 1), '2764 FE0F 20E3').toBe(463);
    expect(await checkName(cps(0x0030, 0x20E3, 0x20E3), 1), '0030 20E3 20E3').toBe(463);
  });

  it('F2 all twelve real keycaps still pass — the no-false-positive claim', async () => {
    // The frozen table (wrappers/emoji-table.json, the artifact policyHash
    // commits to) contains U+20E3 in exactly 12 sequences and every one of them
    // is `[0-9#*] FE0F 20E3`. There is no bare U+20E3 unit and no non-ASCII base
    // carrying one, so the new direction can refuse nothing legitimate. Asserted
    // against the table itself so the claim cannot rot.
    const table = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
    const keycapSeqs: string[] = table.sequences.filter((q: string) =>
      q.toLowerCase().split('-').includes('20e3'));
    expect(keycapSeqs.length, 'exactly 12 keycap sequences').toBe(12);
    expect(table.codepoints.some((c: string) => c.toLowerCase() === 'u+20e3'),
           'no BARE U+20E3 unit in the table').toBe(false);
    for (const q of keycapSeqs) {
      const parts = q.toLowerCase().split('-');
      expect(parts.length, q).toBe(3);
      expect(parts[1], q).toBe('fe0f');
      expect(parseInt(parts[0], 16), q).toBeLessThan(0x80);
      const c = cps(...parts.map((x) => parseInt(x, 16)));
      expect(await checkName(c, 1), `keycap ${q}`).toBe(0);
    }
  });

  it('F3 a real keycap name still registers end to end', async () => {
    const NAME = '1️⃣' + '2️⃣';
    const h = await register(NAME, 2, alice, 1, 61n);
    expect(await num(s.registrar, 'isRegistered', [h])).toBe(-1n);
  });

  it('F4 the ORIGINAL direction is still enforced', async () => {
    // a base with no mark at all, and a base whose unit closes before the mark
    expect(await checkName('12', 2)).toBe(463);
    expect(await checkName(cps(0x0031, 0x1F680), 2)).toBe(463);
  });
});

// ===========================================================================
// R14B1-7 — nothing above U+10FFFF
// ===========================================================================
describe('R14B1-7 · R9-7 left the top of the range open', () => {
  // Six probes no encoder can produce: the F5/F6/F7 lead bytes RFC 3629 removed
  // when Unicode was capped at U+10FFFF, and F4 followed by 90..BF, which decodes
  // to U+110000..U+13FFFF.
  const PROBES: [string, Cell][] = [
    ['F5 lead',   bytes(0xF5, 0x80, 0x80, 0x80)],
    ['F6 lead',   bytes(0xF6, 0x80, 0x80, 0x80)],
    ['F7 lead',   bytes(0xF7, 0xBF, 0xBF, 0xBF)],
    ['F4 90',     bytes(0xF4, 0x90, 0x80, 0x80)],
    ['F4 A0',     bytes(0xF4, 0xA0, 0x80, 0x80)],
    ['F4 BF',     bytes(0xF4, 0xBF, 0xBF, 0xBF)],
  ];

  it('G1 emojiUnitsOf refuses all six (was: 1 emoji each)', async () => {
    for (const [label, c] of PROBES) {
      expect((await unitsOf(c)).exit, `${label} in emojiUnitsOf`).toBe(457);
    }
  });

  it('G2 checkName answers 457, not 462 (the floor was catching it by accident)', async () => {
    // BEFORE: the whitelist happened to reject the out-of-range value, so the
    // two get methods that are documented as the same rule disagreed about what
    // the input even WAS — one said "1 emoji", the other said "not an emoji".
    for (const [label, c] of PROBES) {
      expect(await checkName(c, 1), `${label} in checkName`).toBe(457);
    }
  });

  it('G3 the legal top of the range is untouched', async () => {
    // U+10FFFF itself is a valid scalar (it is not in the namespace, so 462), and
    // a real supplementary-plane emoji still counts as one unit.
    expect(await checkName(bytes(0xF4, 0x8F, 0xBF, 0xBF), 1)).toBe(462);
    expect((await unitsOf(nameCell('\u{1F680}\u{1F319}'))).units).toBe(2);
  });
});

// ===========================================================================
// R14B1-8 — the checkName oracle at the edges
// ===========================================================================
describe('R14B1-8 · the oracle stopped blessing the unbuildable', () => {
  it('H1 the empty name and any 0-unit string are refused (was: 0)', async () => {
    expect(await checkName(beginCell().endCell(), 0), 'empty name').toBe(412);
    // R17-29 / R18: a lone VS-16 is STILL refused, with a more specific code.
    // Clause (b) of the VS-16 fix — "a variation selector may not OPEN the name"
    // — now runs before the 0-unit tier check, so the answer moved 412
    // (ERR_BAD_EMOJI_COUNT) -> 471 (ERR_BAD_VARIATION_SELECTOR). Refused either
    // way; the point of this test is that the oracle does not bless it, and it
    // does not.
    expect(await checkName(cps(0xFE0F), 0), 'a lone VS-16').toBe(471);
    // R26-2, and the sentence that used to end the paragraph above — "the lone
    // ZWJ has no such clause and is unchanged" — is why this line moved: the ZWJ
    // DID get its clause. "A name may not end on a dangling joiner" runs before
    // the 0-unit tier check for the same structural reason the VS-16 clause
    // does, so the answer moved 412 (ERR_BAD_EMOJI_COUNT) -> 462
    // (ERR_NOT_EMOJI_CODEPOINT) — the identical shape of change, on the
    // identical input class, one round later. Refused either way, and 462 is the
    // more specific answer: the objection is to the codepoint's POSITION, not to
    // the unit count.
    expect(await checkName(cps(0x200D), 0), 'a lone ZWJ').toBe(462);
  });

  it('H2 emojiCount above the cap is refused (was: 0)', async () => {
    const eight = '\u{1F680}'.repeat(8);
    expect(await checkName(eight, 8)).toBe(435);
    const seven = '\u{1F680}'.repeat(7);
    expect(await checkName(seven, 7), 'seven is still fine').toBe(0);
  });

  it('H3 the FLOOR still runs before the TIER — R9-2’s diagnosis property', async () => {
    // If the bounds ran first, `checkName('tonkeeper', 9)` would answer 435 ("too
    // many emoji") about a string containing no emoji at all. Pinned because
    // R9NamespaceFloor has cases depending on it and because it is the reason an
    // integrator's error message says something true.
    expect(await checkName('tonkeeper', 9)).toBe(462);
    expect(await checkName('abcdefgh', 8)).toBe(462);
  });

  it('H4 the encoding ceiling can no longer BIND — MAX_NAME_BYTES makes it unreachable', async () => {
    // R11-4 documented the largest accepted name as 135 encoded bytes. Measured,
    // it was 165. `#` is percent-encoded 1 -> 3 and keycaps chain through ZWJ, so
    // raw and encoded lengths decouple; both of these are inside MAX_NAME_BYTES
    // raw and blow the 1023-bit cell in `beginCell().storeBuffer()` — AFTER the
    // user has paid for a Commit on a name whose Reveal can never be built.
    // R24-3 moved MAX_NAME_BYTES 111 -> 110, so `a` at 110 raw bytes is now the
    // ceiling EXACTLY rather than one under it — which makes it a better probe
    // than it was — and `b` at 111 is one over. `b`'s row below still asserts
    // the tier bound (435) rather than 451, which is the R9-2 ORDERING property
    // this test exists for: the tier is checked before the length.
    // R24-3 moved MAX_NAME_BYTES 111 -> 110. `a` at 110 raw bytes is now the
    // ceiling EXACTLY rather than one under it, which makes it a better probe.
    // `b` lost its trailing ❤: at 111 bytes it is now length-illegal, and the
    // LENGTH check fires before the tier check, so it could no longer probe the
    // R9-2 ordering property this row exists for. It is 108 bytes / 27 units
    // instead, and the 111-byte form is pinned separately below as `bOver`.
    const a = String.fromCodePoint(0x00A9) + '‍#'.repeat(27);   // 110 raw B, 1 unit
    const b = '#⃣'.repeat(27);                             // 108 raw B, 27 units
    const bOver = b + '❤';                                // 111 raw B, 28 units
    expect(Buffer.byteLength(a, 'utf8'), 'a raw bytes').toBe(110);
    expect(Buffer.byteLength(a, 'utf8'), 'a is exactly at the R24-3 ceiling')
      .toBe(MAX_NAME_BYTES_MIRROR);
    expect(Buffer.byteLength(b, 'utf8'), 'b raw bytes').toBe(108);
    expect(Buffer.byteLength(bOver, 'utf8'), 'bOver raw bytes').toBe(111);
    // R20-6: full percent-encoding, so both are 3x their raw length rather than
    // raw + 2 per `#`. The property R14B1-8 protects is unchanged and is the
    // last two lines: `checkName` must refuse a name whose suffix cannot be
    // BUILT, before the user pays for a Commit. Only the ceiling moved — from
    // one 1023-bit cell to a URI_MAX_CELLS snake chain.
    expect(encodeUriSuffix(a).length, 'a encoded bytes').toBe(330);
    expect(encodeUriSuffix(b).length, 'b encoded bytes').toBe(324);
    expect(encodeUriSuffix(bOver).length, 'bOver encoded bytes').toBe(333);

    // R20-6. THE HAZARD IS NOW STRUCTURAL RATHER THAN CHECKED, WHICH IS BETTER.
    //
    // These two were the largest names the oracle would bless while
    // `uriSuffixCell` threw on them — 164 and 165 bytes against a 127-byte cell.
    // The suffix is a bounded snake chain now, so the ceiling is
    // URI_MAX_CELLS * 127 = 381 bytes, and the WORST a name can ever produce is
    // MAX_NAME_BYTES * 3 = 333. The ceiling cannot bind:
    expect(MAX_NAME_BYTES_MIRROR * 3).toBe(330);   // R24-3: was 333 at 111 bytes
    expect(330).toBeLessThan(URI_BYTES_PER_CELL * URI_MAX_CELLS);
    // ...so `a` now BUILDS and the oracle blesses it, correctly.
    expect(() => uriSuffixCell(a)).not.toThrow();
    expect(await checkName(a, 1), 'a').toBe(0);
    // The assert stays in `checkName` as the thing that catches a future
    // MAX_NAME_BYTES raise: at 128 raw bytes the encoding is 384 and needs a
    // FOURTH cell. This is the arithmetic that must be re-checked if it moves.
    expect(MAX_NAME_BYTES_MIRROR).toBeLessThanOrEqual(
      Math.floor((URI_BYTES_PER_CELL * URI_MAX_CELLS) / 3));
    // and `b` still hits the tier bound first, which is R9-2's ordering property
    expect(await checkName(b, 27), 'b hits the tier bound first').toBe(435);
    // R24-3, pinned on the way past: one byte over the ceiling and the LENGTH
    // bound answers first — the same name at 111 bytes, which was legal until
    // this round, is now 451 ERR_NAME_TOO_LONG before the tier is ever counted.
    expect(await checkName(bOver, 28), 'bOver is one byte over MAX_NAME_BYTES').toBe(451);
  });

  it('H5 the longest BUILDABLE keycap name is still accepted', async () => {
    // R20-6: `#️⃣` x7 is 49 raw bytes -> 147 encoded (every byte >= 0x80 expands
    // too, not just `#`), which needs 2 cells of the chain. Comfortably inside
    // URI_MAX_CELLS, so the bound refuses it no more than it did at 63.
    const seven = '#️⃣'.repeat(7);
    expect(Buffer.byteLength(seven, 'utf8')).toBe(49);
    expect(encodeUriSuffix(seven).length).toBe(147);
    expect(await checkName(seven, 7)).toBe(0);
    // and the digit keycaps, whose ASCII half still needs no encoding: the
    // `1` stays literal and only the VS-16 + combining-keycap bytes expand
    expect(encodeUriSuffix('1️⃣'.repeat(7)).length).toBe(7 * (1 + 6 * 3));
    expect(await checkName('1️⃣'.repeat(7), 7)).toBe(0);
  });

  // =========================================================================
  // R30-D4. THIS TEST PASSED WHILE THE MAP WAS INCOMPLETE, AND THE REASON IS THE
  // INTERESTING PART: IT ONLY CHECKED CONTAINMENT OF WHAT IT HAPPENED TO PROBE,
  // AND ITS PROBE LIST CONTAINED NO VS-16 CASE.
  //
  // So 471 (`ERR_BAD_VARIATION_SELECTOR`) was reachable from `checkName`,
  // unpublished in `CHECK_NAME_ERRORS`, and green here — and a front end
  // switching on the map showed a user the raw number 471. "Every code this can
  // return" is a claim about the CONTRACT, and a hand-written probe list cannot
  // test it: the list is the thing that goes stale.
  //
  // Rewritten to enumerate in both directions:
  //   1. one WITNESS PER CODE, asserted to return exactly that code, so a
  //      published code with no witness fails instead of being skipped;
  //   2. the reachable set is DERIVED FROM THE CONTRACT SOURCE, so a new
  //      `return ERR_*` inside the walk fails here even if nobody adds a probe.
  // =========================================================================
  it('H6 the published CHECK_NAME_ERRORS map covers every code this can return', async () => {
    const published = Object.keys(CHECK_NAME_ERRORS).map(Number).sort((x, y) => x - y);
    expect(published).toEqual([412, 435, 440, 450, 451, 456, 457, 460, 462, 463, 471]);

    // One witness per published code. `null` = published but not reachable from
    // `checkName`, with the reason stated rather than the row omitted.
    const WITNESSES: Array<[number, string | Cell | null, number, string]> = [
      [412, beginCell().endCell(), 0, 'the empty name has no tier'],
      [435, '\u{1F680}'.repeat(8), 8, 'eight units, the cap is seven'],
      [440, '\u{1F44D}\u{1F3FD}\u{1F44D}\u{1F3FD}', 2, 'skin-tone modifier'],
      [450, '\u{1F62F}\u{1F62F}', 2, 'blocked look-alike'],
      [451, '\u{1F680}'.repeat(28), 28, '112 raw bytes, the budget is 110'],
      [456, '\u{1F525}\u{1F40D}', 3, 'attested 3, the bytes are 2'],
      [457, bytes(0xF5, 0x80, 0x80, 0x80), 1, 'not well-formed UTF-8'],
      // R20-6 made 460 unreachable HERE: its only cause from `checkName` was "the
      // encoded suffix does not fit", and H4 above shows MAX_NAME_BYTES now makes
      // that impossible. It stays PUBLISHED — removing a code from an
      // integrator-facing map is worse than carrying an unreachable one, and it is
      // still live on the collection's admin `Mint` door (ERR_BAD_URI_SUFFIX) and
      // in `checkUriShape`.
      [460, null, 0, 'unreachable from checkName since R20-6; still live on Mint'],
      [462, 'paypal', 6, 'not emoji codepoints at all'],
      [463, cps(0x1F680, 0x20E3), 1, 'a keycap mark with no keycap base'],
      // R30-D4: the shape the old probe list had no case for.
      [471, cps(0xFE0F, 0x1F680), 1, 'VS-16 opening the name'],
    ];
    for (const [code, nm, ct, why] of WITNESSES) {
      expect(published, `${code} unpublished`).toContain(code);
      if (nm === null) continue;
      expect(await checkName(nm, ct), `${code} (${why})`).toBe(code);
    }
    // 471's second clause: a variation selector varying a variation selector.
    expect(await checkName(cps(0x1F680, 0xFE0F, 0xFE0F), 1)).toBe(471);

    // R30-1 widened 462 to cover "a joiner followed by a continuer", and the map's
    // TEXT has to say so — a front end shows that text to the user who pasted it.
    expect(await checkName(cps(0x1F680, 0x1F319, 0x200D, 0xFE0F), 2)).toBe(462);
    expect(CHECK_NAME_ERRORS[462]).toMatch(/joiner followed by a continuer/);

    // THE DIRECTION A PROBE LIST CANNOT COVER. Derive the reachable set from the
    // contract, so a NEW code fails this test on the day it lands rather than on
    // the day someone spots a raw number in a UI.
    const src = readFileSync(
      new URL('../contracts/emoji_registrar_v4.tolk', import.meta.url), 'utf8');
    const codeOf = new Map<string, number>();
    for (const m of src.matchAll(/const\s+(ERR_\w+)\s*:\s*int\s*=\s*(\d+)/g)) {
      codeOf.set(m[1], Number(m[2]));
    }
    const lines = src.split('\n');
    const region = (from: RegExp, to: RegExp) => {
      const a = lines.findIndex(l => from.test(l));
      const b = lines.findIndex((l, i) => i > a && to.test(l));
      return lines.slice(a, b < 0 ? lines.length : b).join('\n');
    };
    const reachable = new Set<number>();
    for (const body of [region(/^fun checkCanonicalName\(/, /^fun assertCanonicalName\(/),
                        region(/^get fun checkName\(/, /^\/\/\/ R23-6/)]) {
      for (const m of body.matchAll(/(?:return|throw)\s+(ERR_\w+)/g)) {
        const c = codeOf.get(m[1]);
        if (c !== undefined) reachable.add(c);
      }
    }
    // 439 is the one error in the walk `checkName` cannot cause: it compares the
    // name's hash against the hash it was given, and `checkName` derives that hash
    // from the very cell it was handed. Excluded with a reason, not silently.
    reachable.delete(codeOf.get('ERR_NAME_BYTES_MISMATCH')!);
    expect([...reachable].sort((x, y) => x - y),
      'a code is reachable from checkName and is not in CHECK_NAME_ERRORS')
      .toEqual(published);
    for (const [code] of WITNESSES) {
      expect(reachable.has(code), `${code} is no longer reachable`).toBe(true);
    }
  });
});

// ===========================================================================
// R14B1-9 / R14B1-10 — the admin timelock
// ===========================================================================
describe('R14B1-9 · a successor inherits a timelock, not a hole', () => {
  /** Drive adminTimelock to 0 the legitimate way: stage the decrease, wait it out. */
  async function driveTimelockToZero() {
    await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: setAdminTimelockBody(0) });
    s.bc.now! += DEFAULT_ADMIN_TIMELOCK + 1;
    // matured but not yet persisted; SetAdminTimelock(0) again commits it
    await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: setAdminTimelockBody(0) });
    expect(await num(s.registrar, 'adminTimelock'), 'predecessor is at 0').toBe(0n);
  }

  it('I1 the successor lands on DEFAULT_ADMIN_TIMELOCK, not on 0 (was: 0)', async () => {
    // R9-6 clears a STAGED decrease and cannot see one that has already landed —
    // at that point it is `adminTimelock` itself, and ADMIN_TIMELOCK_FLOOR is 0.
    // Measured: predecessor persists 0, successor accepts in the SAME second and
    // inherits 0.
    await driveTimelockToZero();
    await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
      body: initiateAdminTransferBody(bob.address) });
    const acc = await bob.send({ to: s.registrar, value: GRAM('0.3'), body: acceptAdminTransferBody() });
    expect(computeExit(acc, s.registrar), 'accept lands with 0 elapsed').toBe(0);
    expect(await num(s.registrar, 'adminTimelock')).toBe(BigInt(DEFAULT_ADMIN_TIMELOCK));
  });

  it('I2 and the V7-30 two-message seizure now returns 420', async () => {
    // At timelock 0 the entire staged layer evaporates: UpdateSigner then
    // ApplySigner in ONE block hands the attestation key to whoever holds the
    // successor key, with zero elapsed time for anyone to notice.
    await driveTimelockToZero();
    await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
      body: initiateAdminTransferBody(mallory.address) });
    await mallory.send({ to: s.registrar, value: GRAM('0.3'), body: acceptAdminTransferBody() });

    const evil = keyPairFromSeed(Buffer.alloc(32, 0x66));
    const upd = await mallory.send({ to: s.registrar, value: GRAM('0.3'),
      body: updateSignerBody(evil.publicKey, signSignerRotation(evil.secretKey, evil.publicKey, s.registrar)) });
    expect(computeExit(upd, s.registrar), 'staging still works').toBe(0);
    const app = await mallory.send({ to: s.registrar, value: GRAM('0.3'), body: applySignerBody() });
    expect(computeExit(app, s.registrar), 'but it cannot be applied yet').toBe(420);
    expect(await num(s.registrar, 'signerKey'))
      .toBe(BigInt('0x' + s.signer.publicKey.toString('hex')));
  });

  it('I3 a successor who WANTS a longer window still gets it in one message', async () => {
    await driveTimelockToZero();
    await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
      body: initiateAdminTransferBody(bob.address) });
    await bob.send({ to: s.registrar, value: GRAM('0.3'), body: acceptAdminTransferBody() });
    // raising is immediate; only lowering is staged (V7-19b)
    await bob.send({ to: s.registrar, value: GRAM('0.3'), body: setAdminTimelockBody(2592000) });
    expect(await num(s.registrar, 'adminTimelock')).toBe(2592000n);
  });
});

describe('R14B1-10 · UpdateSigner stopped committing a timelock change', () => {
  it('J1 a matured decrease is NOT persisted by an unrelated admin op', async () => {
    // BEFORE: `applyPendingTimelock(mutate st, ...)` WROTE the matured value and
    // this handler saved it. Measured with a handover pending:
    // SetAdminTimelock correctly returned 420, and UpdateSigner was accepted —
    // moving pendingTimelockAt 1800172800 -> 0 and adminTimelock -> 0 as a side
    // effect. Combined with R14B1-9 that side effect WAS the exploit.
    await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: setAdminTimelockBody(0) });
    const staged = await s.bc.runGetMethod(s.registrar, 'pendingAdminTimelock', []);
    expect(staged.stackReader.readNumber(), 'a decrease to 0 is staged').toBe(0);
    const stagedAt = staged.stackReader.readNumber();
    expect(stagedAt).toBeGreaterThan(0);

    s.bc.now! += DEFAULT_ADMIN_TIMELOCK + 1;             // the decrease MATURES
    await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
      body: initiateAdminTransferBody(bob.address) });   // ...and a handover starts

    // V7-19 refuses this while a transfer is pending
    const setR = await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: setAdminTimelockBody(0) });
    expect(computeExit(setR, s.registrar), 'SetAdminTimelock is refused').toBe(420);

    // ...and UpdateSigner, which V7-19 does not cover, must not do it either
    const next = keyPairFromSeed(Buffer.alloc(32, 0x77));
    const updR = await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
      body: updateSignerBody(next.publicKey, signSignerRotation(next.secretKey, next.publicKey, s.registrar)) });
    expect(computeExit(updR, s.registrar), 'UpdateSigner still works').toBe(0);

    const after = await s.bc.runGetMethod(s.registrar, 'pendingAdminTimelock', []);
    after.stackReader.readNumber();
    expect(after.stackReader.readNumber(), 'the staged slot is UNTOUCHED').toBe(stagedAt);
  });

  it('J2 UpdateSigner still HONOURS the matured decrease when scheduling', async () => {
    // Reading it without persisting is the point — nobody waits longer than they
    // agreed to. With the decrease matured, the staged signer is immediately
    // applicable.
    await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: setAdminTimelockBody(0) });
    s.bc.now! += DEFAULT_ADMIN_TIMELOCK + 1;
    const next = keyPairFromSeed(Buffer.alloc(32, 0x78));
    await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
      body: updateSignerBody(next.publicKey, signSignerRotation(next.secretKey, next.publicKey, s.registrar)) });
    const app = await bob.send({ to: s.registrar, value: GRAM('0.3'), body: applySignerBody() });
    expect(computeExit(app, s.registrar)).toBe(0);
    expect(await num(s.registrar, 'signerKey'))
      .toBe(BigInt('0x' + next.publicKey.toString('hex')));
  });
});

// ===========================================================================
// R14B1-11 — the policy lock
// ===========================================================================
describe('R14B1-11 · the one-way lock cannot freeze the "not published" sentinel', () => {
  it('K1 locking before publishing returns 466 (was: exit 0, forever)', async () => {
    expect((await s.bc.runGetMethod(s.registrar, 'normalizationPolicy', []))
      .stackReader.readNumber(), 'starts at the 0 sentinel').toBe(0);
    const r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
      body: lockNormalizationPolicyBody() });
    expect(computeExit(r, s.registrar)).toBe(466);
    const st = await s.bc.runGetMethod(s.registrar, 'normalizationPolicy', []);
    st.stackReader.readNumber();
    expect(st.stackReader.readBoolean(), 'still unlocked').toBe(false);
  });

  it('K2 publish then lock still works, in that order', async () => {
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
      body: setNormalizationPolicyBody(0xc0ffeen) });
    const r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
      body: lockNormalizationPolicyBody() });
    expect(computeExit(r, s.registrar)).toBe(0);
    const st = await s.bc.runGetMethod(s.registrar, 'normalizationPolicy', []);
    expect(st.stackReader.readBigNumber()).toBe(0xc0ffeen);
    expect(st.stackReader.readBoolean()).toBe(true);
  });
});

// ===========================================================================
// R14B1-12 — CancelResolver
// ===========================================================================
describe('R14B1-12 · the Cancel* family is consistent again', () => {
  it('L1 CancelResolver with nothing staged returns 412 (was: exit 0)', async () => {
    // Its three siblings all assert "something is actually staged". This one
    // returned exit 0 and wrote storage, so an ops script reading a successful
    // transaction as "the pending resolver migration is cancelled" was reading a
    // no-op — including when the migration it meant to cancel had ALREADY been
    // applied and the state it needed to change was `dns.resolver` itself.
    await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: lockHandoverBody() });
    const r = await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: cancelResolverBody() });
    expect(computeExit(r, s.collection)).toBe(412);
  });

  it('L2 with something staged it still cancels', async () => {
    await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: lockHandoverBody() });
    await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: setResolverBody(bob.address) });
    const ok = await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: cancelResolverBody() });
    expect(computeExit(ok, s.collection)).toBe(0);
    const again = await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: cancelResolverBody() });
    expect(computeExit(again, s.collection), 'and is single-use').toBe(412);
  });

  it('L3 R14-7’s CancelRoyalty already had the guard — the family is now 4/4', async () => {
    await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: lockHandoverBody() });
    const none = await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: cancelRoyaltyBody() });
    expect(computeExit(none, s.collection)).toBe(412);
    await s.admin.send({ to: s.collection, value: GRAM('0.3'),
      body: setRoyaltyBody({ numerator: 7, denominator: 100, destination: bob.address }) });
    expect(computeExit(await s.admin.send({ to: s.collection, value: GRAM('0.3'),
      body: cancelRoyaltyBody() }), s.collection)).toBe(0);
  });
});

// ===========================================================================
// R14B1-13 — TEP-62 conformance
// ===========================================================================
describe('R14B1-13 · a truncated transfer no longer strands the name', () => {
  /** A `transfer` body that stops right after forward_amount — no Either bit. */
  function truncatedTransfer(newOwner: Address, forwardTon: bigint = 0n): Cell {
    return beginCell()
      .storeUint(NftOp.transfer, 32)
      .storeUint(0n, 64)
      .storeAddress(newOwner)
      .storeAddress(null)          // responseDestination
      .storeBit(false)             // customPayload absent
      .storeCoins(forwardTon)
      .endCell();                  // <- and nothing else
  }

  it('M1 the truncated body is refused with 708 and ownership does NOT move', async () => {
    // BEFORE: EXIT 0, ownership moved, and the emitted `ownership_assigned`
    // carried 0 BITS AND 0 REFS where forward_payload must begin. A conformant
    // reader underflows (exit 9) on that notification, and the notification is
    // non-bounceable, so an escrow contract never learns it received the NFT
    // WHILE THE NAME IS ALREADY ITS. The reference nft-item.fc does
    // `throw_unless(708, slice_bits(in_msg_body) >= 1)`.
    const h = await register('\u{1F680}\u{1F319}', 2, alice, 1, 71n);
    const it0 = await s.bc.runGetMethod(item(h), 'get_nft_data', []);
    it0.stackReader.readBoolean(); it0.stackReader.readBigNumber(); it0.stackReader.readAddress();
    expect(it0.stackReader.readAddressOpt()!.toString()).toBe(alice.address.toString());

    const r = await alice.send({ to: item(h), value: GRAM('1'),
      body: truncatedTransfer(bob.address, GRAM('0.05')) });
    expect(computeExit(r, item(h))).toBe(708);

    const it1 = await s.bc.runGetMethod(item(h), 'get_nft_data', []);
    it1.stackReader.readBoolean(); it1.stackReader.readBigNumber(); it1.stackReader.readAddress();
    expect(it1.stackReader.readAddressOpt()!.toString(), 'still alice')
      .toBe(alice.address.toString());
    // and no ownership_assigned was emitted at all
    const notes = r.transactions.flatMap((t: any) => [...t.outMessages.values()])
      .filter((m: any) => {
        const sl = (m.body as Cell).beginParse();
        return sl.remainingBits >= 32 && sl.preloadUint(32) === NftOp.ownershipAssigned;
      });
    expect(notes.length).toBe(0);
  });

  it('M2 a MINIMAL conformant body (one Either bit, payload absent) is accepted', async () => {
    // One bit is the whole difference, so the guard costs no integrator anything.
    const h = await register('\u{1F525}\u{1F40D}', 2, alice, 1, 72n);
    const r = await alice.send({ to: item(h), value: GRAM('1'),
      body: transferBody({ newOwner: bob.address, forwardTonAmount: GRAM('0.05') }) });
    expect(computeExit(r, item(h))).toBe(0);
    const d = await s.bc.runGetMethod(item(h), 'get_nft_data', []);
    d.stackReader.readBoolean(); d.stackReader.readBigNumber(); d.stackReader.readAddress();
    expect(d.stackReader.readAddressOpt()!.toString()).toBe(bob.address.toString());
  });

  it('M3 the 412 funding failure still wins over 708 — the more actionable one', async () => {
    const h = await register('\u{1F308}\u{2728}', 2, alice, 1, 73n);
    const r = await alice.send({ to: item(h), value: GRAM('0.001'),
      body: truncatedTransfer(bob.address, GRAM('0.05')) });
    expect(computeExit(r, item(h))).toBe(412);
  });
});

// ===========================================================================
// R14B1-14 — the rent reserve
// ===========================================================================
describe('R14B1-14 · the withdrawal reserve scales with the registry', () => {
  // R17-10 / R18. Both terms moved, for the same reason: the reserve was sized
  // against ONE of the two param-18 rows the config still ships, and a revert to
  // the other is a 5.85x increase, not the ~2x the old comment assumed. 1,600,000
  // bought 2.08 years on the worse row against a 10-year MAX_TOTAL_TERM.
  //   MIN_STORAGE           0.05   -> 0.15   GRAM
  //   RENT_RESERVE_PER_NAME 0.0016 -> 0.008  GRAM/name  (10 x 0.00077)
  //   R22-4: 0.008 -> 0.010, because "10 x 0.00077" was a ten-year term with no
  //   margin at all and the longest legal name measures 0.000776 GRAM/yr.
  const MIN_STORAGE = 150_000_000n;
  const RENT_RESERVE_PER_NAME = 10_000_000n;   // R22-4, was 8_000_000

  it('N1 freeBalance() falls by exactly RENT_RESERVE_PER_NAME per name', async () => {
    // BEFORE: the reserve was a flat MIN_STORAGE (0.05 GRAM) in the shipping
    // zero-resolver config, so R11-3's "~1,700 name" crossing was really 253.
    // Following MIGRATION_RUNBOOK step 4 ("withdraw only freeBalance()") and then
    // going quiet, the account was exhausted on day 28 and FROZE on day 56 at
    // 10,000 names — and a later 50 GRAM top-up did not revive it.
    const names = ['\u{1F680}\u{1F319}', '\u{1F525}\u{1F40D}', '\u{1F308}\u{2728}'];
    let prevFree = await num(s.registrar, 'freeBalance');
    let prevTotal = await num(s.registrar, 'totalNames');
    for (let i = 0; i < names.length; i++) {
      const balBefore = await num(s.registrar, 'freeBalance');
      await register(names[i], 2, alice, 1, BigInt(80 + i));
      const total = await num(s.registrar, 'totalNames');
      expect(total, 'one more name').toBe(prevTotal + 1n);
      // free balance moved by (fee kept) - (one name's reserve); isolate the
      // reserve by differencing against the raw balance the same way the
      // contract does.
      const raw = await s.bc.getContract(s.registrar).then((c) => c.balance);
      const escrowed = await num(s.registrar, 'totalEscrowedBids');
      const free = await num(s.registrar, 'freeBalance');
      const reserve = raw - escrowed - free;
      expect(reserve, `reserve at ${total} names`)
        .toBe(MIN_STORAGE + total * RENT_RESERVE_PER_NAME);
      prevTotal = total;
      prevFree = free;
      expect(balBefore).toBeGreaterThan(0n);
    }
  });

  it('N2 freeBalance() and WithdrawFees agree to +/-1 nanoton', async () => {
    // V7-1's rule: a getter that over-reports is worse than none, because ops
    // read this number and withdraw it. This is the assertion that keeps the two
    // expressions identical.
    await register('\u{1F680}\u{1F319}', 2, alice, 1, 90n);
    await register('\u{1F525}\u{1F40D}', 2, bob, 1, 91n);
    const free = await num(s.registrar, 'freeBalance');
    expect(free).toBeGreaterThan(0n);

    const over = await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
      body: withdrawFeesBody(free + 1n, s.admin.address) });
    expect(computeExit(over, s.registrar), 'one nanoton too much is refused').toBe(449);

    const exact = await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
      body: withdrawFeesBody(free, s.admin.address) });
    expect(computeExit(exact, s.registrar), 'exactly freeBalance() is allowed').toBe(0);
  });

  it('N3 the sweep-bounty clamp uses the same reserve (R14-2 stays consistent)', async () => {
    // R14-2 pays the bounty only out of genuinely free balance. With the reserve
    // now including the rent term, a registrar whose free balance is below the
    // bounty still frees the cells and simply pays nothing — freeing state must
    // never depend on being able to pay for it.
    const cmt = commitmentHash(regNameHash('\u{1F995}\u{1F995}'), 95n, alice.address);
    await alice.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(cmt) });
    s.bc.now! += 86400 + 10;
    const free = await num(s.registrar, 'freeBalance');
    await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
      body: withdrawFeesBody(free, s.admin.address) });   // strip the float
    const r = await bob.send({ to: s.registrar, value: GRAM('0.02'), body: sweepCommitmentBody(cmt) });
    expect(computeExit(r, s.registrar), 'the sweep still happens').toBe(0);
    expect(await num(s.registrar, 'commitmentAt', [cmt]), 'cells freed').toBe(0n);
  });
});

// ===========================================================================
// R14B1-15 — the register budget
// ===========================================================================
describe('R14B1-15 · the compute budget has a margin again', () => {
  const FLAT = 30_000_000n + 4n * 2_000_000n;    // + MAX_PARTNERS forwarding fees
  const MINT_VALUE = 80_000_000n;                // the AdoptItem REPAIR value
  const MINT_VALUE_FUNDED = 500_000_000n;        // R20-5b/R22-1: what an ISSUANCE sends
  // R23. RENAMED AND RE-VALUED, AND THE RENAME IS THE DURABLE HALF.
  //
  // This was `const PER_BYTE = 2_000_000n`. Two things were wrong with it.
  //
  // The VALUE went stale when R23 took the contract to 3,000,000 — the marginal
  // cost of a name byte had grown to 0.002377 GRAM on the pessimistic row, so the
  // 0.002 allowance was 0.84x, i.e. under water: past ~56 bytes the registrar
  // completed the registration and paid part of it out of its own float.
  //
  // The NAME is why nothing said so. R10-9 compares every literal mirror of a
  // contract constant against the `.tolk` source, but it matches BY IDENTIFIER —
  // so a mirror under a local alias is invisible to it. `PER_BYTE` sat four lines
  // from `MINT_VALUE` and `MINT_VALUE_FUNDED`, which are spelled exactly as the
  // contract spells them and were therefore guarded. Renaming brings this one
  // under the same guard, permanently.
  const REGISTER_COMPUTE_PER_BYTE = 3_000_000n;

  it('O1 registerOpsBudget quotes the new flat and per-byte terms', async () => {
    // BEFORE: flat 20,000,000 and 1,600,000/byte. The per-byte figure was
    // justified against assertCanonicalName in isolation ("~1.24x the measured
    // 3,215 gas/byte"); the MARGINAL cost of one more name byte to the whole
    // Reveal transaction measures 0.001594 GRAM/byte — a 0.4% margin, not 1.24x.
    // The payout fan-out (~12,400 gas) was never in the flat term at all.
    // R24-3: 110, not 111 — `registerOpsBudget` returns 0 outside [0, MAX_NAME_BYTES].
    for (const bytes of [4n, 8n, 49n, 110n]) {
      // R20-5b: the mint term is MINT_VALUE_FUNDED (0.5 since R22-1/R22-2), not MINT_VALUE
      // (0.08) — an ISSUANCE prepays the item's whole ten-year record-rent
      // budget so a stock wallet can write its `wallet` record at 0.015.
      expect(await num(s.registrar, 'registerOpsBudget', [bytes]), `${bytes} bytes`)
        .toBe(FLAT + MINT_VALUE_FUNDED + bytes * REGISTER_COMPUTE_PER_BYTE);
    }
  });

  it('O2 the per-byte slope is exactly 3,000,000 (R23; was 2,000,000)', async () => {
    const a = await num(s.registrar, 'registerOpsBudget', [10n]);
    const b = await num(s.registrar, 'registerOpsBudget', [11n]);
    expect(b - a).toBe(REGISTER_COMPUTE_PER_BYTE);
  });

  it('O3 a reveal funded at the OLD budget is refunded, not silently subsidised', async () => {
    const NAME = '\u{1F680}\u{1F319}';
    const h = regNameHash(NAME), content = uriSuffixCell(NAME), salt = 99n;
    const oldOps = 20_000_000n + 4n * 2_000_000n + MINT_VALUE
                 + BigInt(Buffer.byteLength(NAME, 'utf8')) * 1_600_000n;
    const price = await num(s.registrar, 'priceRegister', [2n, 1n]);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
      body: commitBody(commitmentHash(h, salt, alice.address)) });
    s.bc.now! += 120;
    const r = await nb(alice.address, s.registrar, price + oldOps,
      revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: alice.address,
        name: NAME, content,
        signature: attest(h, 2, content, s.signer.secretKey, undefined, s.registrar,
                          alice.address) }));   // R24-1: bound to the payer
    expect(exitOrRefusal(r, s.registrar)).toBe(406);
    expect(totalReceived(r, alice.address)).toBeGreaterThan(price);
  });
});

// ===========================================================================
// R14B1-16 — the attestation window
// ===========================================================================
describe('R14B1-16 · an attestation is no longer a bearer credential', () => {
  it('P1 the boundary is exact: now+3600 passes, now+3601 does not', async () => {
    const NAME = '\u{1F680}\u{1F319}';
    const h = regNameHash(NAME), content = uriSuffixCell(NAME);
    const price = await num(s.registrar, 'priceRegister', [2n, 1n]);
    const ops = await registerOps(s.bc, s.registrar, NAME);

    async function revealAt(until: number, salt: bigint) {
      await alice.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, salt, alice.address)) });
      s.bc.now! += 120;                       // clear the commit min-delay first
      const at = s.bc.now!;                   // the window is measured HERE
      return nb(alice.address, s.registrar, price + ops + GRAM('1'),
        revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, sigValidUntil: at + until,
          newOwner: alice.address, name: NAME, content,
          signature: attest(h, 2, content, s.signer.secretKey, at + until, s.registrar,
                            alice.address) }));   // R24-1: bound to the payer
    }
    // the reveal lands in the same second the window is computed, so +3601 is
    // over the ceiling by exactly one second and +3600 is exactly at it.
    const over = await revealAt(MAX_SIG_WINDOW + 1, 101n);
    expect(exitOrRefusal(over, s.registrar), 'now+3601').toBe(425);
    expect(totalReceived(over, alice.address), 'and it is REFUNDED').toBeGreaterThan(price);

    const at = await revealAt(MAX_SIG_WINDOW, 102n);
    expect(exitOrRefusal(at, s.registrar), 'now+3600').toBe(0);
  });

  it('P2 the three admin paths bound it too, and THROW', async () => {
    const NAME = '\u{1F308}\u{2728}';
    const h = regNameHash(NAME), content = uriSuffixCell(NAME);
    const far = s.bc.now! + MAX_SIG_WINDOW + 1;

    const mintR = await s.admin.send({ to: s.registrar, value: GRAM('1'),
      body: adminMintBody({ nameHash: h, emojiCount: 2, numYears: 1, sigValidUntil: far,
        owner: alice.address, name: NAME, content,
        signature: attest(h, 2, content, s.signer.secretKey, far, s.registrar, s.admin.address, 0n,
                          ATT_PURPOSE.adminMint) }) });
    expect(computeExit(mintR, s.registrar), 'AdminMint').toBe(425);

    const impR = await s.admin.send({ to: s.registrar, value: GRAM('1'),
      body: adminImportBody({ nameHash: h, emojiCount: 2, expiresAt: s.bc.now! + YEAR,
        sigValidUntil: far, owner: alice.address, name: NAME, content,
        signature: attest(h, 2, content, s.signer.secretKey, far, s.registrar, s.admin.address, 0n,
                          ATT_PURPOSE.adminImport) }) });
    expect(computeExit(impR, s.registrar), 'AdminImport').toBe(425);

    const aucR = await s.admin.send({ to: s.registrar, value: GRAM('1'),
      body: startAuctionBody({ nameHash: h, emojiCount: 2, numYears: 1, sigValidUntil: far,
        startBid: GRAM('200'), duration: 86400, name: NAME, content,
        signature: attest(h, 2, content, s.signer.secretKey, far, s.registrar, s.admin.address, 0n,
                          ATT_PURPOSE.startAuction) }) });
    expect(computeExit(aucR, s.registrar), 'StartAuction').toBe(425);
  });

  it('P3 a signature harvested from a SUCCESSFUL reveal cannot re-take the name', async () => {
    // THE FINDING. The attestation preimage contains no buyer, no commitment and
    // no nonce — deliberately, because a lapsed name may legitimately be bought
    // by anyone — so `sigValidUntil` is its ONLY expiry, and the wrapper's
    // default was 4102444800: the year 2100. Measured: a signature lifted out of
    // a successful reveal's public message body re-registered the same name after
    // it lapsed a year later, signer never contacted.
    const NAME = '\u{1F98A}\u{1F98A}';
    const h = regNameHash(NAME), content = uriSuffixCell(NAME);
    const harvested = attest(h, 2, content, s.signer.secretKey, undefined, s.registrar, alice.address);
    const price = await num(s.registrar, 'priceRegister', [2n, 1n]);
    const ops = await registerOps(s.bc, s.registrar, NAME);

    await alice.send({ to: s.registrar, value: GRAM('0.1'),
      body: commitBody(commitmentHash(h, 110n, alice.address)) });
    s.bc.now! += 120;
    const ok = await alice.send({ to: s.registrar, value: price + ops + GRAM('1'),
      body: revealBody({ nameHash: h, salt: 110n, emojiCount: 2, numYears: 1,
        newOwner: alice.address, name: NAME, content, signature: harvested }) });
    expect(exitOrRefusal(ok, s.registrar), 'the honest purchase').toBe(0);

    // a year later the name lapses out of grace and mallory replays the bytes
    s.bc.now! += YEAR + GRACE + 10;
    await mallory.send({ to: s.registrar, value: GRAM('0.1'),
      body: commitBody(commitmentHash(h, 111n, mallory.address)) });
    s.bc.now! += 120;
    const replay = await nb(mallory.address, s.registrar, price + ops + GRAM('1'),
      revealBody({ nameHash: h, salt: 111n, emojiCount: 2, numYears: 1,
        newOwner: mallory.address, name: NAME, content, signature: harvested }));
    expect(exitOrRefusal(replay, s.registrar), 'the replay').toBe(425);
    expect((await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
      .stackReader.readAddress().toString(), 'still alice’s record').toBe(alice.address.toString());
  });

  it('P4 an expired window is still refused from BELOW', async () => {
    const NAME = '\u{1F419}\u{1F30D}';
    const h = regNameHash(NAME), content = uriSuffixCell(NAME);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
      body: commitBody(commitmentHash(h, 120n, alice.address)) });
    const past = s.bc.now! - 1;
    s.bc.now! += 120;
    const r = await nb(alice.address, s.registrar, GRAM('30'),
      revealBody({ nameHash: h, salt: 120n, emojiCount: 2, numYears: 1, sigValidUntil: past,
        newOwner: alice.address, name: NAME, content,
        signature: attest(h, 2, content, s.signer.secretKey, past, s.registrar,
                          alice.address) }));   // R24-1: bound to the payer
    expect(exitOrRefusal(r, s.registrar)).toBe(425);
  });
});

// ===========================================================================
// R14-AVAIL — isAvailable() must account for live auction lots.
//
// Found by the invariant fuzzer in ONE operation: `StartAuction` alone, against a
// name with no registry record at all, broke the exclusivity invariant on step 0.
// Before the fix the getter reported TRUE for a listed single — including one
// already carrying a bid.
//
// Nothing could be double-sold: Reveal independently refuses a name with a live
// lot (428, refunded since R10-1), which is exactly why nine rounds of "can I
// steal a name" testing walked past it. The damage was to everyone who TRUSTS the
// getter — FRONTEND_TOUCHPOINTS tells integrators to gate the Buy button on it,
// and its operator query for "singles awaiting re-listing" returned precisely the
// singles that were already listed.
// ===========================================================================
describe('R14-AVAIL · isAvailable respects live auction lots', () => {
  const LOT = '\u{1F680}';

  /** List a single the way the admin actually does, purpose-bound (batch 2). */
  async function startLot(startBid = GRAM('300')) {
    const h = regNameHash(LOT);
    const content = uriSuffixCell(LOT);
    const policy = await num(s.registrar, 'normalizationPolicy');
    const r = await s.admin.send({ to: s.registrar, value: GRAM('0.5'),
      body: startAuctionBody({ nameHash: h, emojiCount: 1, numYears: 1,
        startBid, duration: 86400, name: LOT, content,
        signature: signAttestationV2(h, 1, content, s.signer.secretKey, sigUntil(),
                                     s.registrar, s.admin.address, policy, ATT_PURPOSE.startAuction) }) });
    expect(exitOrRefusal(r, s.registrar), 'lot listed').toBe(0);
    return h;
  }
  const avail = async (h: bigint) => (await num(s.registrar, 'isAvailable', [h])) !== 0n;

  it('AV1 a listed single is NOT available, before or after a bid', async () => {
    const h = regNameHash(LOT);
    expect(await avail(h), 'unlisted -> available').toBe(true);

    await startLot();
    const listed = await avail(h);
    console.log(`[AV1] listed with no registration anywhere -> isAvailable ${listed}`);
    // BEFORE THE FIX this measured TRUE.
    expect(listed, 'listed -> NOT available').toBe(false);
    expect((await num(s.registrar, 'hasAuction', [h])) !== 0n,
      'hasAuction still reports the raw fact, unchanged').toBe(true);

    const bidder = await s.bc.treasury('av-bidder');
    await bidder.send({ to: s.registrar, value: GRAM('300'), body: placeBidBody(h) });
    expect(await avail(h), 'bid on -> still NOT available').toBe(false);
  });

  it('AV2 the getter now agrees with what a real Reveal does', async () => {
    // The property: isAvailable is TRUE iff a public Reveal would be accepted.
    const h = await startLot();
    expect(await avail(h)).toBe(false);

    const salt = 0xa11n, content = uriSuffixCell(LOT);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
      body: commitBody(commitmentHash(h, salt, alice.address)) });
    s.bc.now! += 120;
    const ops = await registerOps(s.bc, s.registrar, LOT);
    const r = await alice.send({ to: s.registrar, value: GRAM('200') + ops,
      body: revealBody({ nameHash: h, salt, emojiCount: 1, numYears: 1,
        newOwner: alice.address, name: LOT, content,
        signature: attest(h, 1, content, s.signer.secretKey, undefined, s.registrar, alice.address) }) });
    const code = exitOrRefusal(r, s.registrar);
    console.log(`[AV2] getter says unavailable; Reveal answers ${code}`);
    // 427, not 428: a SINGLE is unavailable for two independent reasons, and the
    // singles-are-auction-only rule is checked first. That is the point — the
    // getter used to say TRUE while the chain had two separate reasons to refuse.
    // What is pinned here is the property, not the code: isAvailable() is TRUE if
    // and only if a public Reveal would be accepted.
    expect(code, 'refused — the getter and the chain now agree').toBe(427);
    expect(await avail(h), 'and still unavailable afterwards').toBe(false);
  });

  it('AV3 available again once an unbid lot is cancelled', async () => {
    const h = await startLot();
    expect(await avail(h)).toBe(false);
    const r = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
      body: cancelAuctionBody(h) });
    expect(exitOrRefusal(r, s.registrar), 'unbid lot cancels').toBe(0);
    expect(await avail(h), 'cancelled -> available again').toBe(true);
  });
});
