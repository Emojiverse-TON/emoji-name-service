// R12FalloutAudit.spec.ts — AUDIT SCRATCHPAD (not a shipping suite).
//
// Reproduces, executably, the claims made in the R12 fallout audit about the
// NON-contract surface: deploy scripts, ops material, the shipped client and the
// legacy-resolver fan-out. Everything here asserts CURRENT behaviour so a reader
// can see which script/doc pins are now false.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell, Dictionary } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, YEAR, exitOrRefusal as exitOf, Stack, ITEM_CODE, sigUntil } from './_fixture';
import {
  regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
  signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../wrappers/EmojiRegistrarV4';
import { itemSetRecordBody, transferBody, itemAddress, setResolverBody , announceMinterBody } from '../wrappers/EmojiNft';
import {
  walletRecordCell, CATEGORY_WALLET, parseWalletRecord, setRecordBody, verifyPrimaryName,
} from '../wrappers/EmojiResolverV2';
import { resolve as clientResolve, CATEGORY_WALLET_HEX } from '../wrappers/tonDnsClient';

const DNS_NEXT_RESOLVER = 0xba93;
const NAME = '\u{1F680}\u{1F319}';   // 🚀🌙  (8 UTF-8 bytes)

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;

const Z = Buffer.from([0]);
const enc = (x: string) => Buffer.from(x, 'utf8');
const modelA = (n: string) => Buffer.concat([Z, enc(n), Z]);
const modelB = (n: string) => Buffer.concat([Z, enc('emoji'), Z, enc(n), Z]);

async function resolveAt(addr: Address, subdomain: Buffer, category: bigint) {
  const r = await s.bc.runGetMethod(addr, 'dnsresolve', [
    { type: 'slice', cell: beginCell().storeBuffer(subdomain).endCell() } as any,
    { type: 'int', value: category } as any,
  ]);
  return { bits: r.stackReader.readNumber(), cell: r.stackReader.readCellOpt(), exit: r.exitCode };
}
function nextOf(c: Cell | null): Address | null {
  if (!c) return null;
  const sl = c.beginParse();
  if (sl.remainingBits < 16 + 267) return null;
  if (sl.loadUint(16) !== DNS_NEXT_RESOLVER) return null;
  return sl.loadAddress();
}

async function register(buyer: SandboxContract<TreasuryContract>, name: string, count = 2, years = 1) {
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

/** Exactly the walk scripts/localnet-name.ts performs (its `walk()` fn, verbatim logic). */
async function localnetNameWalk(query: Buffer) {
  let at = s.collection, rest = query;
  for (let hop = 1; hop <= 6; hop++) {
    const r = await resolveAt(at, rest, CATEGORY_WALLET);
    if (r.bits <= 0) return { ok: false, why: 'NOT FOUND / threw', hop };
    if (r.bits > rest.length * 8) return { ok: false, why: 'OVER-CLAIM', hop };
    if (r.bits === rest.length * 8) {
      let tag = 0; let addr: Address | null = null;
      if (r.cell) { const p = r.cell.beginParse();
                    if (p.remainingBits >= 16) tag = p.loadUint(16);
                    if (p.remainingBits >= 267) addr = p.loadAddress(); }
      const ok = tag === 0x9fd3 && addr !== null;
      return { ok, why: ok ? 'resolved' : 'terminal with no address', addr, hop };
    }
    const nxt = nextOf(r.cell);
    if (!nxt) return { ok: false, why: 'partial resolve, no next resolver', hop };
    rest = rest.subarray(r.bits / 8); at = nxt;
  }
  return { ok: false, why: 'hop limit' };
}

beforeEach(async () => {
  s = await deployStack({ fund: '80' });
  alice = await s.bc.treasury('alice');
  bob = await s.bc.treasury('bob');
  await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
  // R24-4: staging is only half the wiring — the collection must acknowledge.
  await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
});

// =====================================================================
describe('F-1 · scripts/deploy-localnet.ts pinned verification numbers', () => {
  it('the R9-1 zone-label check pins bits===48; the R12 router returns 120', async () => {
    // deploy-localnet.ts:236-241 asks the COLLECTION exactly this and asserts 48.
    const sub = Buffer.concat([Z, enc('emoji'), Z, enc(NAME), Z]);
    const r = await resolveAt(s.collection, sub,
      BigInt('0x' + CATEGORY_WALLET_HEX));
    // "\0emoji" = 48 bits, "\0" = 8, "🚀🌙" = 64  ->  120 consumed, "\0" left for the item
    expect(r.bits).toBe(120);
    expect(r.bits).not.toBe(48);          // <- deploy-localnet.ts:240 FAILS on a correct build
    expect(nextOf(r.cell)).not.toBeNull();
  });

  it('a fresh R12 deploy has resolverCount()===0, so the count===1 check fails', async () => {
    const rc = await s.bc.runGetMethod(s.registrar, 'resolverCount', []);
    expect(rc.stackReader.readNumber()).toBe(0);   // deploy-localnet.ts:217 asserts ===1
  });
});

// =====================================================================
describe('F-2 · registrar fan-out with ZERO resolvers (the R12-sanctioned config)', () => {
  // R17-10 / R18: MIN_STORAGE moved 0.05 -> 0.15 GRAM. The old figure bought
  // 2.08 years of rent on the worse of the two param-18 rows the config still
  // ships, against a 10-year MAX_TOTAL_TERM. Nothing about the SHAPE this
  // section measures changed — the reserve is still MIN_STORAGE plus a flat
  // per-resolver term plus RENT_RESERVE_PER_NAME per name (0 names here).
  const MIN_STORAGE = GRAM('0.15');

  it('opsReserve collapses to MIN_STORAGE — no over-reservation', async () => {
    const acct = await s.bc.getContract(s.registrar);
    const bal = acct.balance;
    const fb = (await s.bc.runGetMethod(s.registrar, 'freeBalance', [])).stackReader.readBigNumber();
    // freeBalance = balance - escrow(0) - (MIN_STORAGE + 0 * SYNC_VALUE * 16)
    expect(bal - fb).toBe(MIN_STORAGE);
    // and with ONE legacy resolver added it jumps by 0.012 * 16 = 0.192 GRAM
  });

  it('adding the legacy resolver locks 0.192 GRAM of extra reserve for nothing', async () => {
    const before = (await s.bc.runGetMethod(s.registrar, 'freeBalance', [])).stackReader.readBigNumber();
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    const after = (await s.bc.runGetMethod(s.registrar, 'freeBalance', [])).stackReader.readBigNumber();
    const acctB = (await s.bc.getContract(s.registrar)).balance;
    const reserveDelta = (acctB - after) - MIN_STORAGE;
    // the PER-RESOLVER term is untouched by R17-10 — that is the point of
    // differencing against MIN_STORAGE rather than pinning the total.
    expect(reserveDelta).toBe(GRAM('0.012') * 16n);       // 0.192 GRAM
    expect(after).toBeLessThan(before + GRAM('0.2'));
  });

  it('registration still works, and is CHEAPER, at 0 resolvers', async () => {
    const r = await register(alice, NAME);
    expect(r.exit).toBe(0);
    const st = await s.bc.getContract(r.item);
    expect(st.accountState?.type).toBe('active');
  });
});

// =====================================================================
describe('F-3 · SPLIT BRAIN when an operator still runs AddResolver', () => {
  it('the legacy resolver answers a DIFFERENT wallet than the shipping path', async () => {
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    const { nameHash, item } = await register(alice, NAME);

    // (a) holder writes the REAL record on their item — what R12 says to do
    await alice.send({ to: item, value: GRAM('0.1'),
      body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });

    // (b) the SAME holder writes a different record on the legacy resolver —
    //     what every pre-R12 front end / script does (setRecordBody, labelHash-keyed)
    const rr = await alice.send({ to: s.resolver, value: GRAM('0.1'),
      body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                            record: walletRecordCell(bob.address) }) });
    expect(exitOf(rr, s.resolver)).toBe(0);      // ACCEPTED — nothing refuses it

    // shipping path: collection -> item -> alice
    const walk = await localnetNameWalk(modelA(NAME));
    expect(walk.ok).toBe(true);
    expect(walk.addr!.toString()).toBe(alice.address.toString());

    // legacy path an integrator/monitor may still be pointed at: -> bob
    const legacy = await resolveAt(s.resolver, Buffer.concat([enc(NAME), Z]), CATEGORY_WALLET);
    expect(legacy.bits).toBeGreaterThan(0);
    expect(parseWalletRecord(legacy.cell!).toString()).toBe(bob.address.toString());

    // TWO LIVE ANSWERS FOR ONE NAME
    expect(parseWalletRecord(legacy.cell!).toString())
      .not.toBe(walk.addr!.toString());
  });

  it('after a SALE the item wipes but the legacy resolver keeps the SELLER record', async () => {
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    const { nameHash, item } = await register(alice, NAME);
    await alice.send({ to: item, value: GRAM('0.1'),
      body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
    await alice.send({ to: s.resolver, value: GRAM('0.1'),
      body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                            record: walletRecordCell(alice.address) }) });

    // sell with the item's minimum forward value
    await alice.send({ to: item, value: GRAM('0.3'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address,
                           forwardTonAmount: GRAM('0.05') }) });

    const itemRec = await resolveAt(item, Z, CATEGORY_WALLET);
    const legacy = await resolveAt(s.resolver, Buffer.concat([enc(NAME), Z]), CATEGORY_WALLET);
    // report both, whatever they are
    console.log('  item after sale     :', itemRec.bits, itemRec.cell ? 'record' : 'null');
    console.log('  legacy after sale   :', legacy.bits,
      legacy.cell ? parseWalletRecord(legacy.cell).toString() : 'null',
      '(alice=' + alice.address.toString() + ')');
    expect(itemRec.cell).toBeNull();          // item wiped in the same tx
  });
});

// =====================================================================
describe('F-4 · scripts/localnet-name.ts writes to the wrong contract', () => {
  it('its record write lands on the resolver and its own walk then FAILS', async () => {
    // localnet-name.ts is run after deploy-localnet.ts, which DOES AddResolver.
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    const { nameHash } = await register(alice, NAME);

    // step 2 of the script, verbatim: setRecordBody -> RESOLVER
    await alice.send({ to: s.resolver, value: GRAM('0.1'),
      body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                            record: walletRecordCell(alice.address) }) });

    // step 3 of the script: walk from the COLLECTION, both client models
    const a = await localnetNameWalk(modelA(NAME));
    const b = await localnetNameWalk(modelB(NAME));
    console.log('  MODEL A ->', a.ok ? 'PASS' : 'FAIL: ' + a.why);
    console.log('  MODEL B ->', b.ok ? 'PASS' : 'FAIL: ' + b.why);
    expect(a.ok).toBe(false);
    expect(b.ok).toBe(false);
    expect(a.why).toBe('terminal with no address');
  });

  it('and the script never notices, because AddResolver was skipped -> silent 404', async () => {
    // No AddResolver (the R12-correct config). The resolver does not know the name.
    const { nameHash } = await register(alice, NAME);
    const r = await alice.send({ to: s.resolver, value: GRAM('0.1'),
      body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                            record: walletRecordCell(alice.address) }) });
    expect(exitOf(r, s.resolver)).toBe(404);   // ERR_NAME_UNKNOWN; script prints "✓ record set"
  });
});

// =====================================================================
describe('F-5 · the shipped client (wrappers/tonDnsClient.ts)', () => {
  const call = async (address: string, method: string,
                      args: { subdomain: Buffer; category: bigint }) => {
    const r = await s.bc.runGetMethod(Address.parse(address), method, [
      { type: 'slice', cell: beginCell().storeBuffer(args.subdomain).endCell() } as any,
      { type: 'int', value: args.category } as any,
    ]);
    if (r.exitCode !== 0) throw new Error('exit ' + r.exitCode);
    return { bits: r.stackReader.readNumber(), data: r.stackReader.readCellOpt() };
  };

  it('follows dns_next_resolver generically and reaches the item record', async () => {
    const { item } = await register(alice, NAME);
    await alice.send({ to: item, value: GRAM('0.1'),
      body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
    // root == our collection (the "zone-table" configuration integrators use)
    const res = await clientResolve(call, s.collection.toString(), `${NAME}.emoji`);
    console.log('  hops:', res.hops.map(h => `${h.resolvedBits}/${h.record}`).join(' -> '), res.reason ?? '');
    expect(res.ok).toBe(true);
    expect(res.address!.toString()).toBe(alice.address.toString());
    expect(res.hops.length).toBe(2);       // collection -> item
  });

  it('an UNREGISTERED name makes the client throw at the uninit item (documented change)', async () => {
    const res = await clientResolve(call, s.collection.toString(), `${NAME}.emoji`);
    expect(res.ok).toBe(false);
    console.log('  unregistered ->', res.reason);
  });

  it('verifyPrimaryName still works when the forward record is read from the item', async () => {
    const { item } = await register(alice, NAME);
    await alice.send({ to: item, value: GRAM('0.1'),
      body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
    const fwd = await resolveAt(item, Z, CATEGORY_WALLET);
    expect(verifyPrimaryName(fwd.cell, alice.address)).toBe(true);
    expect(verifyPrimaryName(fwd.cell, bob.address)).toBe(false);
  });

  it('CATEGORY 0 from the item returns the whole dict — parseRecord cannot read it', async () => {
    const { item } = await register(alice, NAME);
    await alice.send({ to: item, value: GRAM('0.1'),
      body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
    const zero = await resolveAt(item, Z, 0n);
    console.log('  category 0 ->', zero.bits, zero.cell ? 'dict cell' : 'null');
    // R21-I6: the assertion below used to be the whole test and it sat inside
    // `if (zero.cell)`. If the item ever answered NULL for category 0 the test
    // would pass while asserting nothing — and "the item returns the whole dict
    // for category 0" is precisely the claim in the title. Category 0 answering
    // null is a DIFFERENT behaviour and must fail here, not be skipped.
    expect(zero.cell, 'category 0 must return the category dictionary, not null').not.toBeNull();
    expect(zero.bits, 'a whole-dict answer resolves the full name').toBeGreaterThan(0);
    // tonDnsClient.parseRecord claims to handle "the category dictionary a
    // resolver may return for category 0" but only reads a 16-bit tag.
    const tag = zero.cell!.beginParse().preloadUint(16);
    console.log(`  category 0 first 16 bits = 0x${tag.toString(16)} (0x9fd3 would be a wallet record)`);
    expect(tag, 'parseRecord would misread this as a wallet record').not.toBe(0x9fd3);
  });
});

// =====================================================================
describe('F-6 · ops-check.ts item-rent model vs a max-loaded item', () => {
  it('an item at the record ceiling is far larger than the "+4 cells" model', async () => {
    const { item } = await register(alice, NAME);
    // 8 categories is MAX_CATEGORIES_PER_NAME; use a big (4-cell) record each.
    const big = (seed: number) => {
      let c = beginCell().storeUint(seed, 32).storeUint(0, 968).endCell();
      for (let i = 0; i < 3; i++) c = beginCell().storeUint(seed * 100 + i, 32).storeUint(0, 968).storeRef(c).endCell();
      return c;
    };
    for (let i = 0; i < 8; i++) {
      const r = await alice.send({ to: item, value: GRAM('0.3'),
        body: itemSetRecordBody({ category: BigInt(1000 + i), record: big(i + 1) }) });
      expect(exitOf(r, item)).toBe(0);
    }
    const acct = await s.bc.getContract(item);
    const data = (acct.account?.account?.storage?.state as any)?.state?.data as Cell;
    const seen = new Set<string>(); const stack = [data]; let bits = 0;
    while (stack.length) { const c = stack.pop()!; const h = c.hash().toString('hex');
      if (seen.has(h)) continue; seen.add(h); bits += c.bits.length; for (const r of c.refs) stack.push(r); }
    console.log(`  max-loaded item DATA: ${seen.size} cells, ${bits} bits  (ops-check.ts models +4 cells / +900 bits)`);
    // does the holder actually fund the bloat they created?
    console.log(`  item balance after 8 x 0.3 GRAM writes: ${Number(acct.balance) / 1e9} GRAM`);
    // rent on the row mainnet runs today (param 18: bit=0, cell=135)
    const CODE_CELLS = 30, CODE_BITS = 9644, PS = 2 ** 16, TEN_Y = 10 * 31536000;
    for (const sch of [{ l: 'sandbox/pre-2026-04-29', bit: 1, cell: 500 },
                       { l: 'mainnet today (p18)   ', bit: 0, cell: 135 }]) {
      const model = ((CODE_CELLS + 4) * sch.cell + (CODE_BITS + 900) * sch.bit) / PS * TEN_Y / 1e9;
      const real = ((CODE_CELLS + seen.size) * sch.cell + (CODE_BITS + bits) * sch.bit) / PS * TEN_Y / 1e9;
      console.log(`  ${sch.l}  10y rent: modelled ${model.toFixed(4)} (dry ${(0.05 / (model / 10)).toFixed(1)}y)` +
                  `  |  max-loaded ${real.toFixed(4)} (dry ${(0.05 / (real / 10)).toFixed(1)}y)`);
    }
    expect(seen.size).toBeGreaterThan(4);
  });
});

// =====================================================================
// F-7 · THE ACTUAL MAINNET LAUNCH CONFIG, against real mainnet bytecode.
// tests/MainnetDnsChain.spec.ts delegates the production .ton domain item to the
// LEGACY RESOLVER. This asks the same question with the R12-correct target: the
// COLLECTION. Doc docs/ROOT_STRATEGY.md:158 still tells the operator to use the
// resolver address here.
// =====================================================================
import { createShardAccount } from '@ton/sandbox';
import { createHash } from 'node:crypto';
import { resolve as walkClient } from '../wrappers/tonDnsClient';
import {
  MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_TON_COLLECTION, MAINNET_FOUNDATION_ITEM, cells,
} from './fixtures/mainnetDns';

describe('F-7 · mainnet root -> .ton collection -> domain item -> US', () => {
  const CAT_NEXT = BigInt('0x' + createHash('sha256').update('dns_next_resolver', 'utf8').digest('hex'));
  const OWNER = Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9');
  const delegateBody = (to: Address) => beginCell()
    .storeUint(0x4eb1f0f9, 32).storeUint(0, 64).storeUint(CAT_NEXT, 256)
    .storeRef(beginCell().storeUint(DNS_NEXT_RESOLVER, 16).storeAddress(to).endCell())
    .endCell();

  const call = async (address: string, _m: string, args: { subdomain: Buffer; category: bigint }) => {
    const r = await s.bc.runGetMethod(Address.parse(address), 'dnsresolve', [
      { type: 'slice', cell: beginCell().storeBuffer(args.subdomain).endCell() } as any,
      { type: 'int', value: args.category } as any,
    ]);
    if (r.exitCode !== 0) throw new Error('exit ' + r.exitCode);
    return { bits: r.stackReader.readNumber(), data: r.stackReader.readCellOpt() };
  };

  async function installMainnet() {
    for (const a of MAINNET_DNS_ACCOUNTS) {
      const { code, data } = cells(a);
      await s.bc.setShardAccount(a.address, createShardAccount({
        address: a.address, code, data, balance: GRAM('100'), workchain: a.address.workChain,
      }));
    }
  }

  it('LAUNCH CONFIG (delegate -> COLLECTION): resolves end to end', async () => {
    await installMainnet();
    const { item } = await register(alice, NAME);
    await alice.send({ to: item, value: GRAM('0.1'),
      body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
    await s.bc.sendMessage({ ...({} as any),
      ...(await import('@ton/sandbox')).internal({
        from: OWNER, to: MAINNET_FOUNDATION_ITEM.address, value: GRAM('0.05'),
        body: delegateBody(s.collection) }) } as any);
    const res = await walkClient(call, MAINNET_ROOT.address.toString(), `${NAME}.foundation.ton`);
    console.log('  LAUNCH(collection) hops:',
      res.hops.map(h => `${h.resolvedBits}/${h.record}`).join(' -> '), '|', res.reason ?? 'OK');
    expect(res.ok).toBe(true);
    expect(res.address!.toString()).toBe(alice.address.toString());
    expect(res.hops).toHaveLength(5);
  });

  it('DOC-AS-WRITTEN (ROOT_STRATEGY.md:158, delegate -> RESOLVER): DEAD namespace', async () => {
    await installMainnet();
    const { item } = await register(alice, NAME);
    await alice.send({ to: item, value: GRAM('0.1'),
      body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
    await s.bc.sendMessage((await import('@ton/sandbox')).internal({
      from: OWNER, to: MAINNET_FOUNDATION_ITEM.address, value: GRAM('0.05'),
      body: delegateBody(s.resolver) }));
    const res = await walkClient(call, MAINNET_ROOT.address.toString(), `${NAME}.foundation.ton`);
    console.log('  DOC(resolver)     hops:',
      res.hops.map(h => `${h.resolvedBits}/${h.record}`).join(' -> '), '|', res.reason ?? 'OK');
    expect(res.ok).toBe(false);           // every name in the zone is unreachable
  });
});

// =====================================================================
describe('F-8 · collection_resolver() is now a lying getter', () => {
  it('reports the legacy resolver while dnsresolve routes to the item', async () => {
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(s.resolver) });
    const cr = await s.bc.runGetMethod(s.collection, 'collection_resolver', []);
    const pointed = cr.stackReader.readAddress();
    expect(pointed.toString()).toBe(s.resolver.toString());   // "which record contract this zone delegates to"

    const { nameHash, item } = await register(alice, NAME);
    const r = await resolveAt(s.collection, modelA(NAME), CATEGORY_WALLET);
    const actual = nextOf(r.cell)!;
    console.log('  collection_resolver() says:', pointed.toString());
    console.log('  dnsresolve actually sends you to:', actual.toString());
    expect(actual.toString()).toBe(item.toString());
    expect(actual.toString()).not.toBe(pointed.toString());
  });
});

// =====================================================================
describe('F-9 · SetRecord keeps opcode 0xd4255c7a but the shape changed', () => {
  it('the OLD labelHash-keyed body aimed at the ITEM is not cleanly rejected', async () => {
    const { nameHash, item } = await register(alice, NAME);
    const legacyBody = setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                                       record: walletRecordCell(alice.address) });
    const r = await alice.send({ to: item, value: GRAM('0.15'), body: legacyBody });
    const exit = exitOf(r, item);
    console.log('  old-shape SetRecord -> item, exit =', exit);

    const got = await resolveAt(item, Z, CATEGORY_WALLET);
    console.log('  wallet category after the write:', got.bits, got.cell ? 'SET' : 'EMPTY');

    // and what the item thinks it now holds
    const gr = await s.bc.runGetMethod(item, 'get_records', []);
    const count = gr.stackReader.readNumber();
    console.log('  get_records() recordCount =', count);
    // The wallet category is what a user meant to set; if count>0 while the
    // wallet category is empty, the record landed somewhere unreachable.
    if (count > 0) expect(got.cell).toBeNull();
  });
});
