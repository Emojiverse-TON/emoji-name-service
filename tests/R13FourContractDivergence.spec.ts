// R13 — BLACKHAT: make the four contracts disagree.
//
// The registrar is the registry of record (owner, expiry, tier). The item is the
// tradeable object and now also the TEP-81 record store. The collection is the
// router that turns a label into an item address. The legacy resolver is out of
// the path but still deployed.
//
// This suite drives long randomised sequences of LEGAL operations against ONE
// name and asserts the full cross-contract invariant set after EVERY step, then
// attacks the specific seams the R12 architectural change opened.
//
// Seeded LCG only — no Math.random, so every failure is replayable by seed.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell, contractAddress } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
  deployStack, GRAM, YEAR, GRACE, exitOrRefusal, exitOf, registerOps, Stack, ITEM_CODE, COL_CODE, sigUntil } from './_fixture';
import {
  regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, renewV2Body,
  signAttestationV2, setNftCollectionBody, adminMintBody, makePermanentBody,
  addResolverBody, removeResolverBody, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import {
  itemSetRecordBody, transferBody, itemAddress, resyncOwnerBody, updateExpiryBody,
  mintBody, itemInitStateCell, announceMinterBody } from '../wrappers/EmojiNft';
import {
  walletRecordCell, CATEGORY_WALLET, parseWalletRecord, setRecordBody,
} from '../wrappers/EmojiResolverV2';

const DNS_NEXT_RESOLVER = 0xba93;
const PERMANENT = 0xffffffff;

let s: Stack;
let actors: SandboxContract<TreasuryContract>[];

// ---------- seeded PRNG ----------
function lcg(seed: number) {
  let x = seed >>> 0;
  return () => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x / 0x100000000; };
}

// ---------- readers ----------
const Z = Buffer.from([0]);
const enc = (n: string) => Buffer.from(n, 'utf8');
const modelA = (n: string) => Buffer.concat([Z, enc(n), Z]);
const modelB = (n: string) => Buffer.concat([Z, enc('emoji'), Z, enc(n), Z]);

async function resolveAt(addr: Address, sub: Buffer, cat: bigint) {
  try {
    const r = await s.bc.runGetMethod(addr, 'dnsresolve', [
      { type: 'slice', cell: beginCell().storeBuffer(sub).endCell() } as any,
      { type: 'int', value: cat } as any,
    ]);
    return { bits: r.stackReader.readNumber(), cell: r.stackReader.readCellOpt(), exit: r.exitCode };
  } catch (e: any) {
    return { bits: -1, cell: null as Cell | null, exit: e?.exitCode ?? -1 };
  }
}
function nextResolverOf(c: Cell | null): Address | null {
  if (!c) return null;
  const sl = c.beginParse();
  if (sl.remainingBits < 16) return null;
  if (sl.loadUint(16) !== DNS_NEXT_RESOLVER) return null;
  return sl.loadAddress();
}
async function itemData(item: Address) {
  const acct = await s.bc.getContract(item);
  const deployed = acct.accountState?.type === 'active';
  if (!deployed) return { deployed: false, owner: null as Address | null, expiresAt: 0, tier: 0, nonce: 0, recordCount: 0, records: null as Cell | null, reserved: false };
  const nd = await s.bc.runGetMethod(item, 'get_nft_data', []);
  const r = nd.stackReader;
  r.readNumber(); r.readBigNumber(); r.readAddress();
  const owner = r.readAddressOpt();
  const nr = (await s.bc.runGetMethod(item, 'get_name_record', [])).stackReader;
  const expiresAt = nr.readNumber(); const reserved = nr.readBoolean();
  const t = (await s.bc.runGetMethod(item, 'get_tier', [])).stackReader;
  const tier = t.readNumber(); const nonce = t.readNumber();
  const rec = (await s.bc.runGetMethod(item, 'get_records', [])).stackReader;
  const recordCount = rec.readNumber(); const records = rec.readCellOpt();
  return { deployed: true, owner, expiresAt, tier, nonce, recordCount, records, reserved };
}
async function regView(nameHash: bigint) {
  const num = async (m: string, args: any[] = []) =>
    (await s.bc.runGetMethod(s.registrar, m, args)).stackReader.readNumber();
  const isReg = (await s.bc.runGetMethod(s.registrar, 'isRegistered',
    [{ type: 'int', value: nameHash } as any])).stackReader.readBoolean();
  if (!isReg) return { isRegistered: false, owner: null as Address | null, expiresAt: 0, tier: 0, permanent: false, available: true, nonce: 0 };
  const owner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
    [{ type: 'int', value: nameHash } as any])).stackReader.readAddress();
  const expiresAt = await num('expiryOf', [{ type: 'int', value: nameHash }]);
  const tier = await num('emojiCountOf', [{ type: 'int', value: nameHash }]);
  const permanent = (await s.bc.runGetMethod(s.registrar, 'isPermanent',
    [{ type: 'int', value: nameHash } as any])).stackReader.readBoolean();
  const available = (await s.bc.runGetMethod(s.registrar, 'isAvailable',
    [{ type: 'int', value: nameHash } as any])).stackReader.readBoolean();
  const nonce = await num('syncNonceOf', [{ type: 'int', value: nameHash }]);
  return { isRegistered: true, owner, expiresAt, tier, permanent, available, nonce };
}

// ---------- drivers ----------
let saltCounter = 1n;
async function register(buyer: SandboxContract<TreasuryContract>, name: string, count: number, years = 1) {
  const nameHash = regNameHash(name);
  const salt = saltCounter++;
  const content = uriSuffixCell(name);
  await buyer.send({ to: s.registrar, value: GRAM('0.1'),
    body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
  s.bc.now! += 120;
  const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
    [{ type: 'int', value: BigInt(count) } as any, { type: 'int', value: BigInt(years) } as any]))
    .stackReader.readBigNumber();
  const res = await buyer.send({ to: s.registrar, value: price + GRAM('1'),
    body: revealBody({ nameHash, salt, emojiCount: count, numYears: years, newOwner: buyer.address,
      name, content,
      signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
  return { res, exit: exitOrRefusal(res, s.registrar) };
}
async function adminMint(owner: SandboxContract<TreasuryContract> | Address, name: string, count: number, years = 1) {
  const nameHash = regNameHash(name);
  const content = uriSuffixCell(name);
  const addr = owner instanceof Address ? owner : owner.address;
  const res = await s.admin.send({ to: s.registrar, value: GRAM('2'),
    body: adminMintBody({ nameHash, owner: addr, emojiCount: count, numYears: years, name, content,
      signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
  return { res, exit: exitOrRefusal(res, s.registrar) };
}
const setRec = (from: SandboxContract<TreasuryContract>, item: Address, rec: Cell | null, cat = CATEGORY_WALLET) =>
  from.send({ to: item, value: GRAM('0.15'), body: itemSetRecordBody({ category: cat, record: rec }) });

// ============================================================================
beforeEach(async () => {
  s = await deployStack({ fund: '400' });
  actors = [];
  for (const n of ['alice', 'bob', 'carol', 'dave']) actors.push(await s.bc.treasury(n));
  await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
  // R24-4: staging is only half the wiring — the collection must acknowledge.
  await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
});

// ============================================================================
// 1 · STATE DIVERGENCE FUZZ
// ============================================================================

interface Snap { step: number; op: string; reg: any; it: any; now: number; }

// ===========================================================================
// R21-I5 · REACHABILITY. THE FUZZES IN THIS FILE COULD NOT FAIL FROM AN EMPTY
// REGISTRY, AND NOTHING SAID SO.
//
// `checkInvariants` returns early at `if (!it.deployed)` — deliberately, because
// there is nothing to cross-check before the item exists. The consequence is that
// a walk in which NOTHING EVER REGISTERS asserts only I4 (routing, a pure address
// derivation) and skips I0-I7 entirely, 26 steps in a row, 12 seeds in a row,
// green. That is the same vacuity R21-I5 measured in tests/R7Invariants.spec.ts,
// where mutation P4 (`refundAndStop` on every Reveal, compute exit 0) turned all
// four 45-action fuzz seeds into walks over an empty registry that still passed.
// R7Invariants was saved by ONE reachability guard; this file had none, and the
// two `fuzzWide` tests below went further — they built a `COVER` map of every op
// they attempted and then only `console.log`ged it.
//
// The counters below are OBSERVED STATE, not attempted ops, and that distinction
// is the whole point: `ops.push('issue')` measures what the walk TRIED, an exit
// code measures what the contract ANSWERED, and neither can tell an issuance from
// a refund-shaped no-op. `deployed` / `owned` / `live` / `dark` are read back off
// the chain by the invariant checker itself, so they can only move if the walk
// really drove the system through those states.
// ===========================================================================
const REACH: Record<string, number> = {};
const OWNERS = new Set<string>();
const reach = (k: string) => { REACH[k] = (REACH[k] ?? 0) + 1; };
const reachReset = () => { for (const k of Object.keys(REACH)) delete REACH[k]; OWNERS.clear(); };
const reachLine = () => Object.entries({ ...REACH, distinctOwners: OWNERS.size })
    .sort().map(([k, v]) => `${k}=${v}`).join(' ') || '(nothing)';

/**
 * Assert a fuzz walk actually reached the states its invariants are about.
 * `want` is a floor per counter; a missing counter reads as 0 and fails with the
 * whole observed profile, so the message says what the walk DID reach.
 */
function expectReach(label: string, want: Record<string, number>) {
    // eslint-disable-next-line no-console
    console.log(`\n  [reach ${label}] ${reachLine()}`);
    const got = (k: string) => (k === 'distinctOwners' ? OWNERS.size : (REACH[k] ?? 0));
    const short = Object.entries(want)
        .filter(([k, min]) => got(k) < min)
        .map(([k, min]) => `${k}: ${got(k)} < ${min}`);
    expect(short,
        `VACUOUS FUZZ: the walk never reached the states these invariants are about, so `
        + `passing means nothing. Observed: ${reachLine()}. If a legitimate change made a `
        + `state unreachable, lower the floor and say which state and why — do not delete `
        + `the guard.`).toEqual([]);
}

/** the full invariant set, asserted after every step */
async function checkInvariants(name: string, nameHash: bigint, step: number, op: string, log: string[]) {
  const item = s.itemAddr(nameHash);
  const reg = await regView(nameHash);
  const it = await itemData(item);
  const now = s.bc.now!;
  const fail = (msg: string) => {
    throw new Error(
      `INVARIANT BROKEN at step ${step} (op=${op}) now=${now}\n  ${msg}\n` +
      `  registrar: reg=${reg.isRegistered} owner=${reg.owner?.toString()} exp=${reg.expiresAt} tier=${reg.tier} perm=${reg.permanent} avail=${reg.available} nonce=${reg.nonce}\n` +
      `  item     : dep=${it.deployed} owner=${it.owner?.toString()} exp=${it.expiresAt} tier=${it.tier} nonce=${it.nonce} recs=${it.recordCount}\n` +
      `  trace:\n    ${log.join('\n    ')}`);
  };

  // --- routing: the collection must derive THIS item for THIS label
  const hop1 = await resolveAt(s.collection, modelA(name), CATEGORY_WALLET);
  const next = nextResolverOf(hop1.cell);
  if (!next || next.toString() !== item.toString()) {
    fail(`I4 ROUTING: collection routed "${name}" to ${next?.toString()} not ${item.toString()}`);
  }
  const hop1b = await resolveAt(s.collection, modelB(name), CATEGORY_WALLET);
  const nextB = nextResolverOf(hop1b.cell);
  if (!nextB || nextB.toString() !== item.toString()) {
    fail(`I4 ROUTING(modelB): routed to ${nextB?.toString()} not ${item.toString()}`);
  }

  reach('steps');
  if (!it.deployed) {
    if (reg.isRegistered) fail('I0: registrar holds a record but the item was never deployed');
    // R21-I5: EVERY invariant below this line is skipped. Count the skip, so a
    // walk that never got an item deployed is visible as `steps` >> `deployed`
    // rather than as a green test.
    return;
  }
  reach('deployed');

  // --- I1 owner agreement
  if (it.owner) OWNERS.add(it.owner.toString());
  if (reg.isRegistered && it.owner) {
    reach('ownerCompared');
    if (reg.owner!.toString() !== it.owner.toString()) {
      fail(`I1 OWNER: registrar says ${reg.owner!.toString()}, item says ${it.owner.toString()}`);
    }
  }
  // --- I2 expiry agreement
  if (reg.isRegistered && it.owner) {
    if (reg.expiresAt !== it.expiresAt) {
      fail(`I2 EXPIRY: registrar says ${reg.expiresAt}, item says ${it.expiresAt}`);
    }
  }
  // --- I3 tier agreement
  if (reg.isRegistered && it.owner) {
    if (reg.tier !== it.tier) fail(`I3 TIER: registrar says ${reg.tier}, item says ${it.tier}`);
  }

  // --- I5 liveness: past expiry+grace the name resolves NOWHERE
  const hop2 = await resolveAt(item, Z, CATEGORY_WALLET);
  const itemLive = hop2.bits > 0;
  const regHeld = reg.isRegistered && !reg.available;
  // R21-I5: I5 is an EQUALITY, so it is satisfied by `false === false` forever.
  // Both sides of it have to be observed for the pin to mean anything.
  reach(itemLive ? 'live' : 'dark');
  if (reg.permanent) reach('permanent');
  if (itemLive !== regHeld) {
    fail(`I5 LIVENESS: item resolves=${itemLive} (bits=${hop2.bits}) but registrar held=${regHeld} (avail=${reg.available})`);
  }

  // --- I6 records exist ONLY for the current owner
  if (it.recordCount > 0) {
    reach('records');
    const rec = await resolveAt(item, Z, CATEGORY_WALLET);
    if (rec.cell) {
      let w: Address | null = null;
      try { w = parseWalletRecord(rec.cell); } catch { w = null; }
      if (w && it.owner && w.toString() !== it.owner.toString()) {
        fail(`I6 RECORDS: wallet record points at ${w.toString()} but current owner is ${it.owner.toString()}`);
      }
      if (w && !it.owner) fail(`I6 RECORDS: record survives on an unowned item -> ${w.toString()}`);
    }
  }
  // --- I7 nonce: the item's nonce must never EXCEED the registry's
  if (reg.isRegistered && it.owner && it.nonce > reg.nonce) {
    fail(`I7 NONCE: item nonce ${it.nonce} > registrar nonce ${reg.nonce}`);
  }
}

async function fuzzOneName(seed: number, opts: { tier: number; name: string; steps: number }) {
  const rnd = lcg(seed);
  const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
  const { name, tier, steps } = opts;
  const nameHash = regNameHash(name);
  const item = s.itemAddr(nameHash);
  const log: string[] = [];

  for (let step = 0; step < steps; step++) {
    const reg = await regView(nameHash);
    const it = await itemData(item);
    const ops: string[] = [];
    if (reg.available) ops.push('issue', 'issue');
    if (it.deployed && it.owner) ops.push('setRecord', 'setRecordStranger', 'transfer', 'resync', 'transferSelf');
    if (reg.isRegistered && !reg.permanent && !reg.available) ops.push('renew');
    if (reg.isRegistered && !reg.permanent && reg.tier === 1 && !reg.available) ops.push('makePermanent');
    ops.push('warp', 'warp', 'warpPastExpiry', 'warpPastGrace');
    const op = pick(ops);
    let detail = '';

    switch (op) {
      case 'issue': {
        const buyer = pick(actors);
        const years = 1 + Math.floor(rnd() * 3);
        if (tier === 1) { await adminMint(buyer, name, 1, years); }
        else { await register(buyer, name, tier, years); }
        detail = `issue -> ${buyer.address.toString().slice(0, 8)} ${years}y`;
        break;
      }
      case 'setRecord': {
        const owner = actors.find(a => it.owner && a.address.toString() === it.owner.toString());
        if (!owner) { detail = 'setRecord(skip: owner not a treasury)'; break; }
        await setRec(owner, item, walletRecordCell(owner.address));
        detail = `setRecord by owner ${owner.address.toString().slice(0, 8)}`;
        break;
      }
      case 'setRecordStranger': {
        const who = pick(actors);
        await setRec(who, item, walletRecordCell(who.address));
        detail = `setRecord attempt by ${who.address.toString().slice(0, 8)}`;
        break;
      }
      case 'transfer': {
        const owner = actors.find(a => it.owner && a.address.toString() === it.owner.toString());
        if (!owner) { detail = 'transfer(skip)'; break; }
        const to = pick(actors);
        await owner.send({ to: item, value: GRAM('0.5'),
          body: transferBody({ newOwner: to.address, responseDestination: owner.address }) });
        detail = `transfer ${owner.address.toString().slice(0, 8)} -> ${to.address.toString().slice(0, 8)}`;
        break;
      }
      case 'transferSelf': {
        const owner = actors.find(a => it.owner && a.address.toString() === it.owner.toString());
        if (!owner) { detail = 'transferSelf(skip)'; break; }
        await owner.send({ to: item, value: GRAM('0.5'),
          body: transferBody({ newOwner: owner.address, responseDestination: owner.address }) });
        detail = `transfer-to-self ${owner.address.toString().slice(0, 8)}`;
        break;
      }
      case 'resync': {
        const who = pick(actors);
        await who.send({ to: item, value: GRAM('0.4'), body: resyncOwnerBody() });
        detail = `resync by ${who.address.toString().slice(0, 8)}`;
        break;
      }
      case 'renew': {
        const who = pick(actors);
        const years = 1 + Math.floor(rnd() * 2);
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
          [{ type: 'int', value: BigInt(reg.tier) } as any, { type: 'int', value: BigInt(years) } as any]))
          .stackReader.readBigNumber();
        await who.send({ to: s.registrar, value: price + GRAM('1'),
          body: renewV2Body({ nameHash, numYears: years }) });
        detail = `renew ${years}y by ${who.address.toString().slice(0, 8)}`;
        break;
      }
      case 'makePermanent': {
        const owner = actors.find(a => reg.owner && a.address.toString() === reg.owner.toString());
        if (!owner) { detail = 'makePermanent(skip)'; break; }
        const price = (await s.bc.runGetMethod(s.registrar, 'permanentPrice', [])).stackReader.readBigNumber();
        await owner.send({ to: s.registrar, value: price + GRAM('2'), body: makePermanentBody(nameHash) });
        detail = `makePermanent by ${owner.address.toString().slice(0, 8)}`;
        break;
      }
      case 'warp': {
        const d = 1 + Math.floor(rnd() * 60 * 86400);
        s.bc.now! += d; detail = `warp +${(d / 86400).toFixed(1)}d`;
        break;
      }
      case 'warpPastExpiry': {
        if (reg.isRegistered && !reg.permanent && reg.expiresAt > s.bc.now!) {
          const d = reg.expiresAt - s.bc.now! + 1 + Math.floor(rnd() * GRACE * 0.9);
          s.bc.now! += d; detail = `warp past expiry +${(d / 86400).toFixed(1)}d`;
        } else { s.bc.now! += 3600; detail = 'warp +1h'; }
        break;
      }
      case 'warpPastGrace': {
        if (reg.isRegistered && !reg.permanent) {
          const target = reg.expiresAt + GRACE + 1 + Math.floor(rnd() * 86400);
          if (target > s.bc.now!) { s.bc.now! = target; detail = `warp past grace -> ${target}`; }
          else { s.bc.now! += 86400; detail = 'warp +1d'; }
        } else { s.bc.now! += 86400; detail = 'warp +1d'; }
        break;
      }
    }
    log.push(`#${step} ${detail}`);
    await checkInvariants(name, nameHash, step, detail, log.slice(-14));
  }
  return log;
}

describe('1 · state-divergence fuzz (seeded, one name, full invariant set every step)', () => {
  it('tier-2 name, 12 seeds x 26 steps', async () => {
    reachReset();
    for (let seed = 1; seed <= 12; seed++) {
      s = await deployStack({ fund: '400' });
      actors = [];
      for (const n of ['alice', 'bob', 'carol', 'dave']) actors.push(await s.bc.treasury(n));
      await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
      // R24-4: staging is only half the wiring — the collection must acknowledge.
      await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
      await fuzzOneName(seed, { tier: 2, name: '🚀🌙', steps: 26 });
    }
    // R21-I5 REACHABILITY. Floors, not equalities — the walk is seeded and
    // deterministic, but a legitimate change to the op weights should be allowed
    // to move these numbers without a test edit. What must NOT be allowed is the
    // walk collapsing to "nothing ever registered", which is what mutation P4
    // does and what this file could not previously distinguish from a clean run.
    expectReach('1 tier-2, 12 seeds x 26 steps', {
      deployed: 60,        // I0-I7 actually ran, not skipped at the early return
      ownerCompared: 40,   // I1/I2/I3 compared two real values
      live: 40,            // the name resolved
      dark: 5,             // ...and was also observed past grace: I5's other side
      records: 5,          // I6 had a record to check
      distinctOwners: 2,   // a transfer or a re-registration really moved it
    });
  }, 600000);

  it('single (tier-1, AdminMint + MakePermanent), 10 seeds x 24 steps', async () => {
    reachReset();
    for (let seed = 101; seed <= 110; seed++) {
      s = await deployStack({ fund: '400' });
      actors = [];
      for (const n of ['alice', 'bob', 'carol', 'dave']) actors.push(await s.bc.treasury(n));
      await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
      // R24-4: staging is only half the wiring — the collection must acknowledge.
      await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
      await fuzzOneName(seed, { tier: 1, name: '🦄', steps: 24 });
    }
    // R21-I5: same guard, plus the one state this walk exists to reach —
    // MakePermanent. Without it the "single" walk is the tier-2 walk with a
    // different label.
    expectReach('1 single tier-1, 10 seeds x 24 steps', {
      deployed: 50, ownerCompared: 40, live: 40, dark: 5,
      permanent: 5, distinctOwners: 2,
    });
  }, 600000);
});

// ============================================================================
// 5 · ITEM ADDRESS DERIVATION — four independent derivations must agree
// ============================================================================
describe('5 · item address derivation is identical across all four producers', () => {
  it('wrapper == get_nft_address_by_index == real mint landing site, incl. edge indices', async () => {
    const edges = [0n, 1n, 2n, (1n << 255n), (1n << 255n) - 1n, (1n << 256n) - 1n,
                   (1n << 256n) - 2n, 0xdeadbeefn];
    for (const idx of edges) {
      const wrapper = itemAddress(ITEM_CODE(), idx, s.collection);
      const onchain = (await s.bc.runGetMethod(s.collection, 'get_nft_address_by_index',
        [{ type: 'int', value: idx } as any])).stackReader.readAddress();
      expect(onchain.toString(), `index ${idx}`).toBe(wrapper.toString());
    }
  });

  it('a REAL mint lands at exactly the derived address, and the item agrees on its index', async () => {
    const name = '🚀🌙';
    const nameHash = regNameHash(name);
    const derived = s.itemAddr(nameHash);
    const r = await register(actors[0], name, 2, 1);
    expect(r.exit).toBe(0);
    // some transaction must have been delivered TO the derived address
    const landed = r.res.transactions.some((t: any) =>
      t.inMessage?.info?.dest?.toString() === derived.toString());
    expect(landed, 'mint landed at the derived address').toBe(true);
    const d = await itemData(derived);
    expect(d.deployed).toBe(true);
    const nd = (await s.bc.runGetMethod(derived, 'get_nft_data', [])).stackReader;
    nd.readNumber();
    expect(nd.readBigNumber()).toBe(nameHash);
  });

  it('ItemInitState byte-matches ItemStorage: the deployed item\'s data cell equals the init cell before any write', async () => {
    // mint an item, then rebuild what the init state MUST have been and check the
    // address the chain used is the address of that exact cell
    const name = '🎨🎭';
    const nameHash = regNameHash(name);
    await register(actors[0], name, 2, 1);
    const derived = contractAddress(0, { code: ITEM_CODE(), data: itemInitStateCell(nameHash, s.collection) });
    expect(derived.toString()).toBe(s.itemAddr(nameHash).toString());
    const acct = await s.bc.getContract(derived);
    expect(acct.accountState?.type).toBe('active');
  });
});

// ============================================================================
// 2 · RE-REGISTRATION RACES (in-flight message interleaving)
// ============================================================================
import { internal } from '@ton/sandbox';

async function iterOf(from: Address, to: Address, value: bigint, body: Cell) {
  return s.bc.sendMessageIter(internal({ from, to, value, body, bounce: true }));
}
async function step(it: any, n: number) {
  const out: any[] = [];
  for (let i = 0; i < n; i++) { const r = await it.next(); if (r.done) break; out.push(r.value); }
  return out;
}
async function drain(it: any) { const out: any[] = []; for (;;) { const r = await it.next(); if (r.done) break; out.push(r.value); } return out; }

describe('2 · re-registration races: can the old holder survive into the new tenure?', () => {
  const NAME = '🚀🌙';
  const H = regNameHash(NAME);

  it('A · old holder fires ResyncOwner while the new registrant\'s mint is still in flight', async () => {
    const [alice, bob] = actors;
    const item = s.itemAddr(H);
    expect((await register(alice, NAME, 2, 1)).exit).toBe(0);
    await setRec(alice, item, walletRecordCell(alice.address));
    expect((await itemData(item)).recordCount).toBe(1);

    // lapse fully
    s.bc.now! += YEAR + GRACE + 10;

    // bob commits, then we drive the reveal ONE TRANSACTION AT A TIME
    const salt = saltCounter++;
    await bob.send({ to: s.registrar, value: GRAM('0.1'),
      body: commitBody(commitmentHash(H, salt, bob.address)) });
    s.bc.now! += 120;
    const content = uriSuffixCell(NAME);
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
      [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
    const it = await iterOf(bob.address, s.registrar, price + GRAM('1'),
      revealBody({ nameHash: H, salt, emojiCount: 2, numYears: 1, newOwner: bob.address, name: NAME, content,
        signature: signAttestationV2(H, 2, content, s.signer.secretKey, sigUntil(), s.registrar,
                                     bob.address) }));   // R24-1: bound to the payer
    // process ONLY the registrar's Reveal tx — the Mint to the collection is now queued
    await step(it, 1);
    const midReg = await regView(H);
    expect(midReg.owner!.toString(), 'registry already flipped to bob').toBe(bob.address.toString());
    const midItem = await itemData(item);
    expect(midItem.owner!.toString(), 'item still says alice mid-flight').toBe(alice.address.toString());

    // ---- ATTACK 1: alice's permissionless ResyncOwner, mid-flight
    await alice.send({ to: item, value: GRAM('0.4'), body: resyncOwnerBody() });
    const afterResync = await regView(H);
    expect(afterResync.owner!.toString(),
      'stale ResyncOwner must NOT claw the registry back to alice').toBe(bob.address.toString());

    // ---- ATTACK 2: alice writes a record mid-flight (item still hers on paper)
    const rr = await setRec(alice, item, walletRecordCell(alice.address));
    // ---- finish the mint
    await drain(it);

    const fin = await itemData(item);
    const finReg = await regView(H);
    expect(finReg.owner!.toString()).toBe(bob.address.toString());
    expect(fin.owner!.toString()).toBe(bob.address.toString());
    expect(fin.recordCount, 'alice\'s records must not survive into bob\'s tenure').toBe(0);
    const r = await resolveAt(item, Z, CATEGORY_WALLET);
    expect(r.cell, 'name must not resolve to the previous holder').toBeNull();
    await checkInvariants(NAME, H, 99, 'race A', []);
  });

  it('B · SyncOwner relay caught in flight ACROSS the re-registration boundary', async () => {
    const [alice, bob] = actors;
    const item = s.itemAddr(H);
    expect((await register(alice, NAME, 2, 1)).exit).toBe(0);
    s.bc.now! += YEAR + GRACE + 10;

    // alice starts a ResyncOwner: step ONLY the item's tx, so the SyncOwner to the
    // collection is queued but not delivered.
    const it = await iterOf(alice.address, item, GRAM('0.4'), resyncOwnerBody());
    await step(it, 1);

    // bob's entire registration completes while alice's relay is queued
    expect((await register(bob, NAME, 2, 1)).exit).toBe(0);
    expect((await regView(H)).owner!.toString()).toBe(bob.address.toString());

    // now let alice's stale relay land
    await drain(it);
    const reg = await regView(H);
    const d = await itemData(item);
    expect(reg.owner!.toString(), 'stale relay must be dropped by the nonce guard').toBe(bob.address.toString());
    expect(d.owner!.toString()).toBe(bob.address.toString());
    await checkInvariants(NAME, H, 99, 'race B', []);
  });

  it('C · old holder cannot write records after the lapse, before or after re-issue', async () => {
    const [alice, bob] = actors;
    const item = s.itemAddr(H);
    await register(alice, NAME, 2, 1);
    s.bc.now! += YEAR + GRACE + 10;
    const r1 = await setRec(alice, item, walletRecordCell(alice.address));
    expect(exitOf(r1, item), 'lapsed holder write must be refused (406)').toBe(406);
    await register(bob, NAME, 2, 1);
    const r2 = await setRec(alice, item, walletRecordCell(alice.address));
    expect(exitOf(r2, item), 'former holder write must be refused (401)').toBe(401);
    expect((await itemData(item)).recordCount).toBe(0);
  });

  it('D · rapid transfer chain: every relay carries the SAME nonce — do they stay ordered?', async () => {
    const [alice, bob, carol, dave] = actors;
    const item = s.itemAddr(H);
    await register(alice, NAME, 2, 1);
    // A -> B, then B -> C, then C -> D, each a separate SyncOwner with nonce 1
    await alice.send({ to: item, value: GRAM('0.5'), body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    await bob.send({ to: item, value: GRAM('0.5'), body: transferBody({ newOwner: carol.address, responseDestination: bob.address }) });
    await carol.send({ to: item, value: GRAM('0.5'), body: transferBody({ newOwner: dave.address, responseDestination: carol.address }) });
    const reg = await regView(H); const d = await itemData(item);
    expect(reg.nonce).toBe(d.nonce);
    expect(reg.owner!.toString()).toBe(dave.address.toString());
    expect(d.owner!.toString()).toBe(dave.address.toString());

    // now REORDER them: hold B->C's relay, complete C->D, then deliver B->C late
    await register(actors[0], '🎨🎭', 2, 1);   // unrelated, keeps the fixture warm
    const H2 = regNameHash('🎨🎭'); const item2 = s.itemAddr(H2);
    await actors[0].send({ to: item2, value: GRAM('0.5'), body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    const itr = await iterOf(bob.address, item2, GRAM('0.5'),
      transferBody({ newOwner: carol.address, responseDestination: bob.address }));
    await step(itr, 1);   // item rebinds to carol; SyncOwner(carol) queued
    // carol now transfers on to dave, fully
    await carol.send({ to: item2, value: GRAM('0.5'), body: transferBody({ newOwner: dave.address, responseDestination: carol.address }) });
    const before = await regView(H2);
    await drain(itr);     // the OLD (carol) relay lands LAST
    const after = await regView(H2);
    const di = await itemData(item2);
    // this is the interesting assertion: does the late relay overwrite dave?
    expect({ reg: after.owner!.toString(), item: di.owner!.toString() })
      .toEqual({ reg: di.owner!.toString(), item: di.owner!.toString() });
  });
});

// ============================================================================
// 3 · PERMANENCE + TRANSFER + LAPSE
// ============================================================================
describe('3 · permanence interactions', () => {
  const S1 = '🦄';
  const HS = regNameHash(S1);

  it('MakePermanent then transfer: both contracts stay permanent and agree', async () => {
    const [alice, bob] = actors;
    const item = s.itemAddr(HS);
    expect((await adminMint(alice, S1, 1, 1)).exit).toBe(0);
    const price = (await s.bc.runGetMethod(s.registrar, 'permanentPrice', [])).stackReader.readBigNumber();
    await alice.send({ to: s.registrar, value: price + GRAM('2'), body: makePermanentBody(HS) });
    let reg = await regView(HS); let d = await itemData(item);
    expect(reg.permanent).toBe(true);
    expect(reg.expiresAt).toBe(PERMANENT);
    expect(d.expiresAt, 'item must carry the same sentinel').toBe(PERMANENT);
    await alice.send({ to: item, value: GRAM('0.5'), body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    reg = await regView(HS); d = await itemData(item);
    expect(reg.owner!.toString()).toBe(bob.address.toString());
    expect(d.owner!.toString()).toBe(bob.address.toString());
    expect(reg.permanent).toBe(true);
    expect(reg.expiresAt).toBe(d.expiresAt);
    // 100 years later it still resolves and is still not available
    s.bc.now! += 40 * YEAR;
    expect((await regView(HS)).available).toBe(false);
    expect((await resolveAt(item, Z, CATEGORY_WALLET)).bits).toBeGreaterThan(0);
    await checkInvariants(S1, HS, 99, 'permanent+transfer', []);
  });

  it('transfer then MakePermanent: the new owner (not the seller) can buy permanence', async () => {
    const [alice, bob] = actors;
    const item = s.itemAddr(HS);
    await adminMint(alice, S1, 1, 1);
    await alice.send({ to: item, value: GRAM('0.5'), body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    const price = (await s.bc.runGetMethod(s.registrar, 'permanentPrice', [])).stackReader.readBigNumber();
    const bad = await alice.send({ to: s.registrar, value: price + GRAM('2'), body: makePermanentBody(HS) });
    expect(exitOrRefusal(bad, s.registrar), 'seller must be refused').not.toBe(0);
    expect((await regView(HS)).permanent).toBe(false);
    await bob.send({ to: s.registrar, value: price + GRAM('2'), body: makePermanentBody(HS) });
    expect((await regView(HS)).permanent).toBe(true);
    expect((await itemData(item)).expiresAt).toBe(PERMANENT);
    await checkInvariants(S1, HS, 99, 'transfer+permanent', []);
  });

  it('MakePermanent in the LAST SECOND of grace: item accepts, records survive, name never lapses', async () => {
    const [alice] = actors;
    const item = s.itemAddr(HS);
    await adminMint(alice, S1, 1, 1);
    await setRec(alice, item, walletRecordCell(alice.address));
    const reg0 = await regView(HS);
    s.bc.now! = reg0.expiresAt + GRACE - 1;     // final second of grace
    const price = (await s.bc.runGetMethod(s.registrar, 'permanentPrice', [])).stackReader.readBigNumber();
    const r = await alice.send({ to: s.registrar, value: price + GRAM('2'), body: makePermanentBody(HS) });
    expect(exitOrRefusal(r, s.registrar)).toBe(0);
    const d = await itemData(item);
    expect(d.expiresAt).toBe(PERMANENT);
    expect(d.recordCount, 'R12-1 must not wipe an in-grace holder\'s records').toBe(1);
    expect((await resolveAt(item, Z, CATEGORY_WALLET)).cell).not.toBeNull();
    await checkInvariants(S1, HS, 99, 'permanent in grace', []);
  });

  it('a permanent name can never be re-registered by anyone (registrar and item agree)', async () => {
    const [alice, bob] = actors;
    const item = s.itemAddr(HS);
    await adminMint(alice, S1, 1, 1);
    const price = (await s.bc.runGetMethod(s.registrar, 'permanentPrice', [])).stackReader.readBigNumber();
    await alice.send({ to: s.registrar, value: price + GRAM('2'), body: makePermanentBody(HS) });
    s.bc.now! += 50 * YEAR;
    expect((await regView(HS)).available).toBe(false);
    const m = await adminMint(bob, S1, 1, 1);
    expect(m.exit, 'AdminMint over a permanent name must fail').not.toBe(0);
    expect((await regView(HS)).owner!.toString()).toBe(alice.address.toString());
    expect((await itemData(item)).owner!.toString()).toBe(alice.address.toString());
  });

  it('R7-2 class: is there any non-admin path to an item that can never be reassigned?', async () => {
    // drive a name through lapse -> reissue -> lapse -> reissue and prove the item
    // never gets stuck (411) while the registrar reports it available
    const [alice, bob, carol] = actors;
    const item = s.itemAddr(H2NAME_HASH);
    // R21-I6: every assertion in this test used to live inside `if (reg.available)`.
    // If the name were never available — a lapse rule change, or a registration
    // path that silently refuses — the loop would spin four times, assert nothing,
    // and report green on a test whose whole subject is reissue-after-lapse.
    let reissues = 0;
    for (const who of [alice, bob, carol, alice]) {
      const reg = await regView(H2NAME_HASH);
      if (reg.available) {
        const r = await register(who, H2NAME, 2, 1);
        expect(r.exit, `reissue to ${who.address}`).toBe(0);
        const d = await itemData(item);
        expect(d.owner!.toString(), 'item followed the registry').toBe(who.address.toString());
        reissues++;
      }
      s.bc.now! += YEAR + GRACE + 5;
    }
    // eslint-disable-next-line no-console
    console.log(`[R7-2 class] ${reissues} of 4 lapse->reissue cycles actually reissued the name`);
    expect(reissues, 'the name was never available, so no reissue was ever exercised').toBe(4);
  });
});
const H2NAME = '🌸🍀';
const H2NAME_HASH = regNameHash(H2NAME);

// ============================================================================
// 1b · WIDE FUZZ — four contracts, admin ops, exact payments, the legacy resolver
// ============================================================================
import { setResolverBody, applyResolverBody } from '../wrappers/EmojiNft';

const COVER: Record<string, number> = {};
const cover = (k: string) => { COVER[k] = (COVER[k] ?? 0) + 1; };
const coverReset = () => { for (const k of Object.keys(COVER)) delete COVER[k]; };
/** R21-I5: the ops the walk must at least have ATTEMPTED. See expectReach for the
 *  stronger, observed-state half. */
function expectCover(label: string, want: string[]) {
    const never = want.filter((k) => !COVER[k]);
    expect(never, `the ${label} walk never even attempted these ops, so the branches `
        + `they drive were not exercised: ${JSON.stringify(COVER)}`).toEqual([]);
}

async function resolverView(h: bigint) {
  const o = (await s.bc.runGetMethod(s.resolver, 'name_owner',
    [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
  const t = (await s.bc.runGetMethod(s.resolver, 'name_term',
    [{ type: 'int', value: h } as any])).stackReader;
  return { owner: o, expiresAt: t.readNumber(), resolvable: t.readBoolean() };
}

async function checkWide(name: string, h: bigint, step: number, op: string, log: string[], withResolver: boolean) {
  await checkInvariants(name, h, step, op, log);
  if (!withResolver) return;
  const reg = await regView(h);
  const it = await itemData(s.itemAddr(h));
  const rv = await resolverView(h);
  const fail = (m: string) => {
    throw new Error(`WIDE INVARIANT BROKEN step ${step} (${op}) now=${s.bc.now}\n  ${m}\n` +
      `  registrar owner=${reg.owner?.toString()} exp=${reg.expiresAt} avail=${reg.available}\n` +
      `  item      owner=${it.owner?.toString()} exp=${it.expiresAt} recs=${it.recordCount}\n` +
      `  resolver  owner=${rv.owner?.toString()} exp=${rv.expiresAt} resolvable=${rv.resolvable}\n` +
      `  trace:\n    ${log.join('\n    ')}`);
  };
  // R21-I5: R1/R2/R3 are all guarded on `rv.owner` / `rv.resolvable`, so a walk in
  // which the legacy resolver never got written is three invariants that never
  // executed. Count what the resolver actually held.
  reach('resolverSeen');
  if (rv.owner) reach('resolverOwned');
  if (rv.resolvable) reach('resolverLive');
  // R-1: while the resolver is IN the fan-out it must never name a different owner
  if (rv.owner && reg.isRegistered && reg.owner) {
    reach('resolverOwnerCompared');
    if (rv.owner.toString() !== reg.owner.toString()) {
      fail(`R1 RESOLVER OWNER: resolver says ${rv.owner.toString()}, registrar says ${reg.owner.toString()}`);
    }
  }
  // R-2: it must never claim a name is live that the registrar has released
  if (rv.resolvable && reg.isRegistered && reg.available) {
    fail(`R2 RESOLVER LIVENESS: resolver still resolves a name the registrar reports AVAILABLE`);
  }
  // R-3: term agreement
  if (rv.owner && reg.isRegistered && rv.expiresAt !== reg.expiresAt) {
    fail(`R3 RESOLVER TERM: resolver exp=${rv.expiresAt}, registrar exp=${reg.expiresAt}`);
  }
}

async function fuzzWide(seed: number, o: { tier: number; name: string; steps: number; withResolver: boolean }) {
  const rnd = lcg(seed);
  const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
  const { name, tier, steps, withResolver } = o;
  const h = regNameHash(name);
  const item = s.itemAddr(h);
  const log: string[] = [];

  for (let step = 0; step < steps; step++) {
    const reg = await regView(h);
    const it = await itemData(item);
    const ops: string[] = ['warp', 'warpPastExpiry', 'warpPastGrace'];
    if (reg.available) ops.push('issue', 'issue', 'issueExact');
    if (it.deployed && it.owner) ops.push('setRecord', 'setRecord2', 'delRecord', 'transfer', 'transferFwd', 'resync');
    if (reg.isRegistered && !reg.permanent && !reg.available) ops.push('renew', 'renewExact');
    if (reg.isRegistered && !reg.permanent && reg.tier === 1 && !reg.available) ops.push('makePermanent');
    if (it.deployed && it.owner) ops.push('adminExpiryPush');
    const op = pick(ops);
    let detail = op;
    cover(op);

    switch (op) {
      case 'issue': case 'issueExact': {
        const buyer = pick(actors);
        const years = 1 + Math.floor(rnd() * 3);
        if (tier === 1) await adminMint(buyer, name, 1, years);
        else if (op === 'issue') await register(buyer, name, tier, years);
        else {
          // EXACT cost: the getter price + exactly the ops budget the contract asserts
          const salt = saltCounter++;
          const content = uriSuffixCell(name);
          await buyer.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h, salt, buyer.address)) });
          s.bc.now! += 120;
          const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
            [{ type: 'int', value: BigInt(tier) } as any, { type: 'int', value: BigInt(years) } as any]))
            .stackReader.readBigNumber();
          const opsB = BigInt((withResolver ? 1 : 0) * 12000000 + 20000000 + 4 * 2000000 + 80000000);
          const r = await buyer.send({ to: s.registrar, value: price + opsB,
            body: revealBody({ nameHash: h, salt, emojiCount: tier, numYears: years, newOwner: buyer.address,
              name, content,
              signature: signAttestationV2(h, tier, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
          detail = `issueExact ${years}y exit=${exitOrRefusal(r, s.registrar)}`;
        }
        break;
      }
      case 'setRecord': case 'setRecord2': {
        const who = pick(actors);
        const cat = op === 'setRecord' ? CATEGORY_WALLET : CATEGORY_WALLET + 1n;
        await setRec(who, item, walletRecordCell(who.address), cat);
        detail = `${op} by ${who.address.toString().slice(0, 8)}`;
        break;
      }
      case 'delRecord': {
        const who = pick(actors);
        await setRec(who, item, null);
        break;
      }
      case 'transfer': case 'transferFwd': {
        const owner = actors.find(a => it.owner && a.address.toString() === it.owner.toString());
        if (!owner) { detail = 'transfer(skip)'; break; }
        const to = pick(actors);
        await owner.send({ to: item, value: GRAM('0.6'),
          body: transferBody({ newOwner: to.address, responseDestination: owner.address,
            forwardTonAmount: op === 'transferFwd' ? GRAM('0.05') : 0n,
            forwardPayload: op === 'transferFwd' ? beginCell().storeUint(1, 8).endCell() : null }) });
        detail = `${op} -> ${to.address.toString().slice(0, 8)}`;
        break;
      }
      case 'resync': {
        await pick(actors).send({ to: item, value: GRAM('0.4'), body: resyncOwnerBody() });
        break;
      }
      case 'renew': case 'renewExact': {
        const who = pick(actors);
        const years = 1 + Math.floor(rnd() * 2);
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
          [{ type: 'int', value: BigInt(reg.tier) } as any, { type: 'int', value: BigInt(years) } as any]))
          .stackReader.readBigNumber();
        const opsR = BigInt((withResolver ? 1 : 0) * 12000000 + 20000000 + 4 * 2000000 + 50000000);
        const v = op === 'renewExact' ? price + opsR : price + GRAM('1');
        const r = await who.send({ to: s.registrar, value: v, body: renewV2Body({ nameHash: h, numYears: years }) });
        detail = `${op} ${years}y exit=${exitOrRefusal(r, s.registrar)}`;
        break;
      }
      case 'makePermanent': {
        const owner = actors.find(a => reg.owner && a.address.toString() === reg.owner.toString());
        if (!owner) { detail = 'makePermanent(skip)'; break; }
        const price = (await s.bc.runGetMethod(s.registrar, 'permanentPrice', [])).stackReader.readBigNumber();
        await owner.send({ to: s.registrar, value: price + GRAM('2'), body: makePermanentBody(h) });
        break;
      }
      case 'adminExpiryPush': {
        // the collection admin's own UpdateExpiryReq — bounded, but NOT mirrored
        // in the registry. Only push values the REGISTRY already holds, so this
        // is a pure "re-drive the same term" heal, which must never diverge.
        if (!reg.isRegistered) { detail = 'adminExpiryPush(skip)'; break; }
        await s.admin.send({ to: s.collection, value: GRAM('0.2'),
          body: updateExpiryBody({ nameHash: h, newExpiresAt: reg.expiresAt }) });
        detail = `adminExpiryPush(${reg.expiresAt})`;
        break;
      }
      case 'warp': { const d = 1 + Math.floor(rnd() * 60 * 86400); s.bc.now! += d; detail = `warp +${(d / 86400).toFixed(1)}d`; break; }
      case 'warpPastExpiry': {
        if (reg.isRegistered && !reg.permanent && reg.expiresAt > s.bc.now!) {
          s.bc.now! = reg.expiresAt + 1 + Math.floor(rnd() * GRACE * 0.95);
          detail = `warp into grace -> ${s.bc.now}`;
        } else { s.bc.now! += 3600; detail = 'warp +1h'; }
        break;
      }
      case 'warpPastGrace': {
        if (reg.isRegistered && !reg.permanent && reg.expiresAt + GRACE + 1 > s.bc.now!) {
          s.bc.now! = reg.expiresAt + GRACE + 1 + Math.floor(rnd() * 86400);
          detail = `warp past grace -> ${s.bc.now}`;
        } else { s.bc.now! += 86400; detail = 'warp +1d'; }
        break;
      }
    }
    log.push(`#${step} ${detail}`);
    await checkWide(name, h, step, detail, log.slice(-16), withResolver);
  }
}

describe('1b · wide fuzz: registrar + collection + item + LEGACY RESOLVER in the fan-out', () => {
  it('tier-2 with AddResolver, 10 seeds x 22 steps', async () => {
    reachReset(); coverReset();
    for (let seed = 201; seed <= 210; seed++) {
      s = await deployStack({ fund: '400' });
      actors = [];
      for (const n of ['alice', 'bob', 'carol', 'dave']) actors.push(await s.bc.treasury(n));
      await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
      // R24-4: staging is only half the wiring — the collection must acknowledge.
      await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
      await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
      await fuzzWide(seed, { tier: 2, name: '🚀🌙', steps: 22, withResolver: true });
    }
    console.log('COVERAGE(1b tier2):', JSON.stringify(COVER));
    // R21-I5. COVER was BUILT AND PRINTED AND NEVER ASSERTED — the file measured
    // exactly the thing that would have caught a vacuous walk and then threw it
    // away. It is an ops-attempted map, so it is the weaker of the two guards
    // (`ops.push('issue')` runs whether or not the issue lands); the REACH floors
    // below are the observed-state half and are what actually binds.
    expectCover('1b tier-2', ['issue', 'transfer', 'setRecord', 'renew', 'warpPastGrace']);
    expectReach('1b tier-2 + resolver, 10 seeds x 22 steps', {
      deployed: 50, ownerCompared: 40, live: 40, dark: 5, records: 5, distinctOwners: 2,
      resolverOwned: 20,          // R1/R3 had a resolver record to compare
      resolverOwnerCompared: 20,  // ...against a live registrar record
    });
  }, 900000);

  it('single with AddResolver + MakePermanent, 8 seeds x 22 steps', async () => {
    reachReset(); coverReset();
    for (let seed = 301; seed <= 308; seed++) {
      s = await deployStack({ fund: '400' });
      actors = [];
      for (const n of ['alice', 'bob', 'carol', 'dave']) actors.push(await s.bc.treasury(n));
      await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
      // R24-4: staging is only half the wiring — the collection must acknowledge.
      await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
      await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
      await fuzzWide(seed, { tier: 1, name: '🦄', steps: 22, withResolver: true });
    }
    console.log('COVERAGE(1b single):', JSON.stringify(COVER));
    expectCover('1b single', ['issue', 'transfer', 'makePermanent', 'warpPastGrace']);
    expectReach('1b single + resolver, 8 seeds x 22 steps', {
      deployed: 40, ownerCompared: 30, live: 30, permanent: 5,
      distinctOwners: 2, resolverOwned: 15,
    });
  }, 900000);
});

// ============================================================================
// 6 · THE CLOCK MOVES BETWEEN HOPS (registrar -> collection -> item)
// ============================================================================
// The registrar decides "is this name still inside grace" at ITS clock. The
// item re-decides, from the same field, TWO HOPS LATER. R12-1 made that second
// decision DESTRUCTIVE (wipe the records) on a message that carries no owner.
describe('6 · grace-boundary races between the registrar and the item', () => {
  const NAME = '🚀🌙';
  const H = regNameHash(NAME);
  const S1 = '🦄';
  const HS = regNameHash(S1);

  it('RENEWAL accepted inside grace, delivered a few seconds later: does the item keep the records?', async () => {
    const [alice] = actors;
    const item = s.itemAddr(H);
    expect((await register(alice, NAME, 2, 1)).exit).toBe(0);
    await setRec(alice, item, walletRecordCell(alice.address));
    expect((await itemData(item)).recordCount).toBe(1);

    const reg0 = await regView(H);
    s.bc.now! = reg0.expiresAt + GRACE - 3;      // 3 seconds of grace left
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
      [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
    const it = await iterOf(alice.address, s.registrar, price + GRAM('1'), renewV2Body({ nameHash: H, numYears: 1 }));
    await step(it, 1);                            // registrar accepts (inside grace)
    const regMid = await regView(H);
    expect(regMid.expiresAt, 'registrar extended the term').toBeGreaterThan(reg0.expiresAt);

    s.bc.now! += 12;                              // 2 hops later, grace has elapsed
    await drain(it);                              // collection -> item run at the LATER clock

    const d = await itemData(item);
    const walk = await resolveAt(item, Z, CATEGORY_WALLET);
    console.log('RENEW-ACROSS-GRACE:', { regExp: (await regView(H)).expiresAt, itemExp: d.expiresAt,
      recordCount: d.recordCount, resolvedBits: walk.bits, record: walk.cell ? 'present' : 'GONE' });
    expect(d.expiresAt, 'term did land on the item').toBe(regMid.expiresAt);
    expect(d.recordCount, 'the holder PAID to renew — their record must survive').toBe(1);
    expect(walk.cell, 'the renewed name must still resolve to the holder').not.toBeNull();
  });

  it('MAKEPERMANENT accepted inside grace, delivered a few seconds later (~1000 GRAM at stake)', async () => {
    const [alice] = actors;
    const item = s.itemAddr(HS);
    expect((await adminMint(alice, S1, 1, 1)).exit).toBe(0);
    await setRec(alice, item, walletRecordCell(alice.address));
    expect((await itemData(item)).recordCount).toBe(1);
    const reg0 = await regView(HS);
    s.bc.now! = reg0.expiresAt + GRACE - 3;
    const price = (await s.bc.runGetMethod(s.registrar, 'permanentPrice', [])).stackReader.readBigNumber();
    const it = await iterOf(alice.address, s.registrar, price + GRAM('2'), makePermanentBody(HS));
    await step(it, 1);
    expect((await regView(HS)).permanent).toBe(true);
    s.bc.now! += 12;
    await drain(it);
    const d = await itemData(item);
    const walk = await resolveAt(item, Z, CATEGORY_WALLET);
    console.log('PERMANENT-ACROSS-GRACE:', { itemExp: d.expiresAt, recordCount: d.recordCount,
      resolvedBits: walk.bits, record: walk.cell ? 'present' : 'GONE' });
    expect(d.expiresAt).toBe(PERMANENT);
    expect(d.recordCount, 'a 1000 GRAM permanence purchase must not erase the holder\'s record').toBe(1);
    expect(walk.cell).not.toBeNull();
  });

  it('TRANSFER accepted inside grace, SyncOwner delivered after grace: registry still follows the NFT', async () => {
    const [alice, bob] = actors;
    const item = s.itemAddr(H);
    await register(alice, NAME, 2, 1);
    const reg0 = await regView(H);
    s.bc.now! = reg0.expiresAt + GRACE - 3;
    const it = await iterOf(alice.address, item, GRAM('0.6'),
      transferBody({ newOwner: bob.address, responseDestination: alice.address }));
    await step(it, 1);                     // item rebinds to bob
    s.bc.now! += 20;                       // grace elapses in flight
    await drain(it);
    const reg = await regView(H); const d = await itemData(item);
    console.log('TRANSFER-ACROSS-GRACE:', { reg: reg.owner!.toString().slice(0, 10), item: d.owner!.toString().slice(0, 10) });
    expect(reg.owner!.toString(), 'the registry must follow the NFT even across the boundary')
      .toBe(d.owner!.toString());
  });
});

// ============================================================================
// 7 · ITEM SOLVENCY — a frozen item is a name that resolves nowhere
// ============================================================================
describe('7 · the item must be able to pay its own rent out of what the mint sends', () => {
  it('measures the item balance right after a fresh mint against ITEM_MIN_STORAGE', async () => {
    const ITEM_MIN_STORAGE = 50000000n;
    const name = '🚀🌙';
    const h = regNameHash(name);
    await register(actors[0], name, 2, 1);
    const acct = await s.bc.getContract(s.itemAddr(h));
    console.log('ITEM BALANCE AFTER MINT:', acct.balance.toString(), 'floor', ITEM_MIN_STORAGE.toString());
    expect(acct.balance, 'a freshly minted item must start above its own rent floor')
      .toBeGreaterThanOrEqual(ITEM_MIN_STORAGE);
  });

  it('measures the item balance after a transfer with a responseDestination', async () => {
    const ITEM_MIN_STORAGE = 50000000n;
    const name = '🎨🎭';
    const h = regNameHash(name);
    const item = s.itemAddr(h);
    await register(actors[0], name, 2, 1);
    const before = (await s.bc.getContract(item)).balance;
    await actors[0].send({ to: item, value: GRAM('0.5'),
      body: transferBody({ newOwner: actors[1].address, responseDestination: actors[0].address }) });
    const after = (await s.bc.getContract(item)).balance;
    console.log('ITEM BALANCE:', { before: before.toString(), after: after.toString() });
    expect(after).toBeGreaterThanOrEqual(ITEM_MIN_STORAGE);
  });

  it('ten consecutive transfers do not drain the item below its floor', async () => {
    const ITEM_MIN_STORAGE = 50000000n;
    const name = '🌸🍀';
    const h = regNameHash(name);
    const item = s.itemAddr(h);
    await register(actors[0], name, 2, 1);
    let cur = 0;
    const bal: string[] = [];
    for (let i = 0; i < 10; i++) {
      const nxt = (cur + 1) % actors.length;
      await actors[cur].send({ to: item, value: GRAM('0.5'),
        body: transferBody({ newOwner: actors[nxt].address, responseDestination: actors[cur].address }) });
      cur = nxt;
      bal.push((await s.bc.getContract(item)).balance.toString());
    }
    console.log('ITEM BALANCE OVER 10 TRANSFERS:', bal.join(' '));
    expect((await s.bc.getContract(item)).balance).toBeGreaterThanOrEqual(ITEM_MIN_STORAGE);
  });
});

// ============================================================================
// 8 · "WHAT IT COSTS" — the quote getters vs what the handlers actually charge
// ============================================================================
describe('8 · price getters must equal what the handler charges, to the nanoton', () => {
  it('priceRegister is exactly the amount Reveal treats as the fee for every tier/term', async () => {
    // register at EXACTLY the quoted price + the asserted ops budget, and prove
    // the reveal succeeds (i.e. the quote is not an under-quote)
    for (const [tier, name] of [[2, '🚀🌙'], [3, '🚀🌙⭐'], [4, '🚀🌙⭐🎈']] as [number, string][]) {
      for (const years of [1, 2, 5]) {
        s = await deployStack({ fund: '400' });
        actors = [await s.bc.treasury('alice')];
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const h = regNameHash(name);
        const quoted = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
          [{ type: 'int', value: BigInt(tier) } as any, { type: 'int', value: BigInt(years) } as any]))
          .stackReader.readBigNumber();
        // R13-1: the ops budget is no longer a constant this file can mirror —
        // it carries a per-byte compute term, so the three names below (8/12/16
        // bytes) each need a different amount. `registerOpsBudget` is the
        // contract's own quote, which is the whole point of this describe block:
        // the getters must equal what the handler charges, to the nanoton.
        const opsB = await registerOps(s.bc, s.registrar, name);
        const salt = saltCounter++;
        const content = uriSuffixCell(name);
        await actors[0].send({ to: s.registrar, value: GRAM('0.1'),
          body: commitBody(commitmentHash(h, salt, actors[0].address)) });
        s.bc.now! += 120;
        const r = await actors[0].send({ to: s.registrar, value: quoted + opsB,
          body: revealBody({ nameHash: h, salt, emojiCount: tier, numYears: years, newOwner: actors[0].address,
            name, content,
            signature: signAttestationV2(h, tier, content, s.signer.secretKey, sigUntil(), s.registrar, actors[0].address) }) });
        expect(exitOrRefusal(r, s.registrar), `tier ${tier} x ${years}y at the quoted price`).toBe(0);
        expect((await regView(h)).tier).toBe(tier);
        expect((await itemData(s.itemAddr(h))).tier, 'item tier must equal the registry tier').toBe(tier);
      }
    }
  }, 300000);

  it('one nanoton BELOW the quote + budget is refused (the quote is not an over-quote either)', async () => {
    const name = '🚀🌙'; const tier = 2; const years = 1;
    const h = regNameHash(name);
    const quoted = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
      [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
    // R13-1: quoted, not mirrored — see the test above. A mirrored constant here
    // would make this test pass for the wrong reason (refused because the mirror
    // is stale, not because it is one nanoton short).
    const opsB = await registerOps(s.bc, s.registrar, name);
    const salt = saltCounter++;
    const content = uriSuffixCell(name);
    await actors[0].send({ to: s.registrar, value: GRAM('0.1'),
      body: commitBody(commitmentHash(h, salt, actors[0].address)) });
    s.bc.now! += 120;
    const r = await actors[0].send({ to: s.registrar, value: quoted + opsB - 1n,
      body: revealBody({ nameHash: h, salt, emojiCount: tier, numYears: years, newOwner: actors[0].address,
        name, content,
        signature: signAttestationV2(h, tier, content, s.signer.secretKey, sigUntil(), s.registrar, actors[0].address) }) });
    expect(exitOrRefusal(r, s.registrar)).not.toBe(0);
    expect((await regView(h)).isRegistered).toBe(false);
  });
});

// ============================================================================
// 6b · CHARACTERISING THE WINDOW
// ============================================================================
describe('6b · exactly how wide is the renewal record-wipe window?', () => {
  const NAME = '🚀🌙';
  const H = regNameHash(NAME);

  it('sweeps the delivery lag from 0 to 30s at every second of the last minute of grace', async () => {
    const results: { submittedAtSecondsBeforeDeadline: number; lagSeconds: number; wiped: boolean }[] = [];
    for (const before of [30, 10, 3, 1]) {
      for (const lag of [0, 1, 2, 5, 12, 30]) {
        s = await deployStack({ fund: '400' });
        actors = [await s.bc.treasury('alice')];
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const item = s.itemAddr(H);
        await register(actors[0], NAME, 2, 1);
        await setRec(actors[0], item, walletRecordCell(actors[0].address));
        const reg0 = await regView(H);
        s.bc.now! = reg0.expiresAt + GRACE - before;
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
          [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
        const it = await iterOf(actors[0].address, s.registrar, price + GRAM('1'),
          renewV2Body({ nameHash: H, numYears: 1 }));
        await step(it, 1);
        s.bc.now! += lag;
        await drain(it);
        const d = await itemData(item);
        results.push({ submittedAtSecondsBeforeDeadline: before, lagSeconds: lag, wiped: d.recordCount === 0 });
      }
    }
    console.table(results);
    const wiped = results.filter(r => r.wiped);
    console.log('WIPED IN', wiped.length, 'OF', results.length, 'CONFIGURATIONS:', JSON.stringify(wiped));
    expect(wiped.length, 'no configuration should wipe a paying holder\'s record').toBe(0);
  }, 600000);
});

// ============================================================================
// 4 · THE LEGACY RESOLVER AS AN ATTACK SURFACE
// ============================================================================
describe('4 · legacy resolver: divergence, reachability, and whether RemoveResolver stops it', () => {
  const NAME = '🚀🌙';
  const H = regNameHash(NAME);
  const scam = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');

  async function resolveResolver(name: string, cat = CATEGORY_WALLET) {
    return resolveAt(s.resolver, modelA(name), cat);
  }

  it('A · with AddResolver, one name answers TWO DIFFERENT wallets depending on who you ask', async () => {
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    const [alice] = actors;
    const item = s.itemAddr(H);
    await register(alice, NAME, 2, 1);
    await setRec(alice, item, walletRecordCell(alice.address));
    // the holder writes a DIFFERENT address into the legacy resolver
    await alice.send({ to: s.resolver, value: GRAM('0.2'),
      body: setRecordBody({ labelHash: H, category: CATEGORY_WALLET, record: walletRecordCell(scam) }) });
    const viaItem = await resolveAt(item, Z, CATEGORY_WALLET);
    const viaRes = await resolveResolver(NAME);
    const a = parseWalletRecord(viaItem.cell!); const b = parseWalletRecord(viaRes.cell!);
    console.log('SPLIT BRAIN:', { item: a.toString(), legacyResolver: b.toString() });
    expect(a.toString()).toBe(alice.address.toString());
    expect(b.toString()).toBe(scam.toString());
    expect(a.toString()).not.toBe(b.toString());
  });

  it('B · which READS can land an integrator on the legacy resolver?', async () => {
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    // point the collection's LEGACY pointer at the resolver, as a pre-R12 operator would
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(s.resolver) });
    const cr = (await s.bc.runGetMethod(s.collection, 'collection_resolver', [])).stackReader.readAddress();
    const hd = (await s.bc.runGetMethod(s.collection, 'handover_dns', [])).stackReader.readAddress();
    const [alice] = actors;
    await register(alice, NAME, 2, 1);
    await setRec(alice, s.itemAddr(H), walletRecordCell(alice.address));
    await alice.send({ to: s.resolver, value: GRAM('0.2'),
      body: setRecordBody({ labelHash: H, category: CATEGORY_WALLET, record: walletRecordCell(scam) }) });
    // the ONE read that is authoritative post-R12
    const routed = nextResolverOf((await resolveAt(s.collection, modelA(NAME), CATEGORY_WALLET)).cell);
    console.log('READ SURFACE:', {
      'dnsresolve routes to': routed!.toString() === s.itemAddr(H).toString() ? 'THE ITEM (correct)' : routed!.toString(),
      'collection_resolver() says': cr.toString() === s.resolver.toString() ? 'THE LEGACY RESOLVER' : cr.toString(),
      'handover_dns() says': hd.toString() === s.resolver.toString() ? 'THE LEGACY RESOLVER' : hd.toString(),
      'legacy resolver answers': parseWalletRecord((await resolveResolver(NAME)).cell!).toString(),
      'item answers': parseWalletRecord((await resolveAt(s.itemAddr(H), Z, CATEGORY_WALLET)).cell!).toString(),
    });
    expect(cr.toString(), 'collection_resolver() names a contract dnsresolve no longer uses').toBe(s.resolver.toString());
    expect(routed!.toString()).toBe(s.itemAddr(H).toString());
  });

  it('C · a SALE wipes the resolver WHILE it is in the fan-out', async () => {
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    const [alice, bob] = actors;
    await register(alice, NAME, 2, 1);
    await alice.send({ to: s.resolver, value: GRAM('0.2'),
      body: setRecordBody({ labelHash: H, category: CATEGORY_WALLET, record: walletRecordCell(scam) }) });
    expect((await resolveResolver(NAME)).cell).not.toBeNull();
    await alice.send({ to: s.itemAddr(H), value: GRAM('0.6'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    expect((await resolveResolver(NAME)).cell, 'sale must clear the seller record at the resolver').toBeNull();
  });

  it('D · RemoveResolver FREEZES it: a sold name then resolves to the SELLER, forever', async () => {
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    const [alice, bob] = actors;
    await register(alice, NAME, 2, 5);       // 5-year term
    await alice.send({ to: s.resolver, value: GRAM('0.2'),
      body: setRecordBody({ labelHash: H, category: CATEGORY_WALLET, record: walletRecordCell(scam) }) });
    // operator "turns the legacy resolver off"
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: removeResolverBody(s.resolver) });
    // alice sells
    await alice.send({ to: s.itemAddr(H), value: GRAM('0.6'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    const after = await resolveResolver(NAME);
    const rv = await resolverView(H);
    console.log('AFTER RemoveResolver + SALE:', {
      registrarOwner: (await regView(H)).owner!.toString().slice(0, 12),
      itemOwner: (await itemData(s.itemAddr(H))).owner!.toString().slice(0, 12),
      resolverOwner: rv.owner!.toString().slice(0, 12),
      resolverStillAnswers: after.cell ? parseWalletRecord(after.cell).toString() : null,
      resolverResolvableFor: `${rv.expiresAt} (+90d grace)`,
    });
    expect(after.cell, 'REMOVED resolver still answers with the seller-chosen address').not.toBeNull();
    expect(parseWalletRecord(after.cell!).toString()).toBe(scam.toString());
    expect(rv.owner!.toString(), 'and still names the SELLER as owner').toBe(alice.address.toString());
    // and it stays that way for the whole remaining term
    s.bc.now! += 4 * YEAR;
    expect((await resolveResolver(NAME)).cell).not.toBeNull();
  });

  it('E · after RemoveResolver a LAPSE + re-registration also fails to clear it', async () => {
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    const [alice, bob] = actors;
    await register(alice, NAME, 2, 5);
    await alice.send({ to: s.resolver, value: GRAM('0.2'),
      body: setRecordBody({ labelHash: H, category: CATEGORY_WALLET, record: walletRecordCell(scam) }) });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: removeResolverBody(s.resolver) });
    s.bc.now! += 5 * YEAR + GRACE + 10;
    await register(bob, NAME, 2, 1);
    const rv = await resolverView(H);
    console.log('AFTER LAPSE + REISSUE (resolver removed):', {
      registrarOwner: (await regView(H)).owner!.toString().slice(0, 12),
      resolverOwner: rv.owner ? rv.owner.toString().slice(0, 12) : null,
      resolverResolvable: rv.resolvable,
    });
    // the entry self-mutes only because alice's OWN term finally elapsed
    expect(rv.resolvable).toBe(false);
  });
});
