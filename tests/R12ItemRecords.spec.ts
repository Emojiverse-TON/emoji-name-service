// R12ItemRecords.spec.ts — records now live in the per-name NFT item (.ton's
// architecture), not in one shared resolver contract.
//
// WHY: a TON hashmap with 256-bit keys is a Patricia trie — N leaves + N-1 branch
// nodes ≈ 2 cells per entry regardless of value size — and an account's state is
// capped at 65,536 cells. A resolver entry carrying a wallet record measured 4
// cells, capping resolution near 16,000 names, and the failure was SILENT
// (action-phase abort: registration succeeds, dnsresolve says NOT FOUND).
//
// This suite proves the replacement is correct on the three axes that matter:
//   A. the DNS walk really reaches the item and returns the holder's record
//   B. the security properties survive the move (wipe on transfer, lapse, auth)
//   C. per-name state no longer accumulates in ANY shared contract
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, YEAR, GRACE, exitOrRefusal as exitOf, Stack, ITEM_CODE, sigUntil, ADMIN_PATH_VALUE } from './_fixture';
import {
  regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, renewV2Body,
  signAttestationV2, setNftCollectionBody, adminMintBody, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import { itemSetRecordBody, transferBody, itemAddress , announceMinterBody } from '../wrappers/EmojiNft';
import { walletRecordCell, CATEGORY_WALLET, parseWalletRecord } from '../wrappers/EmojiResolverV2';

const DNS_NEXT_RESOLVER = 0xba93;

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;
let mallory: SandboxContract<TreasuryContract>;

/** count unique cells in a tree — the thing TON's 65,536 ceiling applies to */
function countCells(root: Cell): number {
  const seen = new Set<string>();
  const stack = [root];
  while (stack.length) {
    const c = stack.pop()!;
    const h = c.hash().toString('hex');
    if (seen.has(h)) continue;
    seen.add(h);
    for (const r of c.refs) stack.push(r);
  }
  return seen.size;
}
async function stateCells(addr: Address): Promise<number> {
  const acct = await s.bc.getContract(addr);
  const data = (acct.account?.account?.storage?.state as any)?.state?.data as Cell | undefined;
  return data ? countCells(data) : 0;
}

/** one hop of a TEP-81 walk */
async function resolveAt(addr: Address, subdomain: Buffer, category: bigint) {
  const r = await s.bc.runGetMethod(addr, 'dnsresolve', [
    { type: 'slice', cell: beginCell().storeBuffer(subdomain).endCell() } as any,
    { type: 'int', value: category } as any,
  ]);
  return { bits: r.stackReader.readNumber(), cell: r.stackReader.readCellOpt(), exit: r.exitCode };
}
/** parse a dns_next_resolver record into the address it points at */
function nextResolverOf(c: Cell | null): Address | null {
  if (!c) return null;
  const sl = c.beginParse();
  if (sl.remainingBits < 16) return null;
  if (sl.loadUint(16) !== DNS_NEXT_RESOLVER) return null;
  return sl.loadAddress();
}
const Z = Buffer.from([0]);
const enc = (sNm: string) => Buffer.from(sNm, 'utf8');
/** model A — a zone-table client: "\0<label>\0" */
const modelA = (name: string) => Buffer.concat([Z, enc(name), Z]);
/** model B — a root-walking client: "\0emoji\0<label>\0" */
const modelB = (name: string) => Buffer.concat([Z, enc('emoji'), Z, enc(name), Z]);

/**
 * The full walk a wallet performs, ending at the item.
 * Returns the record the holder set, or null.
 */
async function walk(name: string, query: Buffer, category = CATEGORY_WALLET) {
  const hop1 = await resolveAt(s.collection, query, category);
  const next = nextResolverOf(hop1.cell);
  if (!next) return { hop1, next: null, record: null as Cell | null };
  // the client re-queries with ONLY the unresolved remainder
  const remainder = query.subarray(hop1.bits / 8);
  const hop2 = await resolveAt(next, remainder, category);
  return { hop1, next, remainder, hop2, record: hop2.cell };
}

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
  return { nameHash, exit: exitOf(res, s.registrar), item: s.itemAddr(nameHash) };
}
const setRec = (from: SandboxContract<TreasuryContract>, item: Address, rec: Cell | null) =>
  from.send({ to: item, value: GRAM('0.1'),
    body: itemSetRecordBody({ category: CATEGORY_WALLET, record: rec }) });

beforeEach(async () => {
  s = await deployStack({ fund: '80' });
  alice = await s.bc.treasury('alice');
  bob = await s.bc.treasury('bob');
  mallory = await s.bc.treasury('mallory');
  // NOTE: no AddResolver. The shared resolver stays deployed as a legacy contract
  // but is no longer part of the resolution path — that is the whole point of R12.
  await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
  // R24-4: staging is only half the wiring — the collection must acknowledge.
  await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
});

// ===========================================================================
describe('A · the DNS walk reaches the item and returns the holder record', () => {
  it('model A (zone-table clients): collection -> item -> wallet record', async () => {
    const name = '🚀🌙';
    const { nameHash, item, exit } = await register(alice, name, 2);
    expect(exit).toBe(0);
    await setRec(alice, item, walletRecordCell(alice.address));

    const w = await walk(name, modelA(name));
    // hop 1: the collection consumed "\0<label>" and left exactly the separator
    expect(w.next!.toString(), 'delegates to THIS NAME\'s item').toBe(item.toString());
    expect(w.hop1.bits).toBe(modelA(name).length * 8 - 8);
    expect(w.remainder).toEqual(Z);
    // hop 2: the item answers from its own storage
    expect(w.record, 'the item returned a record').not.toBeNull();
    expect(parseWalletRecord(w.record!).toString()).toBe(alice.address.toString());
  });

  it('model B (root-walking clients): the zone label is consumed too, same item', async () => {
    const name = '🎨🎭';
    const { item } = await register(alice, name, 2);
    await setRec(alice, item, walletRecordCell(alice.address));

    const w = await walk(name, modelB(name));
    expect(w.next!.toString()).toBe(item.toString());
    expect(w.hop1.bits, 'consumed "\\0emoji\\0<label>", left "\\0"').toBe(modelB(name).length * 8 - 8);
    expect(w.remainder).toEqual(Z);
    expect(parseWalletRecord(w.record!).toString()).toBe(alice.address.toString());
  });

  it('the delegated address is exactly get_nft_address_by_index — one name, one contract', async () => {
    const name = '🌊🐋';
    const { nameHash, item } = await register(alice, name, 2);
    const byIndex = (await s.bc.runGetMethod(s.collection, 'get_nft_address_by_index',
      [{ type: 'int', value: nameHash } as any])).stackReader.readAddress();
    const w = await walk(name, modelA(name));
    expect(w.next!.toString()).toBe(byIndex.toString());
    expect(byIndex.toString()).toBe(item.toString());
    // and it matches what an integrator computes off-chain from (code, index, collection)
    expect(itemAddress(ITEM_CODE(), nameHash, s.collection).toString()).toBe(item.toString());
  });

  it('category 0 returns the whole record dict; an unset category returns null', async () => {
    const name = '🔥🐍';
    const { item } = await register(alice, name, 2);
    await setRec(alice, item, walletRecordCell(alice.address));
    const all = await walk(name, modelA(name), 0n);
    expect(all.record, 'category 0 = the whole dict').not.toBeNull();
    const other = await walk(name, modelA(name), 12345n);
    expect(other.hop2!.bits, 'name resolved...').toBeGreaterThan(0);
    expect(other.record, '...but this category is unset').toBeNull();
  });

  it('a registered name with NO record resolves but points nowhere', async () => {
    const name = '⭐🌟';
    await register(alice, name, 2);
    const w = await walk(name, modelA(name));
    expect(w.hop2!.bits, 'resolved (the name exists)').toBeGreaterThan(0);
    expect(w.record, 'but the holder has set nothing').toBeNull();
  });
});

// ===========================================================================
describe('B · the security properties survived the move', () => {
  it('SELLING a name wipes the records in the same transaction', async () => {
    const name = '💎👑';
    const { item } = await register(alice, name, 2);
    await setRec(alice, item, walletRecordCell(alice.address));
    expect((await walk(name, modelA(name))).record).not.toBeNull();

    const t = await alice.send({ to: item, value: GRAM('0.6'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    expect(exitOf(t, item)).toBe(0);

    // the buyer owns it, and it no longer answers with the seller
    const w = await walk(name, modelA(name));
    expect(w.record, 'a sold name must never resolve to the seller').toBeNull();
    // ...and the seller can no longer write to it
    // R12-4: not-the-owner is 401 — the same code AskTransfer already raises for
    // the identical condition. It used to be 403, which collided with RESERVED.
    expect(exitOf(await setRec(alice, item, walletRecordCell(alice.address)), item)).toBe(401);
    // ...while the buyer can
    expect(exitOf(await setRec(bob, item, walletRecordCell(bob.address)), item)).toBe(0);
    expect(parseWalletRecord((await walk(name, modelA(name))).record!).toString())
      .toBe(bob.address.toString());
  });

  it('only the holder may write a record', async () => {
    const name = '🍀🍎';
    const { item } = await register(alice, name, 2);
    expect(exitOf(await setRec(mallory, item, walletRecordCell(mallory.address)), item)).toBe(401);
    expect((await walk(name, modelA(name))).record).toBeNull();
  });

  it('a LAPSED name stops resolving, and its former holder cannot write', async () => {
    const name = '🔔🔕';
    const { item } = await register(alice, name, 2, 1);
    await setRec(alice, item, walletRecordCell(alice.address));
    expect((await walk(name, modelA(name))).record).not.toBeNull();

    // inside grace: still resolves, still writable by the holder
    s.bc.now! += YEAR + 10;
    expect((await walk(name, modelA(name))).record, 'in grace, still live').not.toBeNull();
    expect(exitOf(await setRec(alice, item, walletRecordCell(alice.address)), item)).toBe(0);

    // past grace: nobody's
    s.bc.now! += GRACE;
    const w = await walk(name, modelA(name));
    expect(w.hop2!.bits, 'past expiry+grace: NOT FOUND').toBe(0);
    expect(w.record).toBeNull();
    expect(exitOf(await setRec(alice, item, walletRecordCell(alice.address)), item),
      'write access must not outlive ownership').toBe(406);
  });

  it('RE-registering a lapsed name gives the new holder a clean slate', async () => {
    const name = '🎉🥳';
    const { item } = await register(alice, name, 2, 1);
    await setRec(alice, item, walletRecordCell(alice.address));
    s.bc.now! += YEAR + GRACE + 10;

    const again = await register(bob, name, 2, 1);
    expect(again.exit).toBe(0);
    expect(again.item.toString(), 'same name, same item address, forever').toBe(item.toString());
    const w = await walk(name, modelA(name));
    expect(w.record, 'the previous holder\'s record must not survive re-issuance').toBeNull();
    expect(exitOf(await setRec(bob, item, walletRecordCell(bob.address)), item)).toBe(0);
  });

  it('RENEWING preserves the record (a renewal is not a change of owner)', async () => {
    const name = '🌈✨';
    const { nameHash, item } = await register(alice, name, 2, 1);
    await setRec(alice, item, walletRecordCell(alice.address));
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
      [{ type: 'int', value: 2n } as any, { type: 'int', value: 2n } as any]))
      .stackReader.readBigNumber();
    const r = await alice.send({ to: s.registrar, value: price + GRAM('0.6'),
      body: renewV2Body({ nameHash, numYears: 2 }) });
    expect(exitOf(r, s.registrar)).toBe(0);
    expect(parseWalletRecord((await walk(name, modelA(name))).record!).toString(),
      'a renewal must never cost the holder their record').toBe(alice.address.toString());
  });

  it('record size and category count stay bounded (V7-5 / V7-22 parity)', async () => {
    const name = '📮📭';
    const { item } = await register(alice, name, 2);
    // an oversized tree is refused
    // R23-9: a record's ROOT must now carry at least MIN_RECORD_BITS (16) — the
    // width of a TEP-81 constructor tag — so the 8-bit root this test used to
    // build is caught by the new FLOOR (480) before the tree bound is ever
    // reached. Rebuilt at 16 bits so it still measures what it was written to
    // measure: the whole-tree cell bound, at 416.
    let deep = beginCell().storeUint(0, 16).endCell();
    for (let i = 0; i < 6; i++) deep = beginCell().storeUint(0, 16).storeRef(deep).endCell();
    // R12-4: RECORD_TOO_BIG has its own code now (405 collided with NOT_INIT).
    expect(exitOf(await setRec(alice, item, deep), item)).toBe(416);
    // R23-9: the floor is a bound in its own right, with its own code. A value
    // shorter than a constructor tag is not any DNSRecord arm, and storing one
    // made the name's WHOLE record set unparseable for a strict reader.
    expect(exitOf(await setRec(alice, item, beginCell().storeUint(0, 15).endCell()), item),
      'one bit under the tag width is refused').toBe(480);
    expect(exitOf(await setRec(alice, item, beginCell().endCell()), item),
      'the empty cell is refused, not stored').toBe(480);
    // 8 categories fit; the 9th is refused
    for (let i = 0; i < 8; i++) {
      const r = await alice.send({ to: item, value: GRAM('0.1'),
        body: itemSetRecordBody({ category: BigInt(1000 + i), record: walletRecordCell(alice.address) }) });
      expect(exitOf(r, item), `category ${i} must fit`).toBe(0);
    }
    const ninth = await alice.send({ to: item, value: GRAM('0.1'),
      body: itemSetRecordBody({ category: 9999n, record: walletRecordCell(alice.address) }) });
    expect(exitOf(ninth, item)).toBe(407);
    // overwriting an existing category is always allowed
    const over = await alice.send({ to: item, value: GRAM('0.1'),
      body: itemSetRecordBody({ category: 1000n, record: walletRecordCell(bob.address) }) });
    expect(exitOf(over, item)).toBe(0);
  });

  it('hostile subdomains never over-claim or crash the item', async () => {
    const name = '🏦🏧';
    const { item } = await register(alice, name, 2);
    const cases: [string, Buffer][] = [
      ['empty', Buffer.alloc(0)],
      ['bare \\0', Z],
      ['two \\0', Buffer.concat([Z, Z])],
      ['a sub-subdomain', Buffer.concat([Z, enc('x'), Z])],
      ['unterminated', enc('abc')],
      ['0xff run', Buffer.from([0xff, 0xff, 0xff])],
    ];
    for (const [label, q] of cases) {
      const r = await resolveAt(item, q, CATEGORY_WALLET);
      expect(r.exit === 0 || r.exit === 70, `${label}: clean answer or throw 70`).toBe(true);
      if (r.exit === 0) {
        expect(r.bits, `${label}: never over-claims`).toBeLessThanOrEqual(q.length * 8);
        expect(r.bits % 8, `${label}: byte-aligned`).toBe(0);
      }
    }
  });
});

// ===========================================================================
describe('C · no shared contract grows with the namespace any more', () => {
  it('registering many names + records leaves the COLLECTION flat', async () => {
    const before = await stateCells(s.collection);
    const names = ['🚀🌙', '🎨🎭', '🌊🐋', '🔥🐍', '⭐🌟', '🍀🍎', '🎉🥳', '🌈✨'];
    for (const n of names) {
      const { item } = await register(alice, n, 2);
      await setRec(alice, item, walletRecordCell(alice.address));
    }
    const after = await stateCells(s.collection);
    // the collection is a router: it stores code + config, never per-name state
    expect(after - before, 'collection must not grow per name').toBe(0);
    // and every one of them resolves
    for (const n of names) {
      expect(parseWalletRecord((await walk(n, modelA(n))).record!).toString())
        .toBe(alice.address.toString());
    }
  });

  it('the legacy resolver is NOT in the resolution path and never written', async () => {
    const before = await stateCells(s.resolver);
    const name = '🐶🐱';
    const { nameHash, item } = await register(alice, name, 2);
    await setRec(alice, item, walletRecordCell(alice.address));
    expect(await stateCells(s.resolver) - before,
      'no AddResolver, so the shared resolver takes no per-name state').toBe(0);
    // it does not know this name...
    const known = (await s.bc.runGetMethod(s.resolver, 'name_owner',
      [{ type: 'int', value: nameHash } as any])).stackReader.readAddressOpt();
    expect(known).toBeNull();
    // ...while the item answers correctly
    expect(parseWalletRecord((await walk(name, modelA(name))).record!).toString())
      .toBe(alice.address.toString());
  });

  it('per-name record state lives in the item, and each item pays its own rent', async () => {
    const name = '🥇🥈';
    const { item } = await register(alice, name, 2);
    const bare = await stateCells(item);
    await setRec(alice, item, walletRecordCell(alice.address));
    const withRec = await stateCells(item);
    expect(withRec).toBeGreaterThan(bare);
    // the cost of a record is charged to ONE account holding ONE name, so it can
    // never accumulate toward a shared 65,536-cell ceiling.
    // eslint-disable-next-line no-console
    console.log(`\n[R12] item cells: ${bare} bare -> ${withRec} with a wallet record` +
                `  (the old shared resolver paid ~4 cells per name into ONE account)`);
    expect(withRec).toBeLessThan(20);
  });

  it('admin-minted singles resolve through the item too', async () => {
    const name = '👑';
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
      body: adminMintBody({ nameHash, emojiCount: 1, numYears: 1, owner: alice.address, name, content,
        signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
    const item = s.itemAddr(nameHash);
    await setRec(alice, item, walletRecordCell(alice.address));
    expect(parseWalletRecord((await walk(name, modelA(name))).record!).toString())
      .toBe(alice.address.toString());
  });
});
