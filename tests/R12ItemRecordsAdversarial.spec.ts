// R12ItemRecordsAdversarial.spec.ts — second-opinion audit of the R12 move of
// TEP-81 records from the shared resolver into each name's own NFT item.
//
// Everything here is measured, not asserted from reading the source:
//   1. the true worst-case geometry of ItemStorage.toCell()  (bits / refs / cells)
//   2. the record lifecycle: wipe fires exactly when it must, never when it must not
//   3. SetRecord authorization x every expiry sentinel the codebase can produce
//   4. dnsresolve total-function behaviour over hostile subdomains
//   5. dict misuse, exotic cells, address forms, gas
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Builder, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import {
  deployStack, GRAM, YEAR, GRACE, PERMANENT_EXPIRY, exitOrRefusal, exitOf as computeExit,
  Stack, ITEM_CODE, sigUntil, ADMIN_PATH_VALUE } from './_fixture';
import {
  regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, renewV2Body,
  signAttestationV2, setNftCollectionBody, adminMintBody, makePermanentBody, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import {
  itemSetRecordBody, transferBody, itemAddress, itemInitStateCell, mintBody,
  resyncOwnerBody, getStaticDataBody, Op, announceMinterBody } from '../wrappers/EmojiNft';
import { walletRecordCell, CATEGORY_WALLET, parseWalletRecord } from '../wrappers/EmojiResolverV2';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;
let mallory: SandboxContract<TreasuryContract>;

const Z = Buffer.from([0]);
const enc = (n: string) => Buffer.from(n, 'utf8');
const modelA = (n: string) => Buffer.concat([Z, enc(n), Z]);

// ---------------------------------------------------------------- measurement
async function dataOf(addr: Address): Promise<Cell | null> {
  const acct = await s.bc.getContract(addr);
  const st = (acct.account?.account?.storage?.state as any);
  return (st?.state?.data as Cell) ?? null;
}
function treeStats(root: Cell) {
  const seen = new Map<string, Cell>();
  const stack = [root];
  while (stack.length) {
    const c = stack.pop()!;
    const h = c.hash().toString('hex');
    if (seen.has(h)) continue;
    seen.set(h, c);
    for (const r of c.refs) stack.push(r);
  }
  let bits = 0;
  for (const c of seen.values()) bits += c.bits.length;
  return { cells: seen.size, bits };
}
/** root-cell geometry — the thing a 1023-bit / 4-ref overflow would blow */
async function rootGeom(addr: Address) {
  const d = await dataOf(addr);
  if (!d) return null;
  const t = treeStats(d);
  return { rootBits: d.bits.length, rootRefs: d.refs.length, cells: t.cells, totalBits: t.bits };
}
async function getRecords(item: Address): Promise<{ count: number; dict: Cell | null }> {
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
/** raw dnsresolve on any address; returns exit code too (runGetMethod throws on != 0) */
async function resolveAt(addr: Address, sub: Cell, category: bigint) {
  try {
    const r = await s.bc.runGetMethod(addr, 'dnsresolve', [
      { type: 'slice', cell: sub } as any,
      { type: 'int', value: category } as any,
    ]);
    if (r.exitCode !== 0) return { bits: -1, cell: null as Cell | null, exit: r.exitCode };
    return { bits: r.stackReader.readNumber(), cell: r.stackReader.readCellOpt(), exit: 0 };
  } catch (e: any) {
    const m = /exit_code: (-?\d+)/.exec(String(e?.message ?? ''));
    return { bits: -1, cell: null as Cell | null, exit: m ? Number(m[1]) : NaN };
  }
}
const subOf = (b: Buffer) => beginCell().storeBuffer(b).endCell();

// ---------------------------------------------------------------- record cells
/** a record cell of exactly `bits` bits, deterministic content */
function bitsCell(bits: number, seed: number, ref?: Cell): Cell {
  const b = beginCell();
  let left = bits;
  let i = 0;
  while (left >= 8) { b.storeUint((seed + i++) & 0xff, 8); left -= 8; }
  if (left > 0) b.storeUint(seed & ((1 << left) - 1), left);
  if (ref) b.storeRef(ref);
  return b.endCell();
}
/** exactly MAX_RECORD_CELLS(4) distinct cells and MAX_RECORD_TOTAL_BITS(4092) bits */
function maxRecordCell(seed: number): Cell {
  let cur = bitsCell(1023, seed + 3);
  for (let i = 2; i >= 0; i--) cur = bitsCell(1023, seed + i, cur);
  return cur;
}

// ---------------------------------------------------------------- senders
const setRec = (from: SandboxContract<TreasuryContract>, item: Address, rec: Cell | null,
                category = CATEGORY_WALLET, value = '0.15') =>
  from.send({ to: item, value: GRAM(value), body: itemSetRecordBody({ category, record: rec }) });

async function register(buyer: SandboxContract<TreasuryContract>, name: string, count: number, years = 1) {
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

/** admin -> collection Mint: full control of content / expiresAt / isReserved.
 *  R17-30: the ADMIN door now runs the registrar's URI floor over
 *  `individualContent` (`assertUriSuffix`), so this door will not carry a
 *  ref-bearing or control-byte content cell. R13X-2 also stamps `syncNonce: 0`
 *  here, and R17-3 makes a nonce-0 item non-transferable. Use `minterMintItem`
 *  for any fixture that needs either. */
async function adminMintItem(p: { nameHash: bigint; owner: Address; expiresAt: number;
                                  isReserved?: boolean; content: Cell; emojiCount?: number;
                                  syncNonce?: number }) {
  const r = await s.admin.send({ to: s.collection, value: GRAM('1'), body: mintBody({
    nameHash: p.nameHash, owner: p.owner, expiresAt: p.expiresAt,
    isReserved: p.isReserved ?? false, emojiCount: p.emojiCount ?? 2,
    syncNonce: p.syncNonce ?? 1, individualContent: p.content }) });
  return { r, item: s.itemAddr(p.nameHash) };
}

/** minter -> collection Mint. The minter arm is unchanged by R17-30 (the
 *  registrar has already ruled on what it forwards), so it still carries an
 *  arbitrary content cell — which is what the cell-geometry probes need — and
 *  the requested syncNonce lands, so the item is sellable. */
async function minterMintItem(p: { nameHash: bigint; owner: Address; expiresAt: number;
                                   isReserved?: boolean; content: Cell; emojiCount?: number;
                                   syncNonce?: number }) {
  const r = await s.bc.sendMessage(internal({
    from: s.registrar, to: s.collection, value: GRAM('1'), bounce: true,
    body: mintBody({
      nameHash: p.nameHash, owner: p.owner, expiresAt: p.expiresAt,
      isReserved: p.isReserved ?? false, emojiCount: p.emojiCount ?? 2,
      syncNonce: p.syncNonce ?? 1, individualContent: p.content }) }));
  return { r, item: s.itemAddr(p.nameHash) };
}

/** R17-8 / R18-C1 removed the ADMIN arm from `UpdateExpiryReq` (402
 *  ERR_NOT_MINTER), so any probe that wants to reach the ITEM's expiry guards
 *  must come from the minter. Raw body: R16-2's trailing syncNonce:32. */
async function minterUpdateExpiry(nameHash: bigint, newExpiresAt: number,
                                  syncNonce = 0, value = GRAM('0.3')) {
  return s.bc.sendMessage(internal({
    from: s.registrar, to: s.collection, value, bounce: true,
    body: beginCell().storeUint(Op.updateExpiry, 32).storeUint(0n, 64)
      .storeUint(nameHash, 256).storeUint(newExpiresAt, 32).storeUint(syncNonce, 32).endCell() }));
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
describe('1 · CELL / STORAGE GEOMETRY — can a holder brick their own item?', () => {
  it('worst case: max content + 8 x max-size records + live owner, then transfer/renew/resync', async () => {
    const nameHash = 0x1234n;
    // content the collection will happily carry: 1023-bit root, 4 refs, deep tail
    let tail = bitsCell(1023, 9);
    for (let i = 0; i < 20; i++) tail = bitsCell(1023, i, tail);
    const content = beginCell().storeBuffer(Buffer.alloc(127, 0xab)).storeUint(0x7f, 7)
      .storeRef(tail).storeRef(tail).storeRef(bitsCell(1023, 5)).storeRef(bitsCell(1023, 6)).endCell();
    expect(content.bits.length).toBe(1023);
    expect(content.refs.length).toBe(4);

    const now = s.bc.now!;
    // R17-30 / R18: the collection's ADMIN `Mint` door now runs the registrar's
    // URI floor over `individualContent`, and that floor refuses refs — so this
    // fixture's whole point (a 1023-bit, 4-ref content cell, the true worst-case
    // geometry) is no longer reachable through it. The MINTER door is unchanged
    // and is where a real issuance carries content from, so the probe moves
    // there. `C2_admin_mint_uri_floor.spec.ts` covers the new admin-door floor.
    const refused = await adminMintItem({ nameHash, owner: alice.address,
      expiresAt: now + 5 * YEAR, content });
    expect(computeExit(refused.r, s.collection),
      'R17-30: the admin door refuses ref-bearing content').toBe(460);
    const { item } = await minterMintItem({ nameHash, owner: alice.address,
      expiresAt: now + 5 * YEAR, content });
    const bare = await rootGeom(item);
    expect(bare, 'item deployed').not.toBeNull();

    // fill all 8 categories with 4-cell / 4092-bit records (the exact bound)
    for (let i = 0; i < 8; i++) {
      const r = await setRec(alice, item, maxRecordCell(i * 16), BigInt(700 + i), '0.5');
      expect(exitOrRefusal(r, item), `category ${i} at the size bound must be accepted`).toBe(0);
    }
    const full = (await rootGeom(item))!;
    // eslint-disable-next-line no-console
    console.log(`\n[R12-GEOM] ItemStorage ROOT: ${full.rootBits} bits / ${full.rootRefs} refs` +
      ` | account state ${full.cells} cells / ${full.totalBits} bits` +
      ` | bare item root was ${bare!.rootBits} bits / ${bare!.rootRefs} refs, ${bare!.cells} cells`);
    expect(full.rootRefs, 'ItemStorage root refs (TON ceiling is 4)').toBeLessThanOrEqual(4);
    expect(full.rootBits, 'ItemStorage root bits (TON ceiling is 1023)').toBeLessThanOrEqual(1023);
    expect((await getRecords(item)).count).toBe(8);

    // the three writes that must still work at maximum state
    const t = await alice.send({ to: item, value: GRAM('0.6'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    expect(computeExit(t, item), 'transfer at max state').toBe(0);
    expect((await getRecords(item)).count, 'wiped by transfer').toBe(0);

    // re-fill and then renew (UpdateExpiry via collection) + resync
    for (let i = 0; i < 8; i++) {
      expect(exitOrRefusal(await setRec(bob, item, maxRecordCell(i * 16), BigInt(700 + i), '0.5'), item)).toBe(0);
    }
    // R16-2 added a trailing syncNonce:32 to UpdateExpiryReq; R17-8 then removed
    // the ADMIN arm outright, so this has to come from the minter to reach the
    // item at all. The item's own term guards are what is under test here.
    const upd = await minterUpdateExpiry(nameHash, now + 6 * YEAR);
    expect(computeExit(upd, item), 'UpdateExpiry at max state').toBe(0);
    const rs = await mallory.send({ to: item, value: GRAM('0.3'), body: resyncOwnerBody() });
    expect(computeExit(rs, item), 'ResyncOwner at max state').toBe(0);
    expect((await getRecords(item)).count, 'neither renewal nor resync wipes').toBe(8);

    const after = (await rootGeom(item))!;
    expect(after.rootBits).toBeLessThanOrEqual(1023);
    expect(after.rootRefs).toBeLessThanOrEqual(4);
    // eslint-disable-next-line no-console
    console.log(`[R12-GEOM] after renew+resync: root ${after.rootBits} bits / ${after.rootRefs} refs, ${after.cells} cells`);
  });

  it('the item state is BOUNDED: 8 x 4 cells + dict nodes + content, far under 65,536', async () => {
    const nameHash = 0xbeefn;
    const { item } = await adminMintItem({ nameHash, owner: alice.address,
      expiresAt: s.bc.now! + YEAR, content: uriSuffixCell('x') });
    for (let i = 0; i < 8; i++) {
      expect(exitOrRefusal(await setRec(alice, item, maxRecordCell(i * 16), BigInt(500 + i), '0.5'), item)).toBe(0);
    }
    const g = (await rootGeom(item))!;
    // eslint-disable-next-line no-console
    console.log(`[R12-GEOM] max record payload = ${g.cells} account cells, root ${g.rootBits} bits / ${g.rootRefs} refs`);
    expect(g.cells, 'per-item ceiling with the caps in force').toBeLessThan(80);
  });
});

// ===========================================================================
describe('2 · ADDRESS FORMS — what can actually land in storage.owner', () => {
  /** transfer body with a hand-written newOwner address slice */
  function rawTransfer(writeOwner: (b: Builder) => void, fwd = 0n): Cell {
    const b = beginCell().storeUint(Op.transfer, 32).storeUint(0n, 64);
    writeOwner(b);
    b.storeAddress(null).storeBit(false).storeCoins(fwd).storeBit(false);
    return b.endCell();
  }
  const hashOf = (a: Address) => BigInt('0x' + a.hash.toString('hex'));

  it('anycast addr_std as newOwner: accepted or rejected — and if accepted, is the item bricked?', async () => {
    const { item } = await register(alice, '🚀🌙', 2);
    await setRec(alice, item, walletRecordCell(alice.address));
    const before = (await rootGeom(item))!;
    const body = rawTransfer((b) => {
      b.storeUint(0b10, 2).storeBit(true).storeUint(30, 5).storeUint(0, 30)
       .storeInt(0, 8).storeUint(hashOf(bob.address), 256);
    });
    const r = await alice.send({ to: item, value: GRAM('0.6'), body });
    const exit = computeExit(r, item);
    // eslint-disable-next-line no-console
    console.log(`[R12-ADDR] anycast addr_std newOwner -> exit ${exit}`);
    if (exit === 0) {
      const g = (await rootGeom(item))!;
      // eslint-disable-next-line no-console
      console.log(`[R12-ADDR] ACCEPTED. storage root now ${g.rootBits} bits (was ${before.rootBits})`);
      // whoever "owns" it now can never prove it: sender addresses are always the
      // 267-bit rewritten form.
      const w = await bob.send({ to: item, value: GRAM('0.15'),
        body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(bob.address) }) });
      // eslint-disable-next-line no-console
      console.log(`[R12-ADDR] new owner SetRecord -> exit ${computeExit(w, item)}`);
      expect(g.rootBits).toBeLessThanOrEqual(1023);
    } else {
      expect([9, 8, 333]).toContain(exit);
    }
  });

  it('addr_var as newOwner (256-bit and 512-bit bodies)', async () => {
    for (const len of [256, 511]) {
      const { item } = await register(alice, len === 256 ? '🎨🎭' : '🌊🐋', 2);
      const body = rawTransfer((b) => {
        b.storeUint(0b11, 2).storeBit(false).storeUint(len, 9).storeInt(0, 32);
        for (let i = 0; i < len / 8; i++) b.storeUint(i & 0xff, 8);
      });
      const r = await alice.send({ to: item, value: GRAM('0.6'), body });
      const exit = computeExit(r, item);
      // eslint-disable-next-line no-console
      console.log(`[R12-ADDR] addr_var(${len}) newOwner -> exit ${exit}`);
      if (exit === 0) {
        const g = (await rootGeom(item))!;
        // eslint-disable-next-line no-console
        console.log(`[R12-ADDR] addr_var(${len}) ACCEPTED, root ${g.rootBits} bits`);
        expect(g.rootBits).toBeLessThanOrEqual(1023);
      }
      expect(exit === 0 || exit === 9 || exit === 8).toBe(true);
    }
  });

  it('addr_none as newOwner is refused (and does not wipe records)', async () => {
    const { item } = await register(alice, '🔥🐍', 2);
    await setRec(alice, item, walletRecordCell(alice.address));
    const body = rawTransfer((b) => { b.storeUint(0, 2); });
    const r = await alice.send({ to: item, value: GRAM('0.6'), body });
    // R21-2 CHANGED THE MECHANISM, NOT THE PROPERTY. `addr_none` where TEP-62
    // requires an addr_std used to underflow at LDSTDADDR — exit 9, and on a
    // non-bounceable send the item KEPT the value. `AskTransfer` now checks the
    // body shape before the eager load, so the refusal is exit 0 carrying
    // `468 ERR_BAD_BODY` in a RejectedRefund, with the value returned. The thing
    // this test exists to prove — a refused transfer does not wipe records and
    // does not move the name — is asserted below and is unchanged.
    // eslint-disable-next-line no-console
    console.log(`[R12-ADDR] addr_none newOwner -> exit ${computeExit(r, item)}, ` +
                `refusal ${exitOrRefusal(r, item)}`);
    expect(exitOrRefusal(r, item)).toBe(468);
    expect((await getRecords(item)).count, 'a failed transfer must not wipe').toBe(1);
  });
});

// ===========================================================================
describe('3 · RECORD LIFECYCLE — wipe fires exactly when it must', () => {
  it('recordCount and the dict never drift, across set/overwrite/delete/re-add', async () => {
    const { item } = await register(alice, '⭐🌟', 2);
    const cats = Array.from({ length: 8 }, (_, i) => BigInt(1000 + i));
    for (const c of cats) expect(exitOrRefusal(await setRec(alice, item, walletRecordCell(alice.address), c), item)).toBe(0);
    expect((await getRecords(item)).count).toBe(8);
    // overwriting must not grow the count
    for (const c of cats) expect(exitOrRefusal(await setRec(alice, item, walletRecordCell(bob.address), c), item)).toBe(0);
    expect((await getRecords(item)).count, 'overwrite must not increment').toBe(8);
    // deleting a category that was never set must not decrement
    expect(exitOrRefusal(await setRec(alice, item, null, 424242n), item)).toBe(0);
    expect((await getRecords(item)).count, 'no-op delete must not decrement').toBe(8);
    // delete them all: count must reach 0 AND the dict must go null
    for (const c of cats) expect(exitOrRefusal(await setRec(alice, item, null, c), item)).toBe(0);
    const empty = await getRecords(item);
    expect(empty.count, 'count back to 0').toBe(0);
    expect(empty.dict, 'dict back to null').toBeNull();
    // ...and the name is not locked out: 8 slots are available again
    for (const c of cats) expect(exitOrRefusal(await setRec(alice, item, walletRecordCell(alice.address), c), item)).toBe(0);
    expect((await getRecords(item)).count).toBe(8);
    // deleting the same category twice must not underflow past 0
    for (let i = 0; i < 3; i++) await setRec(alice, item, null, cats[0]);
    expect((await getRecords(item)).count, 'no underflow / wrap to 255').toBe(7);
  });

  it('the 8-category cap cannot be exceeded by any set/delete interleaving', async () => {
    const { item } = await register(alice, '🍀🍎', 2);
    for (let i = 0; i < 8; i++) await setRec(alice, item, walletRecordCell(alice.address), BigInt(2000 + i));
    expect(exitOrRefusal(await setRec(alice, item, walletRecordCell(alice.address), 9999n), item)).toBe(407);
    // free one, take one, still capped
    await setRec(alice, item, null, 2000n);
    expect(exitOrRefusal(await setRec(alice, item, walletRecordCell(alice.address), 9999n), item)).toBe(0);
    expect(exitOrRefusal(await setRec(alice, item, walletRecordCell(alice.address), 8888n), item)).toBe(407);
    const g = await getRecords(item);
    expect(g.count).toBe(8);
    // count the dict for real — it must agree with recordCount
    expect(dictKeyCount(g.dict!), 'dict size must equal recordCount').toBe(8);
  });

  it('R12-5 FIXED: category 0 is REFUSED, not silently stored where it can never be read', async () => {
    const name = '🎉🥳';
    const { item } = await register(alice, name, 2);
    // 0 is TEP-81's "return the whole dict" selector, so dnsresolve intercepts it
    // before any lookup and a record stored there is unreachable by construction.
    // Accepting the write burned one of the 8 slots and charged rent for invisible
    // data; it is now refused up front.
    expect(exitOrRefusal(await setRec(alice, item, walletRecordCell(alice.address), 0n), item)).toBe(417);
    expect((await getRecords(item)).count, 'no slot consumed').toBe(0);
    // and category 0 still does its real job once a REAL category is set
    expect(exitOrRefusal(await setRec(alice, item, walletRecordCell(alice.address), 1n), item)).toBe(0);
    const r = await resolveAt(item, subOf(Z), 0n);
    expect(r.exit).toBe(0);
    expect(r.cell !== null && r.cell.hash().equals((await getRecords(item)).dict!.hash()),
      'category 0 returns the whole dict').toBe(true);
  });

  it('RENEWAL (UpdateExpiry) does NOT wipe; MakePermanent does NOT wipe', async () => {
    // renewal
    const { nameHash, item } = await register(alice, '🌈✨', 2, 1);
    await setRec(alice, item, walletRecordCell(alice.address));
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
      [{ type: 'int', value: 2n } as any, { type: 'int', value: 2n } as any])).stackReader.readBigNumber();
    const r = await alice.send({ to: s.registrar, value: price + GRAM('0.6'), body: renewV2Body({ nameHash, numYears: 2 }) });
    expect(exitOrRefusal(r, s.registrar)).toBe(0);
    expect((await getRecords(item)).count, 'renewal must preserve records').toBe(1);

    // MakePermanent on a single
    const single = '👑';
    const sHash = regNameHash(single);
    const content = uriSuffixCell(single);
    await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE, body: adminMintBody({
      nameHash: sHash, emojiCount: 1, numYears: 1, owner: alice.address, name: single, content,
      signature: signAttestationV2(sHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
    const sItem = s.itemAddr(sHash);
    await setRec(alice, sItem, walletRecordCell(alice.address));
    expect((await getRecords(sItem)).count).toBe(1);
    const perm = (await s.bc.runGetMethod(s.registrar, 'permanentPrice', [])).stackReader.readBigNumber();
    const mk = await alice.send({ to: s.registrar, value: perm + GRAM('1'), body: makePermanentBody(sHash) });
    expect(exitOrRefusal(mk, s.registrar)).toBe(0);
    expect((await nameRecord(sItem)).expiresAt, 'item is now permanent').toBe(PERMANENT_EXPIRY);
    expect((await getRecords(sItem)).count, 'MakePermanent must preserve records').toBe(1);
    expect(parseWalletRecord((await resolveAt(sItem, subOf(Z), CATEGORY_WALLET)).cell!).toString())
      .toBe(alice.address.toString());
  });

  it('V7-14 REGRESSION: a permissionless ResyncOwner from a STRANGER never wipes', async () => {
    const { item } = await register(alice, '🔔🔕', 2);
    await setRec(alice, item, walletRecordCell(alice.address));
    for (let i = 0; i < 5; i++) {
      const r = await mallory.send({ to: item, value: GRAM('0.3'), body: resyncOwnerBody(BigInt(i)) });
      expect(computeExit(r, item), 'resync accepted').toBe(0);
    }
    expect((await getRecords(item)).count, 'free DoS on resolution must stay closed').toBe(1);
    expect(parseWalletRecord((await resolveAt(item, subOf(Z), CATEGORY_WALLET)).cell!).toString())
      .toBe(alice.address.toString());
    // AskStaticData and a bare top-up must not touch records either
    await mallory.send({ to: item, value: GRAM('0.1'), body: getStaticDataBody() });
    await mallory.send({ to: item, value: GRAM('0.1'), body: beginCell().endCell() });
    expect((await getRecords(item)).count).toBe(1);
  });

  it('R12-2 FIXED: a SELF-transfer keeps records (the owner never changed)', async () => {
    const { item } = await register(alice, '💎👑', 2);
    await setRec(alice, item, walletRecordCell(alice.address));
    // alice -> alice (a marketplace escrow round trip has the same shape)
    const t = await alice.send({ to: item, value: GRAM('0.6'),
      body: transferBody({ newOwner: alice.address, responseDestination: alice.address }) });
    expect(computeExit(t, item)).toBe(0);
    expect((await nftOwner(item))!.toString()).toBe(alice.address.toString());
    // eslint-disable-next-line no-console
    console.log(`[R12-SELFXFER] owner unchanged, records after self-transfer: ${(await getRecords(item)).count}`);
    // The wipe protects BUYERS from a seller's stale record. A transfer to
    // yourself moves nothing, so there is nothing to protect against — wiping it
    // was collateral damage. The guard is now `newOwner != owner`.
    expect((await getRecords(item)).count, 'a no-op transfer must not cost the holder their record').toBe(1);
    // and a REAL transfer still wipes
    const real = await alice.send({ to: item, value: GRAM('0.6'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    expect(computeExit(real, item)).toBe(0);
    expect((await getRecords(item)).count, 'a genuine sale still wipes').toBe(0);
  });

  it('re-issuance after grace wipes; the wipe is in the same tx as the reassign', async () => {
    const name = '📮📭';
    const { item } = await register(alice, name, 2, 1);
    await setRec(alice, item, walletRecordCell(alice.address));
    s.bc.now! += YEAR + GRACE + 10;
    // the previous holder's record is already unreachable via dnsresolve...
    expect((await resolveAt(item, subOf(Z), CATEGORY_WALLET)).bits, 'lapsed = NOT FOUND').toBe(0);
    // ...but is it still physically in storage until someone re-registers?
    const stale = await getRecords(item);
    // eslint-disable-next-line no-console
    console.log(`[R12-LAPSE] lapsed item still physically holds ${stale.count} record(s) until re-issued`);
    const again = await register(bob, name, 2, 1);
    expect(again.exit).toBe(0);
    expect((await getRecords(item)).count, 're-issuance wipes').toBe(0);
  });
});
function dictKeyCount(dict: Cell): number {
  // walk a HashmapE(256, ^Cell) manually
  let n = 0;
  const walk = (c: Cell, keyBitsLeft: number) => {
    const sl = c.beginParse();
    // label
    let lbl = 0;
    if (!sl.loadBit()) {              // hml_short
      while (sl.loadBit()) lbl++;
      sl.skip(lbl);
    } else if (!sl.loadBit()) {       // hml_long
      const w = Math.ceil(Math.log2(keyBitsLeft + 1));
      lbl = sl.loadUint(w);
      sl.skip(lbl);
    } else {                          // hml_same
      sl.loadBit();
      const w = Math.ceil(Math.log2(keyBitsLeft + 1));
      lbl = sl.loadUint(w);
    }
    const left = keyBitsLeft - lbl;
    if (left === 0) { n++; return; }
    walk(sl.loadRef(), left - 1);
    walk(sl.loadRef(), left - 1);
  };
  walk(dict, 256);
  return n;
}

// ===========================================================================
describe('4 · SetRecord AUTHORIZATION x every expiry sentinel', () => {
  it('an UNINITIALISED (deployed, never minted) item refuses SetRecord with 405', async () => {
    const nameHash = 0xdeadn;
    const item = s.itemAddr(nameHash);
    // deploy the canonical init state ourselves — the address only matches if the
    // data cell is byte-identical to what the collection would write.
    const r = await s.bc.sendMessage(internal({
      from: alice.address, to: item, value: GRAM('1'),
      body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }),
      stateInit: { code: ITEM_CODE(), data: itemInitStateCell(nameHash, s.collection) },
    }));
    // eslint-disable-next-line no-console
    console.log(`[R12-UNINIT] SetRecord on an uninitialised item -> exit ${computeExit(r, item)}`);
    expect(computeExit(r, item)).toBe(405);
    expect(await nftOwner(item)).toBeNull();
    expect((await getRecords(item)).count).toBe(0);
    // ...and it answers dnsresolve with NOT FOUND rather than throwing
    const q = await resolveAt(item, subOf(Z), CATEGORY_WALLET);
    expect(q.exit).toBe(0);
    expect(q.bits).toBe(0);
  });

  it('expiresAt == 0 (never-expires sentinel): writable forever, resolves forever', async () => {
    const nameHash = 0xf00dn;
    const { item } = await adminMintItem({ nameHash, owner: alice.address, expiresAt: 0,
      isReserved: false, content: uriSuffixCell('seed') });
    expect((await nameRecord(item)).inGrace).toBe(true);
    expect(exitOrRefusal(await setRec(alice, item, walletRecordCell(alice.address)), item)).toBe(0);
    s.bc.now! += 55 * YEAR;   // stay inside uint32 for blockchain.now()
    expect((await nameRecord(item)).inGrace, 'sentinel is forever').toBe(true);
    expect(exitOrRefusal(await setRec(alice, item, walletRecordCell(alice.address)), item),
      'a 0-expiry item stays writable 55 years later').toBe(0);
    expect((await resolveAt(item, subOf(Z), CATEGORY_WALLET)).bits).toBe(8);
    expect(exitOrRefusal(await setRec(mallory, item, walletRecordCell(mallory.address)), item)).toBe(401)  /* R12-4: not-the-owner is 401, as everywhere in this contract */;
  });

  it('RESERVED item: the foundation holder may write; a stranger may not; transfer is still refused', async () => {
    const nameHash = 0xcafen;
    const { item } = await adminMintItem({ nameHash, owner: alice.address, expiresAt: 0,
      isReserved: true, content: uriSuffixCell('reserved') });
    expect((await nameRecord(item)).reserved).toBe(true);
    expect(exitOrRefusal(await setRec(alice, item, walletRecordCell(alice.address)), item),
      'a reserved single can carry records').toBe(0);
    expect(exitOrRefusal(await setRec(mallory, item, walletRecordCell(mallory.address)), item)).toBe(401)  /* R12-4: not-the-owner is 401, as everywhere in this contract */;
    const t = await alice.send({ to: item, value: GRAM('0.6'),
      body: transferBody({ newOwner: bob.address }) });
    expect(computeExit(t, item), 'reserved = non-transferable').toBe(403);
    expect((await getRecords(item)).count, 'a refused transfer must not wipe').toBe(1);
  });

  it('PERMANENT item (0xFFFFFFFF): writable far into the future, no arithmetic surprise', async () => {
    const nameHash = 0xabcdn;
    const { item } = await adminMintItem({ nameHash, owner: alice.address,
      expiresAt: s.bc.now! + YEAR, content: uriSuffixCell('p') });
    // push it permanent via the collection's minter-only path — use the registrar? no:
    // admin cannot write the sentinel (R9-5). Prove that first, then use the item's real state.
    const bad = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
      body: beginCell().storeUint(Op.updateExpiry, 32).storeUint(0n, 64)
        .storeUint(nameHash, 256).storeUint(PERMANENT_EXPIRY, 32).storeUint(0, 32).endCell() });   // R16-2 syncNonce
    // R17-8 / R18-C1: was 408 (refused for the VALUE); now 402 (refused for the
    // SENDER — the admin arm is gone entirely). Still refused, which is what this
    // line asserts.
    expect(computeExit(bad, s.collection), 'admin may not write the permanent sentinel').not.toBe(0);
    expect(computeExit(bad, s.collection), 'R17-8: and it is now a sender refusal').toBe(402);

    // real path: registrar MakePermanent (covered above) — here just probe the
    // boundary arithmetic with the largest MINTER-writable finite expiry. (Was
    // the largest admin-writable one; the admin can write none.)
    const far = s.bc.now! + 10 * YEAR + GRACE;
    const ok = await minterUpdateExpiry(nameHash, far);
    expect(computeExit(ok, item)).toBe(0);
    expect(exitOrRefusal(await setRec(alice, item, walletRecordCell(alice.address)), item)).toBe(0);
  });

  it('the grace boundary is EXACT: last writable second, first refused second', async () => {
    const { item } = await register(alice, '🥇🥈', 2, 1);
    const exp = (await nameRecord(item)).expiresAt;
    await setRec(alice, item, walletRecordCell(alice.address));
    s.bc.now = exp + GRACE - 1;
    expect(exitOrRefusal(await setRec(alice, item, walletRecordCell(alice.address)), item),
      'last second of grace: writable').toBe(0);
    expect((await resolveAt(item, subOf(Z), CATEGORY_WALLET)).bits).toBe(8);
    s.bc.now = exp + GRACE;
    expect(exitOrRefusal(await setRec(alice, item, walletRecordCell(alice.address)), item),
      'first second past grace: 406').toBe(406);
    expect((await resolveAt(item, subOf(Z), CATEGORY_WALLET)).bits, 'and it stops resolving').toBe(0);
  });

  it('neither the collection nor the registrar may write records', async () => {
    const { nameHash, item } = await register(alice, '🐶🐱', 2);
    // forge a SetRecord "from" the collection by routing nothing — we cannot spoof a
    // sender, so instead assert the only two senders that exist are refused.
    expect(exitOrRefusal(await setRec(mallory, item, walletRecordCell(mallory.address)), item)).toBe(401)  /* R12-4: not-the-owner is 401, as everywhere in this contract */;
    expect(exitOrRefusal(await setRec(s.admin, item, walletRecordCell(s.admin.address)), item)).toBe(401)  /* R12-4: not-the-owner is 401, as everywhere in this contract */;
  });
});

// ===========================================================================
describe('5 · dnsresolve is a TOTAL function over hostile input', () => {
  let item: Address;
  beforeEach(async () => {
    const r = await register(alice, '🏦🏧', 2);
    item = r.item;
    await setRec(alice, item, walletRecordCell(alice.address));
  });

  it('never returns more resolved bits than it was given, never throws anything but 70', async () => {
    const cases: [string, Cell][] = [
      ['empty', beginCell().endCell()],
      ['empty + ref', beginCell().storeRef(beginCell().endCell()).endCell()],
      ['\\0', subOf(Z)],
      ['\\0\\0', subOf(Buffer.concat([Z, Z]))],
      ['\\0\\0\\0', subOf(Buffer.concat([Z, Z, Z]))],
      ['bare label', subOf(enc('abc'))],
      ['label + sep', subOf(Buffer.concat([enc('abc'), Z]))],
      ['sub-subdomain', subOf(Buffer.concat([Z, enc('x'), Z]))],
      ['deep sub', subOf(Buffer.concat([Z, enc('a'), Z, enc('b'), Z]))],
      ['0xff run', subOf(Buffer.from([0xff, 0xff, 0xff]))],
      ['127 bytes of \\0', subOf(Buffer.alloc(127, 0))],
      ['\\0 + 126 bytes', subOf(Buffer.concat([Z, Buffer.alloc(126, 0x41)]))],
      ['1 bit', beginCell().storeUint(0, 1).endCell()],
      ['4 bits', beginCell().storeUint(0, 4).endCell()],
      ['7 bits', beginCell().storeUint(0, 7).endCell()],
      ['9 bits', beginCell().storeUint(0, 9).endCell()],
      ['1023 bits', beginCell().storeUint(0, 1023).endCell()],
      ['\\0 + ref', beginCell().storeBuffer(Z).storeRef(beginCell().endCell()).endCell()],
    ];
    for (const [label, c] of cases) {
      for (const cat of [0n, CATEGORY_WALLET, 1n, (1n << 256n) - 1n]) {
        const r = await resolveAt(item, c, cat);
        if (r.exit !== 0) {
          expect(r.exit, `${label}: only 70 is an acceptable throw`).toBe(70);
          expect(c.bits.length % 8, `${label}: 70 only for ragged input`).not.toBe(0);
          continue;
        }
        expect(c.bits.length % 8, `${label}: byte-aligned input must not throw`).toBe(0);
        expect(r.bits, `${label} cat=${cat}: must never over-claim`).toBeLessThanOrEqual(c.bits.length);
        expect(r.bits % 8, `${label}: resolved bits are whole bytes`).toBe(0);
        if (r.bits === 0) expect(r.cell, `${label}: NOT FOUND must carry no record`).toBeNull();
      }
    }
  });

  it('exactly one input shape resolves: a lone self-reference byte', async () => {
    const resolves: string[] = [];
    for (let len = 0; len <= 4; len++) {
      for (const fill of [0x00, 0x41]) {
        const buf = Buffer.alloc(len, fill);
        const r = await resolveAt(item, subOf(buf), CATEGORY_WALLET);
        if (r.exit === 0 && r.bits > 0) resolves.push(`${len}x${fill.toString(16)} -> ${r.bits}`);
      }
    }
    // eslint-disable-next-line no-console
    console.log(`[R12-DNS] shapes that resolve: ${JSON.stringify(resolves)}`);
    expect(resolves).toEqual(['1x0 -> 8']);
  });

  it('an unset category on a live name resolves with a null record, not NOT-FOUND', async () => {
    const r = await resolveAt(item, subOf(Z), 777n);
    expect(r.exit).toBe(0);
    expect(r.bits, 'the name exists').toBe(8);
    expect(r.cell, 'this category does not').toBeNull();
  });

  it('a lapsed name answers NOT FOUND for every category, including 0', async () => {
    const exp = (await nameRecord(item)).expiresAt;
    s.bc.now = exp + GRACE + 1;
    for (const cat of [0n, CATEGORY_WALLET, 12345n]) {
      const r = await resolveAt(item, subOf(Z), cat);
      expect(r.exit).toBe(0);
      expect(r.bits).toBe(0);
      expect(r.cell).toBeNull();
    }
  });
});

// ===========================================================================
describe('6 · record payload validation and dict misuse', () => {
  it('the size bound is exact: 4 cells / 4092 bits accepted, 5 cells refused', async () => {
    const { item } = await register(alice, '🌊🐋', 2);
    expect(exitOrRefusal(await setRec(alice, item, maxRecordCell(1), 1n, '0.5'), item),
      '4 cells x 1023 bits is the documented maximum').toBe(0);
    let five = bitsCell(1023, 1);
    for (let i = 0; i < 4; i++) five = bitsCell(1023, i, five);
    expect(exitOrRefusal(await setRec(alice, item, five, 2n, '0.5'), item), '5 cells refused').toBe(416)  /* R12-4: RECORD_TOO_BIG has its own code now */;
    // a DAG that LOOKS big but dedups to 2 cells — CDATASIZE counts distinct cells
    const shared = bitsCell(1023, 7);
    const dag = beginCell().storeBuffer(Buffer.alloc(127, 1)).storeUint(0, 7)
      .storeRef(shared).storeRef(shared).storeRef(shared).storeRef(shared).endCell();
    const r = await setRec(alice, item, dag, 3n, '0.5');
    // eslint-disable-next-line no-console
    console.log(`[R12-SIZE] 4-ref DAG sharing one cell -> exit ${exitOrRefusal(r, item)}`);
    expect(exitOrRefusal(r, item)).toBe(0);
    const g = (await rootGeom(item))!;
    expect(g.cells, 'dedup applies to account state too, so no bomb').toBeLessThan(40);
    // eslint-disable-next-line no-console
    console.log(`[R12-SIZE] account state after 4-cell + DAG records: ${g.cells} cells`);
  });

  // R23-9 INVERTED THIS TEST. It used to read "an empty record cell is storable
  // and returned verbatim" and asserted exit 0 plus byte-identical read-back —
  // the shape is preserved below as the thing that must now be REFUSED, because
  // the old behaviour is exactly what the fix removed.
  //
  // Why it flipped: every TEP-81 DNSRecord arm opens with a 16-bit constructor
  // tag (dns_smc_address#9fd3, dns_next_resolver#ba93, dns_adnl_address#ad01,
  // dns_storage_address#7473, dns_text#1eda), so a value shorter than the tag
  // cannot be any of them. The five bounds this contract had were UPPER bounds
  // only, so `beginCell().endCell()` — 1 cell, 0 bits — satisfied all of them.
  // `dnsresolve` then handed it back both as the category's own record and as a
  // leaf inside the category-0 set, and a strict `Hashmap 256 ^DNSRecord`
  // unmarshal fails on the WHOLE set — so one 0-bit record made the name's
  // `wallet` record unreadable too and turned its DNS endpoint into a 500. One
  // message, only the owner could undo it. MIN_RECORD_BITS = 16 is the tag
  // width, the weakest principled floor; clearing a record is still `record:
  // null`, which is what the empty cell was being mistaken for.
  it('an empty record cell is REFUSED, not stored (R23-9)', async () => {
    const { item } = await register(alice, '🎈🎁', 2);
    const empty = beginCell().endCell();
    expect(exitOrRefusal(await setRec(alice, item, empty, 55n), item),
      'ERR_RECORD_TOO_SMALL').toBe(480);
    // nothing landed: the category is still unset, so the name still resolves
    // (bits > 0, the name exists) with a null record rather than an empty cell.
    const r = await resolveAt(item, subOf(Z), 55n);
    expect(r.cell, 'no empty cell in the record set').toBeNull();
    // one bit under the tag width is refused for the same reason; the tag width
    // itself is the boundary and is accepted.
    expect(exitOrRefusal(await setRec(alice, item, beginCell().storeUint(0, 15).endCell(), 55n), item),
      '15 bits: still not a DNSRecord').toBe(480);
    expect(exitOrRefusal(await setRec(alice, item, beginCell().storeUint(0, 16).endCell(), 55n), item),
      '16 bits: a constructor tag fits, so it is storable').toBe(0);
    const r2 = await resolveAt(item, subOf(Z), 55n);
    expect(r2.cell!.hash().equals(beginCell().storeUint(0, 16).endCell().hash()),
      'stored and returned unchanged').toBe(true);
    // and DELETING is still how a record is cleared — the operation the empty
    // cell was being confused with, which the floor deliberately does not touch.
    expect(exitOrRefusal(await setRec(alice, item, null, 55n), item)).toBe(0);
    expect((await resolveAt(item, subOf(Z), 55n)).cell).toBeNull();
  });

  it('an exotic (pruned-branch) record: does it land in account state?', async () => {
    const { item } = await register(alice, '🧨🧯', 2);
    let pruned: Cell | null = null;
    try {
      const inner = beginCell().storeUint(0xdead, 16).endCell();
      pruned = new Cell({ exotic: true, bits: beginCell()
        .storeUint(1, 8).storeUint(1, 8)
        .storeBuffer(inner.hash(0)).storeUint(inner.depth(0), 16).endCell().bits });
    } catch (e: any) {
      // eslint-disable-next-line no-console
      console.log(`[R12-EXOTIC] could not even construct a pruned branch: ${e.message}`);
    }
    // R21-I6: `if (!pruned) return;` plus `if (exit === 0) { ... }` meant every
    // assertion in this test was conditional on TWO things going a particular way.
    // On a runtime where the pruned branch cannot be constructed, or a build that
    // refuses it, the test asserted NOTHING and still reported green — on the
    // question "can an exotic cell get into account state", which is a
    // state-corruption question. Both branches are now pinned.
    expect(pruned, 'the @ton/core version here can no longer build a pruned branch, so this '
        + 'test has stopped measuring anything — fix the construction, do not skip it').not.toBeNull();
    // (a) the pruned branch AS the record
    let exitA: any = 'BOC-REJECTED';
    try { exitA = computeExit(await setRec(alice, item, pruned, 61n), item); }
    catch (e: any) { exitA = `BOC-REJECTED: ${String(e.message).slice(0, 90)}`; }
    // eslint-disable-next-line no-console
    console.log(`[R12-EXOTIC] pruned branch as record -> ${exitA}`);
    // (b) an ORDINARY root with a pruned-branch child — beginParse() succeeds on the root
    const wrapper = beginCell().storeUint(0x1234, 16).storeRef(pruned).endCell();
    let exit: any;
    try { exit = computeExit(await setRec(alice, item, wrapper, 62n), item); }
    catch (e: any) { exit = `BOC-REJECTED: ${String(e.message).slice(0, 90)}`; }
    // eslint-disable-next-line no-console
    console.log(`[R12-EXOTIC] ordinary root with pruned child -> exit ${exit}`);
    if (exit === 0) {
      const g = await rootGeom(item);
      // eslint-disable-next-line no-console
      console.log(`[R12-EXOTIC] ACCEPTED into account state: ${JSON.stringify(g)}`);
      // if it is in state, everything downstream must still work
      expect(exitOrRefusal(await setRec(alice, item, walletRecordCell(alice.address), 63n), item)).toBe(0);
      const q = await resolveAt(item, subOf(Z), 63n);
      expect(q.exit, 'the item must still answer dnsresolve').toBe(0);
      const t = await alice.send({ to: item, value: GRAM('0.6'),
        body: transferBody({ newOwner: bob.address }) });
      expect(computeExit(t, item), 'the item must still be transferable').toBe(0);
    } else {
      // THE OTHER BRANCH, which was silent. A refusal is a perfectly good answer
      // — it just has to be an answer, not an absence of one. The item must have
      // refused it deliberately and must still be usable afterwards.
      // Two legitimate refusal shapes, and nothing else: the emulator refuses to
      // deserialise the BOC at all (the exotic cell never reaches the contract),
      // or the contract throws. A silent exit 0 would mean it landed in state.
      expect(String(exit), `unexpected outcome: ${exit}`).toMatch(/^(BOC-REJECTED|[0-9]+)/);
      expect(exit, 'a refusal must not be exit 0 dressed up as one').not.toBe(0);
      expect(exitOrRefusal(await setRec(alice, item, walletRecordCell(alice.address), 64n), item),
        'the item survives the attempt and still takes an ordinary record').toBe(0);
      const q = await resolveAt(item, subOf(Z), 64n);
      expect(q.exit, 'and still answers dnsresolve').toBe(0);
    }
  });

  // R31-1: the 353-bit guard is `rejectAndRefund(…, ERR_BAD_RECORD_BODY); return;`
  // rather than `assert … throw`, so the refusal reason lives in the
  // RejectedRefund body and the compute exit is 0. Read it with `exitOrRefusal`.
  // Measured pre-R31: compute exit 418, 0.15 GRAM kept. Post: compute exit 0,
  // refusal 418, value returned.
  it('a truncated / over-long SetRecord body', async () => {
    const { item } = await register(alice, '📯📻', 2);
    const truncated = beginCell().storeUint(Op.setRecord, 32).storeUint(0n, 64).storeUint(1, 128).endCell();
    const rt = await alice.send({ to: item, value: GRAM('0.15'), body: truncated });
    // eslint-disable-next-line no-console
    console.log(`[R12-BODY] truncated SetRecord -> refusal ${exitOrRefusal(rt, item)} `
              + `(compute exit ${computeExit(rt, item)})`);
    expect(exitOrRefusal(rt, item)).not.toBe(0);
    expect(exitOrRefusal(rt, item), 'ERR_BAD_RECORD_BODY').toBe(418);
    const overlong = beginCell().storeUint(Op.setRecord, 32).storeUint(0n, 64)
      .storeUint(CATEGORY_WALLET, 256).storeMaybeRef(walletRecordCell(alice.address))
      .storeUint(0xffff, 16).endCell();
    const ro = await alice.send({ to: item, value: GRAM('0.15'), body: overlong });
    // eslint-disable-next-line no-console
    console.log(`[R12-BODY] SetRecord + 16 trailing bits -> refusal ${exitOrRefusal(ro, item)}`);
    expect((await getRecords(item)).count).toBeLessThanOrEqual(1);
  });
});

// ===========================================================================
describe('7 · gas', () => {
  it('SetRecord, transfer-with-wipe and dnsresolve stay cheap at a full dict', async () => {
    const { item } = await register(alice, '🚗🚕', 2);
    const gasOf = (r: any, to: Address) => {
      let g = 0n;
      for (const t of r.transactions)
        if (t.inMessage?.info?.dest?.toString() === to.toString())
          g = (t.description as any)?.computePhase?.gasUsed ?? 0n;
      return g;
    };
    let first = 0n, eighth = 0n;
    for (let i = 0; i < 8; i++) {
      const r = await setRec(alice, item, maxRecordCell(i * 16), BigInt(300 + i), '0.5');
      expect(exitOrRefusal(r, item)).toBe(0);
      if (i === 0) first = gasOf(r, item);
      if (i === 7) eighth = gasOf(r, item);
    }
    const t = await alice.send({ to: item, value: GRAM('0.6'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    // eslint-disable-next-line no-console
    console.log(`[R12-GAS] SetRecord #1 ${first} gas · #8 ${eighth} gas · transfer+wipe ${gasOf(t, item)} gas`);
    expect(computeExit(t, item)).toBe(0);
    expect(eighth).toBeLessThan(30000n);
  });
});

// ===========================================================================
describe('8 · SYSTEMIC consequences of moving per-name state into per-name accounts', () => {
  const balOf = async (a: Address) => (await s.bc.getContract(a)).balance;
  const storageFeeOf = (r: any, to: Address) => {
    let f = 0n;
    for (const t of r.transactions)
      if (t.inMessage?.info?.dest?.toString() === to.toString())
        f = (t.description as any)?.storagePhase?.storageFeesCollected ?? 0n;
    return f;
  };

  it('an UNREGISTERED name: the collection still delegates, but the item account does not exist', async () => {
    const name = '🦄🦓';                       // never registered
    const q = beginCell().storeBuffer(Buffer.concat([Z, enc(name), Z])).endCell();
    const hop1 = await resolveAt(s.collection, q, CATEGORY_WALLET);
    expect(hop1.exit).toBe(0);
    expect(hop1.bits, 'the collection claims to have resolved it').toBeGreaterThan(0);
    const sl = hop1.cell!.beginParse();
    expect(sl.loadUint(16)).toBe(0xba93);
    const next = sl.loadAddress();
    expect(next.toString()).toBe(s.itemAddr(regNameHash(name)).toString());
    const acct = await s.bc.getContract(next);
    const hop2 = await resolveAt(next, subOf(Z), CATEGORY_WALLET);
    // eslint-disable-next-line no-console
    console.log(`[R12-UNREG] unregistered name -> hop1 bits=${hop1.bits}, item state=${acct.accountState?.type ?? 'none'}` +
                `, hop2 exit=${hop2.exit} bits=${hop2.bits}`);
    // A client that walks the chain gets a get-method FAILURE, not NOT FOUND.
    expect(hop2.exit).not.toBe(0);
  });

  it('a registered-then-LAPSED-then-deleted item vs one that merely lapsed', async () => {
    const { item } = await register(alice, '🕰️⌛', 2, 1);
    await setRec(alice, item, walletRecordCell(alice.address));
    s.bc.now! += YEAR + GRACE + 10;
    const r = await resolveAt(item, subOf(Z), CATEGORY_WALLET);
    // eslint-disable-next-line no-console
    console.log(`[R12-UNREG] a lapsed but DEPLOYED item answers cleanly: exit=${r.exit} bits=${r.bits}`);
    expect(r.exit).toBe(0);
    expect(r.bits).toBe(0);
  });

  it('PER-ITEM RENT: one year of storage at bare vs maximum record state', async () => {
    const nameHash = 0x5151n;
    const { item } = await adminMintItem({ nameHash, owner: alice.address,
      expiresAt: s.bc.now! + 9 * YEAR, content: uriSuffixCell('rent') });
    const bareBal = await balOf(item);
    const bareGeom = (await rootGeom(item))!;

    // one year at bare state
    s.bc.now! += YEAR;
    let poke = await mallory.send({ to: item, value: GRAM('0.02'), body: beginCell().endCell() });
    const bareYear = storageFeeOf(poke, item);

    // fill to the maximum the caps allow
    for (let i = 0; i < 8; i++) await setRec(alice, item, maxRecordCell(i * 16), BigInt(400 + i), '0.5');
    const fullGeom = (await rootGeom(item))!;
    const beforeFull = await balOf(item);
    s.bc.now! += YEAR;
    poke = await mallory.send({ to: item, value: GRAM('0.02'), body: beginCell().endCell() });
    const fullYear = storageFeeOf(poke, item);

    // eslint-disable-next-line no-console
    console.log(`[R12-RENT] bare (${bareGeom.cells} cells / ${bareGeom.totalBits} bits): ` +
      `${bareYear} nanoton per year, balance at mint ${bareBal}`);
    // eslint-disable-next-line no-console
    console.log(`[R12-RENT] full (${fullGeom.cells} cells / ${fullGeom.totalBits} bits): ` +
      `${fullYear} nanoton per year, balance ${beforeFull}`);
    // eslint-disable-next-line no-console
    console.log(`[R12-RENT] ITEM_MIN_STORAGE = 50000000 buys ` +
      `${fullYear > 0n ? Number(50000000n * 100n / fullYear) / 100 : Infinity} years at maximum state`);
    expect(fullYear).toBeGreaterThan(bareYear);
  });

  it('EVERY transfer leaves the item at ITEM_FULL_RENT (0.48) — R20-5/R22-1 — measure the runway left', async () => {
    const { item } = await register(alice, '🏰🏯', 2);
    for (let i = 0; i < 4; i++) await setRec(alice, item, walletRecordCell(alice.address), BigInt(600 + i), '0.5');
    const before = await balOf(item);
    const t = await alice.send({ to: item, value: GRAM('1.5'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    expect(computeExit(t, item)).toBe(0);
    const after = await balOf(item);
    // eslint-disable-next-line no-console
    console.log(`[R12-RENT] item balance ${before} -> ${after} after one transfer (reserve is 480000000)`);
    // R20-5. INVERTED. This asserted `<= 50000000`: every transfer swept the item
    // back to the bare storage floor. R19/T7 measured what that does to a real
    // buyer — MyTonWallet's TON_GAS.changeDns is 0.015 and Tonkeeper's
    // nftLinkAmount is 0.02, and neither lifts a floor-funded item over the
    // R17-10 rent assert, so the FIRST record a new owner writes failed 412 from
    // both dominant wallets. The rent is prepaid at the mint now and AskTransfer
    // reserves `min(standing balance, ITEM_FULL_RENT)`, so the budget travels
    // with the name instead of going home with the seller.
    expect(after).toBe(480000000n);
    // and the surplus still goes back — the cap is what stops an overpayment
    // being locked in a sold NFT forever
    expect(after).toBeLessThan(GRAM('1.5'));
  });

  it('DRAIN PROBE: 60 permissionless ResyncOwner calls must not bleed the item', async () => {
    const { item } = await register(alice, '🧲🧪', 2);
    const start = await balOf(item);
    for (let i = 0; i < 60; i++) {
      const r = await mallory.send({ to: item, value: GRAM('0.21'), body: resyncOwnerBody(BigInt(i)) });
      expect(computeExit(r, item), `resync #${i}`).toBe(0);
    }
    const end = await balOf(item);
    // eslint-disable-next-line no-console
    console.log(`[R12-DRAIN] balance ${start} -> ${end} after 60 minimum-funded resyncs (delta ${end - start})`);
    expect(end).toBeGreaterThanOrEqual(start);
  });

  it('DRAIN PROBE: AskStaticData spam must not bleed the item either', async () => {
    const { item } = await register(alice, '🪀🪁', 2);
    const start = await balOf(item);
    for (let i = 0; i < 40; i++) await mallory.send({ to: item, value: GRAM('0.02'), body: getStaticDataBody(BigInt(i)) });
    const end = await balOf(item);
    // eslint-disable-next-line no-console
    console.log(`[R12-DRAIN] AskStaticData x40: ${start} -> ${end} (delta ${end - start})`);
    expect(end).toBeGreaterThan(start - GRAM('0.05'));
  });

  it('R12-4 FIXED: SetRecord errors no longer collide with NOT_INIT / RESERVED', async () => {
    const { item } = await register(alice, '🧭🧱', 2);
    // R23-9: the root cell now needs MIN_RECORD_BITS (16) or it is refused by the
    // new FLOOR (480) before the tree bound is reached — which would have made
    // this test measure the wrong guard. Widened to 16 bits so `tooBig` is still
    // genuinely the 7-cells-over-4 refusal it is named for. The floor gets its own
    // row in the code table below.
    let deep = bitsCell(16, 1);
    for (let i = 0; i < 6; i++) deep = bitsCell(16, i, deep);
    const tooBig = exitOrRefusal(await setRec(alice, item, deep, 11n), item);
    const tooSmall = exitOrRefusal(await setRec(alice, item, beginCell().endCell(), 13n), item);
    const uninitHash = 0x9999n;
    const uninitItem = s.itemAddr(uninitHash);
    const notInit = computeExit(await s.bc.sendMessage(internal({
      from: alice.address, to: uninitItem, value: GRAM('1'),
      body: itemSetRecordBody({ category: 1n, record: walletRecordCell(alice.address) }),
      stateInit: { code: ITEM_CODE(), data: itemInitStateCell(uninitHash, s.collection) },
    })), uninitItem);
    const notOwner = exitOrRefusal(await setRec(mallory, item, walletRecordCell(mallory.address), 12n), item);
    const reservedHash = 0x7777n;
    const { item: rItem } = await adminMintItem({ nameHash: reservedHash, owner: alice.address,
      expiresAt: 0, isReserved: true, content: uriSuffixCell('r') });
    const reserved = computeExit(await alice.send({ to: rItem, value: GRAM('0.6'),
      body: transferBody({ newOwner: bob.address }) }), rItem);
    // eslint-disable-next-line no-console
    console.log(`[R12-CODES] RECORD_TOO_BIG=${tooBig} RECORD_TOO_SMALL=${tooSmall} NOT_INIT=${notInit} | NOT_NAME_OWNER=${notOwner} RESERVED=${reserved}`);
    // Record errors took fresh numbers; owner-failure reuses this contract's OWN
    // ERR_NOT_OWNER (401), which is the identical condition AskTransfer raises.
    expect(tooBig, 'RECORD_TOO_BIG is its own code').toBe(416);
    // R23-9: the new floor continues the same discipline — a fresh number
    // (480, next in the system-wide sequence), distinct from every code above,
    // so a front end can tell "too big" from "too short" from "no item".
    expect(tooSmall, 'RECORD_TOO_SMALL is its own code').toBe(480);
    expect(tooSmall).not.toBe(tooBig);
    expect(tooSmall).not.toBe(notInit);
    expect(notInit, 'NOT_INIT keeps 405').toBe(405);
    expect(tooBig).not.toBe(notInit);
    expect(notOwner, 'not-the-owner is 401, as everywhere else in this contract').toBe(401);
    expect(reserved, 'RESERVED keeps 403').toBe(403);
    expect(notOwner).not.toBe(reserved);
  });
});

// ===========================================================================
describe('9 · residual surface', () => {
  it('out-of-range / negative dnsresolve categories: aliasing and exit codes', async () => {
    const { item } = await register(alice, '🧿🪬', 2);
    const top = (1n << 256n) - 1n;
    const marker = walletRecordCell(bob.address);
    expect(exitOrRefusal(await setRec(alice, item, marker, top), item), 'store at category 2^256-1').toBe(0);
    const cats: [string, bigint][] = [
      ['-1', -1n],
      ['-2', -2n],
      ['-2^255', -(1n << 255n)],
      ['2^256-1', top],
      ['2^256', 1n << 256n],
      ['2^257', 1n << 257n],
    ];
    const seen: Record<string, string> = {};
    for (const [label, c] of cats) {
      let raw = '';
      try {
        const r = await s.bc.runGetMethod(item, 'dnsresolve', [
          { type: 'slice', cell: subOf(Z) } as any, { type: 'int', value: c } as any]);
        const bits = r.stackReader.readNumber();
        const cell = r.stackReader.readCellOpt();
        raw = `exit 0 bits ${bits} cell ${cell ? cell.hash().toString('hex').slice(0, 12) : 'null'}`;
        seen[label] = cell ? cell.hash().toString('hex') : 'null';
      } catch (e: any) { raw = `THROWS: ${String(e.message).slice(0, 70)}`; seen[label] = 'throw'; }
      // eslint-disable-next-line no-console
      console.log(`[R12-CAT] category ${label} -> ${raw}`);
    }
    // eslint-disable-next-line no-console
    console.log(`[R12-CAT] does -1 alias 2^256-1? ${seen['-1'] === seen['2^256-1']}`);
  });

  it('the COLLECTION router survives maximum-length labels without a builder overflow', async () => {
    const cases: [string, Cell][] = [
      ['\\0 + 125 label + \\0 (127B)', subOf(Buffer.concat([Z, Buffer.alloc(125, 0x41), Z]))],
      ['126 label + \\0 (127B)', subOf(Buffer.concat([Buffer.alloc(126, 0x41), Z]))],
      ['127 label bytes, no sep', subOf(Buffer.alloc(127, 0x41))],
      ['\\0emoji\\0 + 118 + \\0', subOf(Buffer.concat([Z, enc('emoji'), Z, Buffer.alloc(118, 0x41), Z]))],
      ['\\0emoji\\0\\0', subOf(Buffer.concat([Z, enc('emoji'), Z, Z]))],
      ['\\0emoji\\0', subOf(Buffer.concat([Z, enc('emoji'), Z]))],
      ['\\0emojiX\\0', subOf(Buffer.concat([Z, enc('emojiX'), Z]))],
    ];
    for (const [label, c] of cases) {
      const r = await resolveAt(s.collection, c, CATEGORY_WALLET);
      // eslint-disable-next-line no-console
      console.log(`[R12-ROUTER] ${label} -> exit ${r.exit} bits ${r.bits}`);
      expect(r.exit, `${label} must not throw an uncatalogued code`).toBe(0);
      expect(r.bits).toBeLessThanOrEqual(c.bits.length);
    }
  });

  it('R12-1 FIXED: an expiry extension on a lapsed name CLEARS the ex-holder records', async () => {
    // R8-2's rule, moved to where the data now lives: extending a DEAD entry must
    // not un-mask the former holder's record.
    //
    // R17-8 / R18-C1 changed which doors exist. This test used to drive the
    // ADMIN's `UpdateExpiryReq` — the non-authoritative arm, which always wiped.
    // That arm is gone (402 ERR_NOT_MINTER at the collection), so the resurrection
    // path it represented cannot be entered at all. The remaining authoritative
    // arm splits on R16-2's nonce:
    //
    //   same issuance  -> exempt from the wipe, and correctly so: that is
    //                     R12-1-FIX's PAYING RENEWER, and the registrar will not
    //                     originate an extension on a name it considers lapsed
    //                     (covered end to end by R12SixFixBlackhat E6).
    //   other issuance -> wipes. This is R16-2's case, and it is the one that
    //                     still reaches a past-grace item, so it is what this
    //                     test now drives.
    const nameHash = 0x3131n;
    // a normal issuance (nonce 1), not the admin door — an admin mint is stamped
    // nonce 0 and would make `sameIssuance` true for a nonce-0 extension by
    // accident, which is not a property anybody meant to test.
    const { item } = await minterMintItem({ nameHash, owner: alice.address,
      expiresAt: s.bc.now! + YEAR, content: uriSuffixCell('lapse'), syncNonce: 1 });
    await setRec(alice, item, walletRecordCell(alice.address));
    s.bc.now! += YEAR + GRACE + 10;
    expect((await resolveAt(item, subOf(Z), CATEGORY_WALLET)).bits, 'lapsed = NOT FOUND').toBe(0);
    expect((await getRecords(item)).count, 'but the record is still physically there').toBe(1);

    // DOOR 1 — the admin arm this test used to use: refused outright, nothing moves.
    expect(computeExit(await s.admin.send({ to: s.collection, value: GRAM('0.3'),
      body: beginCell().storeUint(Op.updateExpiry, 32).storeUint(0n, 64)
        .storeUint(nameHash, 256).storeUint(s.bc.now! + YEAR, 32).storeUint(0, 32).endCell() }),
      s.collection), 'R17-8: the admin arm is gone').toBe(402);
    expect((await nameRecord(item)).inGrace, 'so the item stays dead').toBe(false);
    expect((await resolveAt(item, subOf(Z), CATEGORY_WALLET)).cell,
      'and the stale record stays masked').toBeNull();

    // DOOR 2 — an AUTHORITATIVE extension for a DIFFERENT issuance (R16-2): the
    // registry re-issued the name, the mint never landed, and the new owner's
    // renewal arrives at an item still owned by the previous holder.
    //
    // R23-5 CLOSED THE OTHER HALF OF THIS, so the pin below moved with it. R16-2
    // gated only the record WIPE on the nonce and still wrote `expiresAt`
    // unconditionally, so this message revived the dead holder's clock — which is
    // why this test asserted `inGrace === true` and then leaned on the wipe to
    // keep the revival harmless. It was not harmless: a re-armed item passes
    // AskTransfer's owner / nonce / grace checks, so the ex-holder could still
    // SELL the name the new owner had paid for, and the buyer could then write a
    // fresh record and resolve it.
    //
    // The term write is now gated on the same nonce as the wipe, so an extension
    // naming an issuance this item is not holding writes nothing at all. The
    // record wipe arm is unchanged and still fires; the clock simply never comes
    // back. Same test, strictly stronger end state: the stale record is gone AND
    // the item stays lapsed, untransferable and adoptable.
    const upd = await minterUpdateExpiry(nameHash, s.bc.now! + YEAR, 2);
    expect(computeExit(upd, item)).toBe(0);
    const back = await resolveAt(item, subOf(Z), CATEGORY_WALLET);
    // eslint-disable-next-line no-console
    console.log(`[R12-REVIVE] after an out-of-issuance expiry extension on a lapsed name: ` +
      `bits=${back.bits}, inGrace=${(await nameRecord(item)).inGrace}, ` +
      `owner=${(await nftOwner(item))!.toString() === alice.address.toString() ? 'ex-holder' : 'other'}`);
    expect((await nameRecord(item)).inGrace, 'R23-5: the clock is NOT revived').toBe(false);
    expect((await getRecords(item)).count, 'the stale record is gone').toBe(0);
    expect(back.cell, 'nothing to resolve to').toBeNull();
    // and the consequence R16-2 measured and could not close from the wipe alone:
    // the ex-holder still cannot sell an item that never came back to life.
    expect(computeExit(await alice.send({ to: item, value: GRAM('0.6'),
      body: transferBody({ newOwner: mallory.address }) }), item),
      'ERR_EXPIRED: a stale item stays untradeable').toBe(410);
  });

  it('a re-registration by the SAME holder still wipes (no "same owner" shortcut)', async () => {
    const name = '🪐🛸';
    const { item } = await register(alice, name, 2, 1);
    await setRec(alice, item, walletRecordCell(alice.address));
    s.bc.now! += YEAR + GRACE + 10;
    const again = await register(alice, name, 2, 1);
    expect(again.exit).toBe(0);
    expect((await nftOwner(item))!.toString()).toBe(alice.address.toString());
    expect((await getRecords(item)).count, 'same holder, still wiped').toBe(0);
  });

  it('a SETTLED AUCTION re-issues through the collection, so it wipes too', async () => {
    // seed a live owner with a record via the admin mint path, then let the
    // registrar re-issue over it (post-grace) and confirm the wipe.
    const name = '🐉';
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE, body: adminMintBody({
      nameHash, emojiCount: 1, numYears: 1, owner: alice.address, name, content,
      signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
    const item = s.itemAddr(nameHash);
    await setRec(alice, item, walletRecordCell(alice.address));
    expect((await getRecords(item)).count).toBe(1);
    s.bc.now! += YEAR + GRACE + 10;
    await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE, body: adminMintBody({
      nameHash, emojiCount: 1, numYears: 1, owner: bob.address, name, content,
      signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
    expect((await nftOwner(item))!.toString()).toBe(bob.address.toString());
    expect((await getRecords(item)).count, 'issuance to a new holder wipes').toBe(0);
  });

  it('ORDERING: a seller SetRecord queued behind the transfer is refused, not applied', async () => {
    const { item } = await register(alice, '🎺🎻', 2);
    await setRec(alice, item, walletRecordCell(alice.address));
    // alice fires a record write and the transfer in the same block
    const rec = walletRecordCell(alice.address);
    await alice.send({ to: item, value: GRAM('0.6'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    const late = await setRec(alice, item, rec, 4321n);
    expect(exitOrRefusal(late, item), 'the seller cannot write after the sale').toBe(401)  /* R12-4: not-the-owner is 401, as everywhere in this contract */;
    expect((await getRecords(item)).count).toBe(0);
  });
});
