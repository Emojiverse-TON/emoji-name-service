// R12SixFixBlackhat.spec.ts — third-opinion, hostile re-audit of the SIX fixes
// landed on contracts/emoji_nft_item.tolk after the R12 review.
//
//   R12-3  SetRecord opcode moved 0xd4255c7a -> 0x7e5a9c02
//   R12-4  exit codes moved: owner -> 401, RECORD_TOO_BIG -> 416, BAD_CATEGORY 417
//   R12-5  SetRecord refuses category == 0
//   R12-2  the transfer wipe is conditional on `msg.newOwner != owner`
//   R12-1  UpdateExpiry wipes records when the term is past expiry + grace
//   #6     recordCount/records appended to ItemStorage / ItemInitState / wrapper
//
// Every claim below is a MEASUREMENT (exit code, record count, owner address,
// cell hash), never a reading of the source.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Builder, Cell, contractAddress } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import {
  deployStack, GRAM, YEAR, GRACE, exitOrRefusal, exitOf as computeExit, Stack,
  ITEM_CODE, COL_CODE, sigUntil } from './_fixture';
import {
  regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
  signAttestationV2, setNftCollectionBody, renewV2Body, makePermanentBody,
} from '../wrappers/EmojiRegistrarV4';
import {
  itemSetRecordBody, transferBody, itemAddress, itemInitStateCell, mintBody,
  resyncOwnerBody, getStaticDataBody, itemUpdateExpiryBody, initOrReassignBody,
  updateExpiryBody, Op, announceMinterBody } from '../wrappers/EmojiNft';
import {
  walletRecordCell, CATEGORY_WALLET, parseWalletRecord, setRecordBody, ResolverOp,
} from '../wrappers/EmojiResolverV2';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;
let mallory: SandboxContract<TreasuryContract>;

// R13X-6: the registrar refunds a body it cannot interpret instead of keeping it.
const ERR_UNKNOWN_OP = 465;

const Z = Buffer.from([0]);
const modelA = (n: string) => Buffer.concat([Z, Buffer.from(n, 'utf8'), Z]);
const subOf = (b: Buffer) => beginCell().storeBuffer(b).endCell();

// ------------------------------------------------------------------ readers
async function getRecords(item: Address) {
  const r = await s.bc.runGetMethod(item, 'get_records', []);
  return { count: r.stackReader.readNumber(), dict: r.stackReader.readCellOpt() };
}
async function nftOwner(item: Address): Promise<Address | null> {
  const r = await s.bc.runGetMethod(item, 'get_nft_data', []);
  r.stackReader.readNumber(); r.stackReader.readBigNumber(); r.stackReader.readAddress();
  return r.stackReader.readAddressOpt();
}
async function nameRecord(item: Address) {
  const r = await s.bc.runGetMethod(item, 'get_name_record', []);
  return { expiresAt: r.stackReader.readNumber(), reserved: r.stackReader.readBoolean(),
           inGrace: r.stackReader.readBoolean() };
}
async function resolveAt(addr: Address, sub: Cell, category: bigint) {
  try {
    const r = await s.bc.runGetMethod(addr, 'dnsresolve', [
      { type: 'slice', cell: sub } as any, { type: 'int', value: category } as any]);
    if (r.exitCode !== 0) return { bits: -1, cell: null as Cell | null, exit: r.exitCode };
    return { bits: r.stackReader.readNumber(), cell: r.stackReader.readCellOpt(), exit: 0 };
  } catch (e: any) {
    const m = /exit_code: (-?\d+)/.exec(String(e?.message ?? ''));
    return { bits: -1, cell: null as Cell | null, exit: m ? Number(m[1]) : NaN };
  }
}
async function dataOf(addr: Address): Promise<Cell | null> {
  const acct = await s.bc.getContract(addr);
  return ((acct.account?.account?.storage?.state as any)?.state?.data as Cell) ?? null;
}

// ------------------------------------------------------------------ senders
const setRec = (from: SandboxContract<TreasuryContract>, item: Address, rec: Cell | null,
                category = CATEGORY_WALLET, value = '0.15') =>
  from.send({ to: item, value: GRAM(value), body: itemSetRecordBody({ category, record: rec }) });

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

/** admin -> collection Mint (full control of expiresAt / isReserved).
 *  NOTE (R13X-2): an admin-origin Mint is stamped `syncNonce: 0` whatever the
 *  caller asks for, and since R17-3 a nonce-0 item cannot be TRANSFERRED (423).
 *  Use `minterMint` for any fixture that goes on to sell the item. */
async function adminMint(p: { nameHash: bigint; owner: Address; expiresAt: number;
                              isReserved?: boolean; emojiCount?: number }) {
  const r = await s.admin.send({ to: s.collection, value: GRAM('1'), body: mintBody({
    nameHash: p.nameHash, owner: p.owner, expiresAt: p.expiresAt,
    isReserved: p.isReserved ?? false, emojiCount: p.emojiCount ?? 2, syncNonce: 1,
    individualContent: uriSuffixCell('x') }) });
  return { r, item: s.itemAddr(p.nameHash) };
}

/** minter -> collection Mint. The nonce the caller asks for is the nonce that
 *  lands, so the item is a normal, sellable issuance. */
async function minterMint(p: { nameHash: bigint; owner: Address; expiresAt: number;
                               isReserved?: boolean; emojiCount?: number; syncNonce?: number }) {
  const r = await s.bc.sendMessage(internal({
    from: s.registrar, to: s.collection, value: GRAM('1'), bounce: true,
    body: mintBody({
      nameHash: p.nameHash, owner: p.owner, expiresAt: p.expiresAt,
      isReserved: p.isReserved ?? false, emojiCount: p.emojiCount ?? 2,
      syncNonce: p.syncNonce ?? 1, individualContent: uriSuffixCell('x') }) }));
  return { r, item: s.itemAddr(p.nameHash) };
}

/** minter -> collection UpdateExpiryReq. R17-8 removed the ADMIN arm entirely
 *  (402 ERR_NOT_MINTER), so any probe that wants to reach the ITEM's own expiry
 *  guards has to come from here. */
async function minterUpdateExpiry(nameHash: bigint, newExpiresAt: number, value = GRAM('0.5')) {
  return s.bc.sendMessage(internal({
    from: s.registrar, to: s.collection, value, bounce: true,
    body: updateExpiryBody({ nameHash, newExpiresAt }) }));
}

/** transfer body with a hand-written newOwner address slice */
function rawTransfer(writeOwner: (b: Builder) => void, fwd = 0n): Cell {
  const b = beginCell().storeUint(Op.transfer, 32).storeUint(0n, 64);
  writeOwner(b);
  b.storeAddress(null).storeBit(false).storeCoins(fwd).storeBit(false);
  return b.endCell();
}
const hashOf = (a: Address) => BigInt('0x' + a.hash.toString('hex'));
/** the first `depth` bits of an address hash, as an integer (for a same-account anycast) */
function prefixBits(a: Address, depth: number): bigint {
  return hashOf(a) >> BigInt(256 - depth);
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
describe('A · R12-3 — is the opcode move actually a wall?', () => {
  it('A1 the OLD resolver body (0xd4255c7a) at the item fails loudly and changes nothing', async () => {
    const { item, nameHash } = await register(alice, '🚀🌙', 2);
    const before = await getRecords(item);
    const legacy = setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                                   record: walletRecordCell(alice.address) });
    const before2 = (await s.bc.getContract(alice.address)).balance;
    const r = await alice.send({ to: item, value: GRAM('0.2'), body: legacy });
    const exit = computeExit(r, item);
    const reason = exitOrRefusal(r, item);
    console.log(`[A1] legacy 0xd4255c7a body at the item -> compute exit ${exit}, reason ${reason}`);
    // R17-34 / R18. WAS `toBe(0xffff)` — the Tolk default unknown-opcode THROW.
    //
    // R13X-6 converted the registrar's unknown-op arm to a refund because a throw
    // CONFISCATES from a wallet that strips the bounce flag (R8-12, measured on
    // OpenMask). It converted only the registrar. The item is the contract a
    // HOLDER'S OWN WALLET talks to — precisely the population R8-12 was written
    // for — so the item and the collection now refund with ERR_UNKNOWN_OP (465)
    // too.
    //
    // The test's claim is unchanged and is still the point of A1: a legacy
    // resolver body at the item must FAIL LOUDLY and change nothing. What moved is
    // that "loudly" now also means "and gives the money back".
    expect(reason, 'must be a loud refusal, not silent acceptance').toBe(ERR_UNKNOWN_OP);
    expect(exit, 'refund-and-stop, so the compute phase exits 0').toBe(0);
    const spent = before2 - (await s.bc.getContract(alice.address)).balance;
    expect(spent, 'R17-34: the misdirected 0.2 GRAM comes home').toBeLessThan(GRAM('0.02'));
    const after = await getRecords(item);
    expect(after.count).toBe(before.count);
    expect(after.dict).toBeNull();
  });

  it('A2 0x7e5a9c02 at every OTHER contract — all three now refuse, and the registrar gives the money back', async () => {
    // THIS TEST ORIGINALLY REPRODUCED THE FINDING. Measured before R13X-6, at
    // 0.3 GRAM: collection 0xffff, resolver 0xffff, and the REGISTRAR exit 0 with
    // the whole 0.3 kept — its `else => return` treated ANY unknown opcode as a
    // top-up, so a misdirected record write was accepted silently at the one
    // address every front end already has configured. Exactly the silent-success
    // class R12-3 exists to remove. Kept, inverted, as the regression pin.
    //
    // R13X-6 refunds instead of throwing (a throw would confiscate from a
    // bounce-stripped wallet, which is what R8-12 spent a whole round removing),
    // so the registrar answers 465 = ERR_UNKNOWN_OP through the RejectedRefund
    // body and returns the value.
    const body = itemSetRecordBody({ category: CATEGORY_WALLET,
                                     record: walletRecordCell(alice.address) });
    const got: Record<string, number | undefined> = {};
    const kept: Record<string, bigint> = {};
    for (const [nm, addr] of [['collection', s.collection], ['registrar', s.registrar],
                              ['resolver', s.resolver]] as const) {
      const before = (await s.bc.getContract(addr)).balance;
      const r = await alice.send({ to: addr, value: GRAM('0.3'), body });
      got[nm] = exitOrRefusal(r, addr);
      const after = (await s.bc.getContract(addr)).balance;
      kept[nm] = after - before;
      console.log(`[A2] item SetRecord body at the ${nm} -> exit ${got[nm]}, ` +
                  `balance ${after > before ? '+' : ''}${after - before}`);
    }
    // R17-34 / R18: R13X-6 converted only the REGISTRAR; the collection still
    // threw 0xffff and therefore still confiscated from a bounce-stripping
    // wallet. It now refunds with the same ERR_UNKNOWN_OP.
    //
    // R23-3 FINISHED THE SWEEP, so the resolver row moved with it. This pin used
    // to read `expect(got.resolver).toBe(0xffff)` with the note "the RESOLVER was
    // not in this round's scope and still throws — recorded, not asserted away".
    // It was the last live `throw 0xffff` in all four contracts, and it had the
    // same two defects the other three were fixed for: real wallets strip the
    // bounce flag, so the throw KEPT the money (measured: 999,865,799 of
    // 1,000,000,000 nanoton on an unknown op), and op 0 — the wallet
    // text-comment convention every "send with a comment" produces — was refused
    // instead of taken as a top-up. All three now answer identically.
    expect(got.collection, 'R17-34: the collection must refuse it with ERR_UNKNOWN_OP')
      .toBe(ERR_UNKNOWN_OP);
    expect(got.resolver, 'R23-3: the resolver refuses it the same way, not by throwing')
      .toBe(ERR_UNKNOWN_OP);
    expect(got.registrar, 'R13X-6: the registrar must refuse it too, with ERR_UNKNOWN_OP')
      .toBe(ERR_UNKNOWN_OP);
    // and the value goes home rather than being pocketed: what these retain
    // is a gas fee, not the 0.3 they used to keep in full.
    expect(kept.registrar, 'R13X-6: the misdirected payment must be refunded')
      .toBeLessThan(GRAM('0.01'));
    expect(kept.collection, 'R17-34: the collection must refund it too')
      .toBeLessThan(GRAM('0.01'));
    expect(kept.resolver, 'R23-3: and so must the resolver — this is what the throw kept')
      .toBeLessThan(GRAM('0.01'));
  });

  // R23-3 REWORDED THIS TEST. "Fails loudly" used to mean "throws": the assertion
  // was `computeExit(...).not.toBe(0)`, which the resolver satisfied with
  // `throw 0xffff` — and a throw is silent AND confiscating for a bounce-stripping
  // wallet, which is the opposite of loud. The refusal is now an explicit
  // RejectedRefund carrying ERR_UNKNOWN_OP, so the compute phase is exit 0 and the
  // refusal is in the reply. Same property, asserted where it now lives, plus the
  // two things that actually matter to the sender: the write did NOT happen and
  // the money came back.
  it('A3 the item body aimed at the LEGACY resolver is refused and refunded', async () => {
    const before = (await s.bc.getContract(s.resolver)).balance;
    const r = await alice.send({ to: s.resolver, value: GRAM('0.3'),
      body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
    const kept = (await s.bc.getContract(s.resolver)).balance - before;
    console.log(`[A3] 0x7e5a9c02 at the resolver -> refusal ${exitOrRefusal(r, s.resolver)}, kept ${kept}`);
    expect(exitOrRefusal(r, s.resolver), 'refused, never silently accepted').toBe(ERR_UNKNOWN_OP);
    expect(exitOrRefusal(r, s.resolver)).not.toBe(0);
    expect(kept, 'and the misdirected payment goes home').toBeLessThan(GRAM('0.01'));
  });

  // R23-3 sibling pin: op 0 is the wallet TEXT-COMMENT convention, so it is a
  // top-up rather than an unknown op. It used to throw, which lost an operator's
  // whole rent top-up with no diagnostic — the same class as the confiscation
  // above, on the one message ordinary users are most likely to send.
  it('A3b op 0 (a wallet text comment) is a TOP-UP at the resolver, not a refusal', async () => {
    const before = (await s.bc.getContract(s.resolver)).balance;
    const r = await alice.send({ to: s.resolver, value: GRAM('1'),
      body: beginCell().storeUint(0, 32).storeStringTail('rent top-up').endCell() });
    const kept = (await s.bc.getContract(s.resolver)).balance - before;
    console.log(`[A3b] op-0 comment at the resolver -> exit ${computeExit(r, s.resolver)}, kept ${kept}`);
    expect(computeExit(r, s.resolver)).toBe(0);
    expect(exitOrRefusal(r, s.resolver), 'no rejection is emitted').toBe(0);
    expect(kept, 'the top-up is kept, not bounced back').toBeGreaterThan(GRAM('0.9'));
  });

  // ---- R12-3-GAP -------------------------------------------------------------
  // A4/A4b/A5/A6 originally REPRODUCED the residual hole and are kept, inverted,
  // as its regression pins.
  //
  // R12-3 changed the opcode so the resolver's body would fail loudly. That closed
  // *old opcode + old shape*. It did NOT close *new opcode + old shape* — and
  // changing one opcode constant while keeping the builder is the obvious (wrong)
  // response to a rejected message, so the half-migrated front end R12-3 was
  // written to protect landed right back on exit 0.
  //
  // The fix is a shape check, not another opcode: the body is exactly
  // op(32) + queryId(64) + category(256) + Maybe(1) = 353 bits. Tolk's `lazy`
  // parsing never asserts full consumption, so anything else must be measured.
  //
  // R31-1 CHANGED HOW THAT REFUSAL IS SIGNALLED, NOT WHETHER IT HAPPENS. The
  // guard used to be `assert (…== 353) throw ERR_BAD_RECORD_BODY`, i.e. COMPUTE
  // EXIT 418 with the attachment kept on a bounce-stripping wallet; it is now
  // `rejectAndRefund(sender, ERR_BAD_RECORD_BODY); return;`, i.e. compute exit 0,
  // refusal reason 418 in the RejectedRefund body, and the value handed back.
  // Same event, same code, better value semantics — R8-12's whole argument.
  //
  // So the four pins below read the code with `exitOrRefusal`, which answers
  // "what was this refused with" independently of the mechanism, exactly as
  // its docstring in tests/_fixture.ts prescribes. Reading them with `exitOf`
  // would now measure 0 and assert nothing. `exitOf` is kept for A6b, which
  // asserts a genuine SUCCESS.
  it('A4 R12-3-GAP: the NEW opcode with the OLD field order is REFUSED (418)', async () => {
    // A front end that updates the opcode constant but keeps the resolver's
    // builder (labelHash:256 then category:256). 609 bits, not 353.
    const { item, nameHash } = await register(alice, '🎨🎭', 2);
    const record = walletRecordCell(alice.address);
    const halfMigrated = beginCell()
      .storeUint(Op.setRecord, 32)          // NEW opcode
      .storeUint(0n, 64)
      .storeUint(nameHash, 256)             // OLD extra field the item does not expect
      .storeUint(CATEGORY_WALLET, 256)
      .storeBit(true).storeRef(record)
      .endCell();
    const r = await alice.send({ to: item, value: GRAM('0.2'), body: halfMigrated });
    const exit = exitOrRefusal(r, item);
    const rec = await getRecords(item);
    const wallet = await resolveAt(item, subOf(Z), CATEGORY_WALLET);
    const wrongSlot = await resolveAt(item, subOf(Z), nameHash);
    console.log(`[A4] new-op/old-shape -> exit ${exit}, recordCount ${rec.count}, ` +
                `wallet category ${wallet.cell ? 'SET' : 'EMPTY'}, ` +
                `category==labelHash ${wrongSlot.cell ? 'SET' : 'EMPTY'}`);
    // BEFORE the fix this measured: exit 0, recordCount 1, wallet EMPTY, a slot
    // burned under labelHash. Now it fails on the first attempt and stores nothing.
    // Post-R31-1 the same 418 arrives as a RejectedRefund rather than a throw.
    expect(exit, 'R12-3-GAP: wrong body length must be refused').toBe(418);
    expect(rec.count, 'no slot burned').toBe(0);
    expect(wallet.cell).toBeNull();
    expect(wrongSlot.cell, 'nothing landed under labelHash either').toBeNull();
  });

  it('A4b …including the silent-no-op variant (top-bit-0 category), also 418',
     async () => {
    // sha256("storage") starts with 0x49 — top bit 0 — so the OLD behaviour read
    // the `record` Maybe flag as 0 and took the DELETE branch: exit 0, nothing
    // stored, nothing deleted, no record anywhere, and the UI reporting success.
    // The length assert precedes any field interpretation, so this is now the
    // same loud failure as A4 rather than a quieter one.
    const CATEGORY_STORAGE = BigInt(
      '0x49a25f9feefaffecad0fcd30c50dc9331cff8b55ece53def6285c09e17e6f5d7');
    const { item, nameHash } = await register(alice, '⭐🌟', 2);
    const body = beginCell().storeUint(Op.setRecord, 32).storeUint(0n, 64)
      .storeUint(nameHash, 256).storeUint(CATEGORY_STORAGE, 256)
      .storeBit(true).storeRef(walletRecordCell(alice.address)).endCell();
    const r = await alice.send({ to: item, value: GRAM('0.2'), body });
    const rec = await getRecords(item);
    console.log(`[A4b] top-bit-0 category -> refusal ${exitOrRefusal(r, item)}, ` +
                `recordCount ${rec.count}, dict ${rec.dict}`);
    expect(exitOrRefusal(r, item)).toBe(418);
    expect(rec.count).toBe(0);
    expect(rec.dict).toBeNull();
  });

  it('A5 …so mis-writes can no longer exhaust the per-name cap', async () => {
    const { item } = await register(alice, '🌊🐋', 2);
    for (let i = 0; i < 8; i++) {
      const body = beginCell().storeUint(Op.setRecord, 32).storeUint(0n, 64)
        .storeUint(BigInt(1000 + i), 256)                       // was read as the category
        .storeUint(CATEGORY_WALLET, 256)                        // was ignored trailing bits
        .storeBit(true).storeRef(walletRecordCell(alice.address)).endCell();
      expect(exitOrRefusal(await alice.send({ to: item, value: GRAM('0.2'), body }), item)).toBe(418);
    }
    // BEFORE the fix all eight were accepted (exit 0), count reached 8, and the
    // holder's first CORRECT write then failed 407 on a name with no usable record.
    expect((await getRecords(item)).count, 'no slots consumed').toBe(0);
    const good = await setRec(alice, item, walletRecordCell(alice.address));
    console.log(`[A5] correct write after 8 refused mis-writes -> exit ${computeExit(good, item)}`);
    expect(computeExit(good, item)).toBe(0);
    expect((await resolveAt(item, subOf(Z), CATEGORY_WALLET)).cell).not.toBeNull();
  });

  it('A6 a SetRecord body with trailing junk is REFUSED (lazy does not assert consumption — the length guard does)', async () => {
    const { item } = await register(alice, '🔥🐍', 2);
    const body = beginCell().storeUint(Op.setRecord, 32).storeUint(0n, 64)
      .storeUint(CATEGORY_WALLET, 256).storeBit(true).storeRef(walletRecordCell(alice.address))
      .storeUint(0xdeadbeef, 32).endCell();
    const r = await alice.send({ to: item, value: GRAM('0.2'), body });
    console.log(`[A6] SetRecord + 32 trailing bits -> refusal ${exitOrRefusal(r, item)} ` +
                `(compute exit ${computeExit(r, item)})`);
    expect(exitOrRefusal(r, item)).toBe(418);
    // R31-1: and it is a REFUND now, not a confiscation — the compute phase
    // succeeds and the reason travels in the RejectedRefund body.
    expect(computeExit(r, item), 'R31-1: refuse-and-refund, not throw').toBe(0);
    expect((await getRecords(item)).count).toBe(0);
  });

  it('A6b the EXACT 353-bit body is still accepted, both write and delete', async () => {
    // The counterweight to A4/A6: the assert must not have made the legitimate
    // shape unreachable. Both arms of `record: cell?` are exactly 353 bits.
    const { item } = await register(alice, '🦊🍇', 2);
    const write = await alice.send({ to: item, value: GRAM('0.2'),
      body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
    expect(computeExit(write, item)).toBe(0);
    expect((await getRecords(item)).count).toBe(1);
    const del = await alice.send({ to: item, value: GRAM('0.2'),
      body: itemSetRecordBody({ category: CATEGORY_WALLET, record: null }) });
    console.log(`[A6b] write -> ${computeExit(write, item)}, delete -> ${computeExit(del, item)}`);
    expect(computeExit(del, item)).toBe(0);
    expect((await getRecords(item)).count).toBe(0);
  });

  it('A7 no other item opcode can be parsed as a SetRecord (all 32-bit, all distinct)', async () => {
    const { item } = await register(alice, '⭐🌟', 2);
    const ops = [Op.transfer, Op.getStaticData, Op.initOrReassign, Op.updateExpiry, 0x7e5a9c01];
    for (const op of ops) {
      const body = beginCell().storeUint(op, 32).storeUint(0n, 64)
        .storeUint(CATEGORY_WALLET, 256).storeBit(true)
        .storeRef(walletRecordCell(mallory.address)).endCell();
      await mallory.send({ to: item, value: GRAM('0.3'), body });
      const rec = await getRecords(item);
      expect(rec.count, `op 0x${op.toString(16)} must never write a record`).toBe(0);
    }
  });
});

// ===========================================================================
describe('B · R12-4 — exit codes: no new collision', () => {
  it('B1 every item refusal is a distinct code, and 416/417 have exactly one trigger', async () => {
    const seen: Record<string, number | undefined> = {};

    // 405 NOT_INIT — SetRecord on a deployed-but-unminted item
    const bareIdx = 0xbeefn;
    const bare = itemAddress(ITEM_CODE(), bareIdx, s.collection);
    await s.bc.sendMessage(internal({ from: alice.address, to: bare, value: GRAM('1'),
      body: beginCell().endCell(),
      stateInit: { code: ITEM_CODE(), data: itemInitStateCell(bareIdx, s.collection) } }));
    seen.notInit = computeExit(await setRec(alice, bare, walletRecordCell(alice.address)), bare);

    const { item } = await register(alice, '🚀🌙', 2);
    // 401 NOT_OWNER — a stranger writing
    seen.notOwnerWrite = computeExit(await setRec(mallory, item, walletRecordCell(mallory.address)), item);
    // 417 BAD_CATEGORY — category 0
    seen.badCategory = computeExit(await setRec(alice, item, walletRecordCell(alice.address), 0n), item);
    // 416 RECORD_TOO_BIG — a 5-cell chain
    // R23-9: the root cell now needs MIN_RECORD_BITS (16) or the new FLOOR fires
    // first, which would have made this row measure the wrong guard. Widened to 16
    // so `tooBig` is still the 5-cells-over-4 refusal it is named for.
    let deep = beginCell().storeUint(1, 16).endCell();
    for (let i = 0; i < 4; i++) deep = beginCell().storeUint(i, 16).storeRef(deep).endCell();
    seen.tooBig = computeExit(await setRec(alice, item, deep, 77n), item);
    // 480 RECORD_TOO_SMALL — R23-9's new floor, and a new row in this table. A
    // value shorter than a 16-bit TEP-81 constructor tag cannot be any DNSRecord
    // arm, and storing one made the name's WHOLE record set unparseable for a
    // strict reader (HTTP 500 rather than 404, undoable only by the owner). It
    // takes a fresh number, so the injectivity assertions below cover it too.
    seen.tooSmall = computeExit(await setRec(alice, item, beginCell().endCell(), 78n), item);
    // 407 TOO_MANY_RECORDS
    for (let i = 0; i < 8; i++)
      expect(computeExit(await setRec(alice, item, walletRecordCell(alice.address),
                                      BigInt(500 + i)), item)).toBe(0);
    seen.tooMany = computeExit(await setRec(alice, item, walletRecordCell(alice.address), 999n), item);
    // 402 NOT_COLLECTION — a forged InitOrReassign
    seen.notCollection = computeExit(await mallory.send({ to: item, value: GRAM('0.3'),
      body: initOrReassignBody({ owner: mallory.address, expiresAt: 2000000000,
                                 individualContent: uriSuffixCell('x') }) }), item);
    // 412 INSUFFICIENT_VALUE — a transfer with too little gas
    // R20-1: the transfer floor is 0.04 now (NOTIFY_VALUE 0.02 +
    // MIN_TRANSFER_GAS 0.02, down from 0.16 + 0.05) so a stock wallet's 0.05
    // clears it. 0.03 is what under-funding looks like today.
    seen.insufficient = computeExit(await alice.send({ to: item, value: GRAM('0.03'),
      body: transferBody({ newOwner: bob.address }) }), item);
    // 333 BAD_WORKCHAIN — masterchain destination
    seen.badWorkchain = computeExit(await alice.send({ to: item, value: GRAM('0.6'),
      body: transferBody({ newOwner: new Address(-1, bob.address.hash) }) }), item);
    // 401 NOT_OWNER — a stranger transferring
    seen.notOwnerXfer = computeExit(await mallory.send({ to: item, value: GRAM('0.6'),
      body: transferBody({ newOwner: mallory.address }) }), item);
    // 403 RESERVED — transfer of a reserved single
    const rsv = (await adminMint({ nameHash: 0xf00dn, owner: alice.address,
                                   expiresAt: 0, isReserved: true })).item;
    seen.reserved = computeExit(await alice.send({ to: rsv, value: GRAM('0.6'),
      body: transferBody({ newOwner: bob.address }) }), rsv);
    // 414 EXPIRY_NOT_EXTEND — the never-expires sentinel.
    // R17-8 / R18-C1: sent from the MINTER. The collection admin can no longer
    // relay a term write at all (402), so an admin send never reaches the item
    // and this row silently measured `undefined` instead of the item's own guard.
    seen.notExtend = computeExit(await minterUpdateExpiry(0xf00dn, 1900000000), rsv);
    // …and the arm that used to carry it is refused at the COLLECTION. Kept out
    // of `seen`, which is this ITEM's code space and is asserted to be injective.
    const adminTermArm = computeExit(await s.admin.send({ to: s.collection, value: GRAM('0.5'),
      body: updateExpiryBody({ nameHash: 0xf00dn, newExpiresAt: 1900000000 }) }), s.collection);
    // 406 NAME_EXPIRED_REC + 410 EXPIRED — past grace
    const { item: lap } = await register(bob, '🍀🎲', 2);
    const term = (await nameRecord(lap)).expiresAt;
    s.bc.now = term + GRACE + 1;
    seen.expiredWrite = computeExit(await setRec(bob, lap, walletRecordCell(bob.address)), lap);
    seen.expiredXfer = computeExit(await bob.send({ to: lap, value: GRAM('0.6'),
      body: transferBody({ newOwner: alice.address }) }), lap);

    console.log('[B1] measured exit codes:', JSON.stringify(seen));
    expect(seen.notInit).toBe(405);
    expect(seen.notOwnerWrite).toBe(401);
    expect(seen.notOwnerXfer).toBe(401);
    expect(seen.badCategory).toBe(417);
    expect(seen.tooBig).toBe(416);
    expect(seen.tooSmall, 'R23-9: the record floor has its own code').toBe(480);
    expect(seen.tooMany).toBe(407);
    expect(seen.notCollection).toBe(402);
    expect(seen.insufficient).toBe(412);
    expect(seen.badWorkchain).toBe(333);
    expect(seen.reserved).toBe(403);
    expect(seen.notExtend).toBe(414);
    expect(adminTermArm, 'R17-8: the collection admin cannot write a term').toBe(402);
    expect(seen.expiredWrite).toBe(406);
    expect(seen.expiredXfer).toBe(410);

    // 416 and 417 are produced by NOTHING else in this contract
    const others = Object.entries(seen).filter(([k]) => k !== 'tooBig' && k !== 'badCategory');
    for (const [k, v] of others) expect([416, 417], `${k} reused a new code`).not.toContain(v);
    // no two DISTINCT conditions share a code, except the two deliberate 401s
    const codes = Object.entries(seen).filter(([k]) => k !== 'notOwnerXfer').map(([, v]) => v);
    expect(new Set(codes).size, 'duplicate exit codes').toBe(codes.length);
  });
});

// ===========================================================================
describe('C · R12-5 — category 0', () => {
  it('C1 category 0 is refused for WRITE and for DELETE; every other category works', async () => {
    const { item } = await register(alice, '🚀🌙', 2);
    expect(computeExit(await setRec(alice, item, walletRecordCell(alice.address), 0n), item)).toBe(417);
    expect(computeExit(await setRec(alice, item, null, 0n), item), 'delete of cat 0').toBe(417);
    for (const c of [1n, 2n, CATEGORY_WALLET, (1n << 255n), (1n << 256n) - 1n])
      expect(computeExit(await setRec(alice, item, walletRecordCell(alice.address), c), item),
             `category ${c}`).toBe(0);
    expect((await getRecords(item)).count).toBe(5);
  });

  it('C2 dnsresolve category 0 still returns the WHOLE dict, and it is the live dict', async () => {
    const { item } = await register(alice, '🎨🎭', 2);
    const empty = await resolveAt(item, subOf(Z), 0n);
    console.log(`[C2] no records: bits ${empty.bits}, dict ${empty.cell ? 'present' : 'null'}`);
    expect(empty.bits).toBe(8);
    expect(empty.cell).toBeNull();

    await setRec(alice, item, walletRecordCell(alice.address));
    const whole = await resolveAt(item, subOf(Z), 0n);
    const one = await resolveAt(item, subOf(Z), CATEGORY_WALLET);
    const live = (await getRecords(item)).dict;
    expect(whole.bits).toBe(8);
    expect(whole.cell!.hash().toString('hex'), 'category 0 == storage.records')
      .toBe(live!.hash().toString('hex'));
    expect(parseWalletRecord(one.cell!).toString()).toBe(alice.address.toString());
  });

  it('C3 the 417 guard cannot mask a legitimate refusal (owner check runs first)', async () => {
    const { item } = await register(alice, '🌊🐋', 2);
    // a stranger writing category 0 gets 401, not 417 — no oracle for ownership
    expect(computeExit(await setRec(mallory, item, walletRecordCell(mallory.address), 0n), item)).toBe(401);
    // a LAPSED owner writing category 0 gets 417, not 406 — order note, not a hole
    const term = (await nameRecord(item)).expiresAt;
    s.bc.now = term + GRACE + 1;
    const e = computeExit(await setRec(alice, item, walletRecordCell(alice.address), 0n), item);
    console.log(`[C3] lapsed owner + category 0 -> exit ${e} (417 wins over 406)`);
    expect([406, 417]).toContain(e);
  });
});

// ===========================================================================
describe('D · R12-2 — is `msg.newOwner != owner` a true value comparison?', () => {
  it('D1 every non-canonical encoding of the SAME account is REJECTED (refund 468)', async () => {
    // `!=` on address compiles to SDEQ (raw slice bits). That is only a correct
    // value comparison if a non-canonical encoding can never enter. Prove it:
    // build encodings that REWRITESTDADDR/REWRITEVARADDR would map back to bob.
    //
    // R21-2 CHANGED THE MECHANISM, NOT THE PROPERTY. These seven encodings used to
    // be rejected by LDSTDADDR underflowing at load — exit 9, and on a
    // non-bounceable send the item KEPT the sender's value. `AskTransfer` now has a
    // shape guard in front of the eager load, so the same seven are refused at exit
    // 0 with `468 ERR_BAD_BODY` in a RejectedRefund and the value handed back.
    // `exitOrRefusal` is the R10-1 idiom for exactly this: assert WHAT was refused,
    // not HOW the contract signalled it. The three state assertions below — owner
    // unchanged, records not wiped, nothing accepted — are the security property,
    // and they are unchanged.
    const cases: [string, (b: Builder) => void][] = [
      ['anycast depth=1  (same account)', (b) => b.storeUint(0b10, 2).storeBit(true)
        .storeUint(1, 5).storeUint(prefixBits(bob.address, 1), 1)
        .storeInt(0, 8).storeUint(hashOf(bob.address), 256)],
      ['anycast depth=8  (same account)', (b) => b.storeUint(0b10, 2).storeBit(true)
        .storeUint(8, 5).storeUint(prefixBits(bob.address, 8), 8)
        .storeInt(0, 8).storeUint(hashOf(bob.address), 256)],
      ['anycast depth=30 (same account)', (b) => b.storeUint(0b10, 2).storeBit(true)
        .storeUint(30, 5).storeUint(prefixBits(bob.address, 30), 30)
        .storeInt(0, 8).storeUint(hashOf(bob.address), 256)],
      ['anycast depth=8  (DIFFERENT account)', (b) => b.storeUint(0b10, 2).storeBit(true)
        .storeUint(8, 5).storeUint(0xab, 8)
        .storeInt(0, 8).storeUint(hashOf(bob.address), 256)],
      ['addr_var 256 wc=0 (same account)', (b) => b.storeUint(0b11, 2).storeBit(false)
        .storeUint(256, 9).storeInt(0, 32).storeUint(hashOf(bob.address), 256)],
      ['addr_none', (b) => b.storeUint(0, 2)],
      ['addr_extern', (b) => b.storeUint(0b01, 2).storeUint(256, 9).storeUint(hashOf(bob.address), 256)],
    ];
    const names = ['🚀🌙', '🎨🎭', '🌊🐋', '🔥🐍', '⭐🌟', '🍀🎲', '🐙🦑'];
    for (let i = 0; i < cases.length; i++) {
      const [nm, w] = cases[i];
      const { item, exit: regExit } = await register(alice, names[i], 2);
      expect(regExit, `registration of ${names[i]}`).toBe(0);
      expect(computeExit(await setRec(alice, item, walletRecordCell(alice.address)), item)).toBe(0);
      const r = await alice.send({ to: item, value: GRAM('0.6'), body: rawTransfer(w) });
      const exit = computeExit(r, item);
      const refusal = exitOrRefusal(r, item);
      console.log(`[D1] newOwner = ${nm} -> exit ${exit}, refusal ${refusal}`);
      expect(refusal, `${nm} must not be accepted into storage.owner`).toBe(468);
      expect((await getRecords(item)).count, `${nm} must not wipe`).toBe(1);
      expect((await nftOwner(item))!.toString()).toBe(alice.address.toString());
    }
  });

  it('D2 the only accepted encoding is canonical addr_std wc=0, so bits-equal == account-equal',
     async () => {
    const { item } = await register(alice, '🚀🌙', 2);
    // canonical, workchain 0 -> accepted
    const ok = await alice.send({ to: item, value: GRAM('0.6'),
      body: transferBody({ newOwner: bob.address }) });
    expect(computeExit(ok, item)).toBe(0);
    const stored = (await dataOf(item))!;
    // the owner slice in storage is exactly 267 bits of addr_std$10 + wc0 + hash
    const sl = stored.beginParse();
    sl.loadUintBig(256); sl.loadAddress();          // index, collection
    const ownerAddr = sl.loadAddress();
    console.log(`[D2] storage.owner = ${ownerAddr.toString()} (wc ${ownerAddr.workChain})`);
    expect(ownerAddr.workChain).toBe(0);
    expect(ownerAddr.toString()).toBe(bob.address.toString());
  });

  it('D3 a REAL sale wipes; a SELF-transfer preserves; funds never route to the seller', async () => {
    const { item } = await register(alice, '🎨🎭', 2);
    await setRec(alice, item, walletRecordCell(alice.address));
    expect(parseWalletRecord((await resolveAt(item, subOf(Z), CATEGORY_WALLET)).cell!).toString())
      .toBe(alice.address.toString());

    // self-transfer: byte-identical newOwner
    const self = await alice.send({ to: item, value: GRAM('0.6'),
      body: transferBody({ newOwner: alice.address, responseDestination: alice.address }) });
    expect(computeExit(self, item)).toBe(0);
    expect((await getRecords(item)).count, 'self-transfer must preserve').toBe(1);

    // real sale
    const sale = await alice.send({ to: item, value: GRAM('0.6'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    expect(computeExit(sale, item)).toBe(0);
    expect((await getRecords(item)).count, 'a sale must wipe').toBe(0);
    expect((await nftOwner(item))!.toString()).toBe(bob.address.toString());
    const after = await resolveAt(item, subOf(Z), CATEGORY_WALLET);
    console.log(`[D3] after sale: bits ${after.bits}, record ${after.cell ? 'PRESENT' : 'null'}`);
    expect(after.cell, 'a SOLD name must never resolve to the seller').toBeNull();
  });

  it('D4 escrow round-trip A->M->A wipes at the first hop (conservative, as documented)', async () => {
    const { item } = await register(alice, '🌊🐋', 2);
    await setRec(alice, item, walletRecordCell(alice.address));
    await alice.send({ to: item, value: GRAM('0.6'), body: transferBody({ newOwner: mallory.address }) });
    expect((await getRecords(item)).count).toBe(0);
    await mallory.send({ to: item, value: GRAM('0.6'), body: transferBody({ newOwner: alice.address }) });
    expect((await getRecords(item)).count).toBe(0);
    expect((await nftOwner(item))!.toString()).toBe(alice.address.toString());
  });

  it('D6 the OTHER writer of storage.owner (Mint) has no workchain guard — but `!=` still holds',
     async () => {
    // R17-3 / R18-I4. FIXTURE RE-POINTED, PROPERTY UNCHANGED.
    //
    // This built its item with an ADMIN `Mint`, which R13X-2 stamps `syncNonce:
    // 0`, and then TRANSFERRED it. A nonce-0 item is now non-transferable (423
    // ERR_NOT_IN_SYNC): its transfer relay is silently dropped at the registrar
    // and `AdoptItem` then pushes the registry's stale owner back down, so the
    // seller could take payment and reclaim the NFT for 0.25 GRAM.
    //
    // D6 is about `Mint`'s missing WORKCHAIN guard, not about nonces, so the mint
    // moves to the minter door — which is the door a real issuance uses and which
    // has the same absent workchain guard. The nonce-0 refusal is pinned on its
    // own at the end of this test rather than being allowed to swallow D6.
    const mc = new Address(-1, bob.address.hash);
    const { item } = await minterMint({ nameHash: 0xdadn, owner: mc, expiresAt: 1900000000 });
    const owner = await nftOwner(item);
    console.log(`[D6] minted owner workchain = ${owner?.workChain} (AskTransfer refuses wc != 0 ` +
                `with 333, Mint does not)`);
    expect(owner!.workChain).toBe(-1);
    // that masterchain owner can still write and still transfer OUT to basechain
    expect(computeExit(await s.bc.sendMessage(internal({ from: mc, to: item, value: GRAM('0.2'),
      body: itemSetRecordBody({ category: CATEGORY_WALLET,
                               record: walletRecordCell(bob.address) }) })), item)).toBe(0);
    expect((await getRecords(item)).count).toBe(1);
    const t = await s.bc.sendMessage(internal({ from: mc, to: item, value: GRAM('0.6'),
      body: transferBody({ newOwner: alice.address }) }));
    expect(computeExit(t, item)).toBe(0);
    expect((await getRecords(item)).count, 'wc change is still a real owner change').toBe(0);
    // and a "self"-transfer to the SAME masterchain address is refused by 333,
    // so a wc=-1 owner can never take the no-wipe branch
    const self = await s.bc.sendMessage(internal({ from: mc, to: item, value: GRAM('0.6'),
      body: transferBody({ newOwner: mc }) }));
    console.log(`[D6] wc=-1 self-transfer -> exit ${computeExit(self, item)}`);

    // R17-3, pinned separately: the SAME mint through the ADMIN door produces a
    // nonce-0 item, and that item is refused a transfer with 423 — including the
    // masterchain-owner shape above, which would otherwise have been the cheapest
    // way to reach the drop-then-adopt reversal.
    const mc2 = new Address(-1, mallory.address.hash);
    const { item: item0 } = await adminMint({ nameHash: 0xdad0n, owner: mc2, expiresAt: 1900000000 });
    const tier0 = await s.bc.runGetMethod(item0, 'get_tier', []);
    tier0.stackReader.readBigNumber();
    expect(tier0.stackReader.readNumber(), 'R13X-2 stamps nonce 0 on the admin door').toBe(0);
    const t0 = await s.bc.sendMessage(internal({ from: mc2, to: item0, value: GRAM('0.6'),
      body: transferBody({ newOwner: alice.address }) }));
    expect(computeExit(t0, item0), 'R17-3: a nonce-0 item cannot be sold').toBe(423);
    expect((await nftOwner(item0))!.toString(), 'and the NFT did not move').toBe(mc2.toString());
  });

  it('D5 a transfer that THROWS never wipes (guards run before the write)', async () => {
    const { item } = await register(alice, '🔥🐍', 2);
    await setRec(alice, item, walletRecordCell(alice.address));
    for (const [nm, body, from] of [
      ['masterchain dest', transferBody({ newOwner: new Address(-1, bob.address.hash) }), alice],
      ['stranger', transferBody({ newOwner: mallory.address }), mallory],
    ] as const) {
      const r = await (from as any).send({ to: item, value: GRAM('0.6'), body });
      expect(computeExit(r, item), nm).not.toBe(0);
      expect((await getRecords(item)).count, nm).toBe(1);
    }
  });
});

// ===========================================================================
describe('E · R12-1 — UpdateExpiry wipes exactly when the term is dead', () => {
  it('E1 a renewal INSIDE grace (already expired) must NOT wipe — exact boundary', async () => {
    const { item, nameHash } = await register(alice, '🚀🌙', 2);
    await setRec(alice, item, walletRecordCell(alice.address));
    const term = (await nameRecord(item)).expiresAt;

    // last live second of grace
    s.bc.now = term + GRACE - 1;
    expect((await nameRecord(item)).inGrace).toBe(true);
    // R17-8 / R18-C1: the term relay is MINTER-ONLY now (the admin arm answers
    // 402 and never reaches the item), so the admin send that used to stand in
    // for a renewal would measure nothing at all. E1 is about the item's wipe
    // BOUNDARY, not about who may write a term — that is pinned in E3.
    const inGrace = await minterUpdateExpiry(nameHash, term + YEAR);
    expect(computeExit(inGrace, item)).toBe(0);
    const keep = await getRecords(item);
    console.log(`[E1] extend at expiry+GRACE-1 -> recordCount ${keep.count}`);
    expect(keep.count, 'a renewal inside grace must keep the records').toBe(1);
  });

  it('E2 the wipe fires at exactly expiry + GRACE, not one second earlier', async () => {
    const { item, nameHash } = await register(alice, '🎨🎭', 2);
    await setRec(alice, item, walletRecordCell(alice.address));
    const term = (await nameRecord(item)).expiresAt;
    s.bc.now = term + GRACE;                    // strict `<` => outside grace
    expect((await nameRecord(item)).inGrace).toBe(false);
    // R17-8 / R18-C1: minter, for the same reason as E1.
    const r = await minterUpdateExpiry(nameHash, term + 10 * YEAR);
    expect(computeExit(r, item)).toBe(0);
    const g = await getRecords(item);
    console.log(`[E2] extend at expiry+GRACE -> recordCount ${g.count}, dict ${g.dict}`);
    expect(g.count).toBe(0);
    expect(g.dict).toBeNull();
  });

  it('E3 an admin CANNOT wipe a LIVE holder — every newExpiresAt is refused or a no-op', async () => {
    // R17-8 / R18-C1 made this STRICTER, not weaker: every attempt below is now
    // refused at the collection with 402 before it can reach the item at all.
    // Deliberately left driving the ADMIN — that is the principal the test is
    // about.
    const { item, nameHash } = await register(alice, '🌊🐋', 2);
    await setRec(alice, item, walletRecordCell(alice.address));
    const term = (await nameRecord(item)).expiresAt;
    const attempts = [1, term - 1, term, term + 1, term + 10 * YEAR, 0xffffffff];
    for (const v of attempts) {
      const r = await s.admin.send({ to: s.collection, value: GRAM('0.5'),
        body: updateExpiryBody({ nameHash, newExpiresAt: v }) });
      const e = computeExit(r, item) ?? computeExit(r, s.collection);
      const rec = await getRecords(item);
      console.log(`[E3] admin UpdateExpiry(${v}) -> exit ${e}, recordCount ${rec.count}`);
      expect(rec.count, `newExpiresAt=${v} wiped a live holder`).toBe(1);
    }
    expect(parseWalletRecord((await resolveAt(item, subOf(Z), CATEGORY_WALLET)).cell!).toString())
      .toBe(alice.address.toString());
  });

  it('E4 the never-expires sentinel is untouchable: 414, no wipe, still resolving', async () => {
    const { item } = await adminMint({ nameHash: 0xf00dn, owner: alice.address, expiresAt: 0 });
    await setRec(alice, item, walletRecordCell(alice.address));
    expect((await nameRecord(item)).inGrace).toBe(true);
    for (const v of [1, 1900000000, 0xffffffff]) {
      // R17-8 / R18-C1: the ADMIN arm is gone, so an admin send is refused at the
      // collection (402) and the branch below that asserts the ITEM's own 414
      // would never run again. Drive BOTH doors: the admin must be refused by the
      // collection, and the minter must be refused by the item.
      const viaAdmin = await s.admin.send({ to: s.collection, value: GRAM('0.5'),
        body: updateExpiryBody({ nameHash: 0xf00dn, newExpiresAt: v }) });
      expect(computeExit(viaAdmin, s.collection), `admin UpdateExpiry(${v})`).toBe(402);
      expect(computeExit(viaAdmin, item), 'and it never reaches the item').toBeUndefined();
      expect((await getRecords(item)).count).toBe(1);

      const r = await minterUpdateExpiry(0xf00dn, v);
      const e = computeExit(r, item);
      console.log(`[E4] UpdateExpiry(${v}) on expiresAt==0 -> item exit ${e}, ` +
                  `collection exit ${computeExit(r, s.collection)}`);
      // either the collection refuses it (the horizon bound) or the ITEM does
      // (414, the sentinel) — never a wipe
      if (e !== undefined) expect(e).toBe(414);
      else expect(computeExit(r, s.collection)).not.toBe(0);
      expect((await getRecords(item)).count).toBe(1);
    }
    s.bc.now! += 50 * YEAR;
    expect((await resolveAt(item, subOf(Z), CATEGORY_WALLET)).cell).not.toBeNull();
  });

  it('E6 R12-1-FIX: a PAYING RENEWER keeps their records when the renewal crosses the grace edge in flight',
     async () => {
    // The registrar rules on grace at ACCEPTANCE; the item re-rules at DELIVERY,
    // two hops and several seconds later, against its own (still old) expiresAt.
    // Any renewal submitted in the last seconds of grace is accepted, paid for,
    // and lands on an item that has meanwhile decided the name is dead.
    //
    // THIS TEST ORIGINALLY REPRODUCED THAT AS A HIGH FINDING — exit 0 at every
    // hop, term extended correctly on both sides, holder's records silently
    // destroyed, in 11 of 24 timing configurations. R12-1-FIX carries the
    // registrar's authority down with the write (`authoritative`, the same bit
    // R7-10 added to InitOrReassign) so the item stops re-ruling on a replica it
    // knows is stale. Kept, inverted, as the regression pin.
    const { item, nameHash } = await register(alice, '🚀🌙', 2);
    expect(computeExit(await setRec(alice, item, walletRecordCell(alice.address)), item)).toBe(0);
    const term = (await nameRecord(item)).expiresAt;

    s.bc.now = term + GRACE - 2;                       // 2 seconds of grace left
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
      [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any]))
      .stackReader.readBigNumber();
    const it = await s.bc.sendMessageIter(internal({ from: alice.address, to: s.registrar,
      value: price + GRAM('1'), body: renewV2Body({ nameHash, numYears: 1 }), bounce: true }));
    await it.next();                                   // registrar tx only: it ACCEPTS
    const regExpiry = (await s.bc.runGetMethod(s.registrar, 'expiryOf',
      [{ type: 'int', value: nameHash } as any])).stackReader.readNumber();
    expect(regExpiry, 'the registrar took the money and extended the term')
      .toBeGreaterThan(term);

    s.bc.now! += 4;                                    // grace elapses in flight
    for (;;) { const r = await it.next(); if (r.done) break; }

    const after = await getRecords(item);
    const walk = await resolveAt(item, subOf(Z), CATEGORY_WALLET);
    console.log(`[E6] renewal PAID and LANDED: item expiresAt ${(await nameRecord(item)).expiresAt} ` +
                `(registrar ${regExpiry}) — recordCount ${after.count}, ` +
                `dnsresolve ${walk.cell ? 'present' : 'GONE'}`);
    expect((await nameRecord(item)).expiresAt, 'the term did land').toBe(regExpiry);
    // BEFORE R12-1-FIX this measured recordCount 1 -> 0 and dnsresolve GONE.
    // The paying holder now keeps both.
    expect(after.count, 'a paying holder keeps their records').toBe(1);
    expect(walk.cell, 'and the name still resolves').not.toBeNull();
  });

  it('E6b CONTROL: the same renewal with ZERO delivery lag keeps the record', async () => {
    const { item, nameHash } = await register(alice, '🎨🎭', 2);
    await setRec(alice, item, walletRecordCell(alice.address));
    const term = (await nameRecord(item)).expiresAt;
    s.bc.now = term + GRACE - 2;
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
      [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any]))
      .stackReader.readBigNumber();
    await alice.send({ to: s.registrar, value: price + GRAM('1'),
      body: renewV2Body({ nameHash, numYears: 1 }) });
    const after = await getRecords(item);
    console.log(`[E6b] lag 0 -> recordCount ${after.count}`);
    expect(after.count, 'the wipe is caused by the clock drift, not the renewal').toBe(1);
  });

  // R23-5 REMOVED THE SIDE EFFECT THIS TEST EXISTED TO RECORD, so it is kept and
  // inverted rather than deleted. It used to read "E5 SIDE EFFECT: extending a
  // past-grace item REVIVES it and blocks non-authoritative reassign", and pinned
  // inGrace == true, the ex-holder writing records again (exit 0), and an
  // admin re-mint being refused because the revived item looked live.
  //
  // R16-2 had already gated the record WIPE on the issuance nonce; `expiresAt`
  // was still written unconditionally, so a term push naming a DIFFERENT issuance
  // re-armed the clock on an item still holding the PREVIOUS owner. The wipe alone
  // did not make that harmless — a re-armed item passes AskTransfer's owner /
  // nonce / grace checks, so the stale holder could still SELL the name the new
  // owner had bought, and the buyer could then write a record and resolve it.
  // R23-5 gates the term write on the same nonce, so this message now writes
  // nothing at all: the item stays lapsed, untransferable, unwritable and
  // adoptable, which is the correct end state.
  //
  // `minterUpdateExpiry` sends syncNonce 0 (the wrapper default) while this item
  // was issued at nonce 1, so this is exactly the out-of-issuance case. The
  // IN-issuance case — the paying renewer — is unchanged and is E6/E6b above.
  it('E5 R23-5: an out-of-issuance extension leaves a past-grace item DEAD, not revived',
     async () => {
    const { item, nameHash } = await register(alice, '🔥🐍', 2);
    await setRec(alice, item, walletRecordCell(alice.address));
    const term = (await nameRecord(item)).expiresAt;
    s.bc.now = term + GRACE + 10;
    // R17-8 / R18-C1: minter extension (the admin arm is gone — see E3).
    await minterUpdateExpiry(nameHash, term + 5 * YEAR);
    expect((await getRecords(item)).count, 'the wipe arm is unchanged and still fires').toBe(0);
    expect((await nameRecord(item)).expiresAt, 'and the term was NOT written').toBe(term);
    expect((await nameRecord(item)).inGrace, 'R23-5: the clock is not re-armed').toBe(false);
    // owner is still the ex-holder — nothing about this message is about them —
    // but every capability the revival used to hand back is still gone.
    expect((await nftOwner(item))!.toString()).toBe(alice.address.toString());
    expect(computeExit(await setRec(alice, item, walletRecordCell(alice.address)), item),
      'the ex-holder cannot re-arm a record on a name the registrar considers free').toBe(406);
    expect(computeExit(await alice.send({ to: item, value: GRAM('0.6'),
      body: transferBody({ newOwner: mallory.address }) }), item),
      'and cannot sell it either — the half R16-2 could not close from the wipe').toBe(410);
    console.log('[E5] out-of-issuance push: item still lapsed, ex-holder inert');
    // and because it never came back to life, a non-authoritative (admin) mint
    // over it is ALLOWED again — the item stays reassignable, which is the end
    // state R23-5 documents as correct.
    const r = await adminMint({ nameHash, owner: bob.address, expiresAt: term + YEAR });
    console.log(`[E5] admin re-mint over the still-dead item -> exit ${computeExit(r.r, item)}`);
    expect(computeExit(r.r, item)).toBe(0);
    expect((await nftOwner(item))!.toString()).toBe(bob.address.toString());
    // …and a real re-registration through the registrar (authoritative) still works
    const re = await register(bob, '🔥🐍', 2);
    console.log(`[E5] registrar re-registration -> registrar exit ${re.exit}, ` +
                `owner ${(await nftOwner(item))!.toString() === bob.address.toString() ? 'BOB' : 'ALICE'}`);
    expect((await getRecords(item)).count).toBe(0);
  });
});

// ===========================================================================
describe('F · fix #6 — storage layout byte-match and address stability', () => {
  it('F1 the wrapper init cell is EXACTLY ItemStorage: an item deployed from it runs', async () => {
    const idx = 0x1234n;
    const addr = itemAddress(ITEM_CODE(), idx, s.collection);
    await s.bc.sendMessage(internal({ from: alice.address, to: addr, value: GRAM('1'),
      body: beginCell().endCell(),
      stateInit: { code: ITEM_CODE(), data: itemInitStateCell(idx, s.collection) } }));
    const d = await s.bc.runGetMethod(addr, 'get_nft_data', []);
    expect(d.exitCode).toBe(0);
    expect(d.stackReader.readNumber()).toBe(0);                 // not initialised
    expect(d.stackReader.readBigNumber()).toBe(idx);
    expect(d.stackReader.readAddress().toString()).toBe(s.collection.toString());
    const rec = await getRecords(addr);
    expect(rec).toEqual({ count: 0, dict: null });
    const nr = await nameRecord(addr);
    expect(nr).toEqual({ expiresAt: 0, reserved: false, inGrace: true });
  });

  it('F2 ONE extra bit in the init cell makes ItemStorage.fromCell fail — the match is exact', async () => {
    const idx = 0x4321n;
    const bad = beginCell().storeSlice(itemInitStateCell(idx, s.collection).beginParse())
      .storeBit(false).endCell();
    const addr = contractAddress(0, { code: ITEM_CODE(), data: bad });
    await s.bc.sendMessage(internal({ from: alice.address, to: addr, value: GRAM('1'),
      body: beginCell().endCell(), stateInit: { code: ITEM_CODE(), data: bad } }));
    let exit: number | string;
    try {
      exit = (await s.bc.runGetMethod(addr, 'get_nft_data', [])).exitCode;
    } catch (e: any) {
      exit = Number(/exit_code: (-?\d+)/.exec(String(e?.message ?? ''))?.[1] ?? NaN);
    }
    console.log(`[F2] init cell + 1 bit -> get_nft_data exit ${exit}`);
    expect(exit, 'a layout drift must be detectable').not.toBe(0);
  });

  it('F3 the collection deploys to exactly itemAddress(), for many indices', async () => {
    for (const i of [0n, 1n, 0xffn, 1n << 255n, (1n << 256n) - 1n, regNameHash('🚀🌙')]) {
      const r = await s.bc.runGetMethod(s.collection, 'get_nft_address_by_index',
        [{ type: 'int', value: i } as any]);
      expect(r.stackReader.readAddress().toString(),
             `index ${i}`).toBe(itemAddress(ITEM_CODE(), i, s.collection).toString());
    }
    // and the item a real registration actually deploys is that address
    const { item, nameHash } = await register(alice, '🚀🌙', 2);
    expect(item.toString()).toBe(itemAddress(ITEM_CODE(), nameHash, s.collection).toString());
    expect((await s.bc.getContract(item)).accountState?.type).toBe('active');
  });

  it('F4 the live item data parses field-for-field in the declared order', async () => {
    const { item } = await register(alice, '🎨🎭', 2);
    await setRec(alice, item, walletRecordCell(alice.address));
    const sl = (await dataOf(item))!.beginParse();
    const index = sl.loadUintBig(256);
    const collection = sl.loadAddress();
    const owner = sl.loadMaybeAddress();
    const expiresAt = sl.loadUint(32);
    const isReserved = sl.loadBit();
    const emojiCount = sl.loadUint(8);
    const syncNonce = sl.loadUint(32);
    const content = sl.loadMaybeRef();
    const label = sl.loadMaybeRef();          // R20-7: raw UTF-8 name, for get_domain
    const recordCount = sl.loadUint(8);
    const records = sl.loadMaybeRef();
    console.log(`[F4] remaining bits after ItemStorage = ${sl.remainingBits}, ` +
                `refs = ${sl.remainingRefs}`);
    expect(sl.remainingBits).toBe(0);
    expect(sl.remainingRefs).toBe(0);
    expect(index).toBe(regNameHash('🎨🎭'));
    expect(collection.toString()).toBe(s.collection.toString());
    expect(owner!.toString()).toBe(alice.address.toString());
    expect(isReserved).toBe(false);
    expect(emojiCount).toBe(2);
    expect(expiresAt).toBeGreaterThan(0);
    expect(syncNonce).toBeGreaterThan(0);
    expect(content).not.toBeNull();
    expect(recordCount).toBe(1);
    expect(records).not.toBeNull();
  });
});

// ===========================================================================
describe('G · cross-fix interactions', () => {
  it('G1 a bounced SyncOwner after a wiping transfer leaves the wipe and the new owner in place',
     async () => {
    // an item whose "collection" is an address that does not exist: the
    // bounceable SyncOwner relay bounces back into onBouncedMessage.
    const ghost = new Address(0, Buffer.alloc(32, 0xcd));
    const idx = 0x7777n;
    const addr = itemAddress(ITEM_CODE(), idx, ghost);
    await s.bc.sendMessage(internal({ from: ghost, to: addr, value: GRAM('3'),
      body: initOrReassignBody({ owner: alice.address, expiresAt: 2000000000,
                                 individualContent: uriSuffixCell('g') }),
      stateInit: { code: ITEM_CODE(), data: itemInitStateCell(idx, ghost) } }));
    expect((await nftOwner(addr))!.toString()).toBe(alice.address.toString());
    expect(computeExit(await setRec(alice, addr, walletRecordCell(alice.address)), addr)).toBe(0);

    const r = await alice.send({ to: addr, value: GRAM('0.6'),
      body: transferBody({ newOwner: bob.address }) });
    const bounced = r.transactions.some((t: any) => t.inMessage?.info?.bounced &&
      t.inMessage?.info?.dest?.toString() === addr.toString());
    console.log(`[G1] transfer exit ${computeExit(r, addr)}, SyncOwner bounced back: ${bounced}`);
    expect(computeExit(r, addr)).toBe(0);
    expect(bounced, 'the relay must actually bounce for this test to mean anything').toBe(true);
    expect((await nftOwner(addr))!.toString()).toBe(bob.address.toString());
    expect((await getRecords(addr)).count, 'a bounce must not resurrect the wipe').toBe(0);
  });

  it('G2 InitOrReassign wipes unconditionally, including a same-owner re-issue and an isReserved clear',
     async () => {
    const { item } = await adminMint({ nameHash: 0xabcn, owner: alice.address,
                                       expiresAt: 0, isReserved: true });
    expect(computeExit(await setRec(alice, item, walletRecordCell(alice.address)), item)).toBe(0);
    // R8-11: clearing the flag is allowed and must still wipe
    const r = await adminMint({ nameHash: 0xabcn, owner: alice.address,
                                expiresAt: 1900000000, isReserved: false });
    console.log(`[G2] re-mint (same owner, clear reserved) -> exit ${computeExit(r.r, item)}`);
    expect(computeExit(r.r, item)).toBe(0);
    expect((await nameRecord(item)).reserved).toBe(false);
    expect((await getRecords(item)).count, 'a re-issue must wipe even for the same owner').toBe(0);
  });

  it('G3 ResyncOwner from a stranger never touches records or ownership', async () => {
    const { item } = await register(alice, '🚀🌙', 2);
    await setRec(alice, item, walletRecordCell(alice.address));
    for (let i = 0; i < 5; i++)
      expect(computeExit(await mallory.send({ to: item, value: GRAM('0.25'),
        body: resyncOwnerBody() }), item)).toBe(0);
    expect((await getRecords(item)).count).toBe(1);
    expect((await nftOwner(item))!.toString()).toBe(alice.address.toString());
    // AskStaticData likewise
    await mallory.send({ to: item, value: GRAM('0.1'), body: getStaticDataBody() });
    expect((await getRecords(item)).count).toBe(1);
  });

  it('G4 a seller SetRecord that lands AFTER the transfer is refused with 401', async () => {
    const { item } = await register(alice, '🎨🎭', 2);
    await alice.send({ to: item, value: GRAM('0.6'), body: transferBody({ newOwner: bob.address }) });
    const late = await setRec(alice, item, walletRecordCell(alice.address));
    console.log(`[G4] seller writes after the sale -> exit ${computeExit(late, item)}`);
    expect(computeExit(late, item)).toBe(401);
    expect((await getRecords(item)).count).toBe(0);
  });

  it('G5 max record state survives transfer / renew / resync and stays inside the cell bounds',
     async () => {
    const { item, nameHash } = await register(alice, '🌊🐋', 2);
    // R23-9: the ROOT cell of a record now needs MIN_RECORD_BITS (16) — the width
    // of a TEP-81 constructor tag — so the 8-bit links were widened to 16. Nothing
    // else about the shape changes: still 4 cells, still far inside the 4092-bit
    // tree bound, so this still measures max record state.
    const big = (seed: number) => {
      let cur = beginCell().storeUint(seed, 1023 % 256 || 8).endCell();
      for (let i = 0; i < 3; i++) cur = beginCell().storeUint(seed + i, 16).storeRef(cur).endCell();
      return cur;
    };
    for (let i = 0; i < 8; i++)
      expect(computeExit(await setRec(alice, item, big(i), BigInt(2000 + i), '0.3'), item)).toBe(0);
    const d = (await dataOf(item))!;
    console.log(`[G5] item root: ${d.bits.length} bits, ${d.refs.length} refs`);
    expect(d.bits.length).toBeLessThanOrEqual(1023);
    expect(d.refs.length).toBeLessThanOrEqual(4);
    const t = await alice.send({ to: item, value: GRAM('0.8'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    expect(computeExit(t, item)).toBe(0);
    expect((await getRecords(item)).count).toBe(0);
    // R17-8 / R18-C1: minter, so the renew half of this round-trip still lands
    // on the item instead of being refused 402 at the collection.
    expect(computeExit(await minterUpdateExpiry(nameHash, 1900000000), item)).toBe(0);
    expect(computeExit(await mallory.send({ to: item, value: GRAM('0.25'),
      body: resyncOwnerBody() }), item)).toBe(0);
  });
});
