// R12ExtensionPaths.spec.ts — THE TWO EXTENSIONS, IN THE SHIPPING CONFIGURATION.
//
// ============================================================================
// WHY THIS FILE EXISTS
// ============================================================================
// `tests/MainnetDnsChain.spec.ts` is the suite docs/LAUNCH_READINESS.md cites as
// "the last place where *our tests pass* and *the product works* were different
// claims". It delegates the real mainnet domain item to the SHARED RESOLVER and
// asserts a 4-hop walk ending there.
//
// R12 moved records into each name's own NFT item and made the collection a
// router. The shipping chain is now FIVE hops ending at the item — and that
// configuration had ZERO coverage. Worse, every runbook still said to delegate a
// `.ton` parent at the resolver, which after R12 returns resolved_bits = 0 and
// takes the whole zone dark. That instruction was wrong in prose with nothing
// asserting against it.
//
// So this file pins BOTH extensions against real mainnet bytecode, in the
// configuration we actually ship, and pins the failure of the OLD instruction so
// it cannot quietly come back.
//
//   .emojiverse.ton   root -> .ton collection -> domain ITEM -> our collection -> our item
//   .emoji            (native TLD)  root -> our collection -> our item
//
// The `.ton` domain item hands the remaining label BARE ("<label>\0", no leading
// separator). Pre-R12 the collection could not serve that at all; R12b's
// consume-the-separator-if-present is what makes the production chain work.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell, beginCell, contractAddress } from '@ton/core';
import { SandboxContract, TreasuryContract, createShardAccount, internal } from '@ton/sandbox';
import { readFileSync } from 'fs';
import { deployStack, GRAM, YEAR, GRACE, Stack, sigUntil } from './_fixture';
import {
  regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
  signAttestationV2, setNftCollectionBody,
} from '../wrappers/EmojiRegistrarV4';
import { walletRecordCell, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import { itemSetRecordBody, transferBody , announceMinterBody } from '../wrappers/EmojiNft';
import { resolve, toInternalName } from '../wrappers/tonDnsClient';
import {
  MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_FOUNDATION_ITEM, cells,
} from './fixtures/mainnetDns';

const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
const CAT_NEXT_RESOLVER = BigInt(
  '0x19f02441ee588fdb26ee24b2568dd035c3c9206e11ab979be62e55558a1d17ff');
const TAG_NEXT_RESOLVER = 0xba93;
const Z = Buffer.from([0]);
const B = (x: string) => Buffer.from(x, 'utf8');
const PARENT_CODE = () => Cell.fromBase64(readFileSync('build/dns_parent.boc.b64', 'utf-8'));

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;

const NAME = '❤️❤️❤️';
const LBL = B(NAME);

/** a single dnsresolve hop */
async function ask(at: Address, bytes: Buffer, category = CATEGORY_WALLET) {
  const r = await s.bc.runGetMethod(at, 'dnsresolve', [
    { type: 'slice', cell: beginCell().storeBuffer(bytes).endCell() } as any,
    { type: 'int', value: category } as any]);
  const e: any = r.stack[1];
  return { bits: Number((r.stack[0] as any).value), cell: (e?.type === 'cell' ? e.cell : null) as Cell | null };
}
function nextResolverOf(c: Cell | null): Address | null {
  if (!c) return null;
  const sl = c.beginParse();
  if (sl.remainingBits < 16 || sl.loadUint(16) !== TAG_NEXT_RESOLVER) return null;
  return sl.loadAddress();
}
/** walk generically, exactly as a TEP-81 client does; report every hop */
async function walk(start: Address, query: Buffer) {
  const hops: { at: Address; bits: number }[] = [];
  let at = start, rest = query;
  for (let i = 0; i < 8; i++) {
    let r;
    try { r = await ask(at, rest); }
    catch { return { ok: false as const, hops, reason: 'uninit/threw at hop ' + (i + 1) }; }
    hops.push({ at, bits: r.bits });
    if (r.bits <= 0) return { ok: false as const, hops, reason: 'bits=0 (NOT FOUND)' };
    expect(r.bits, 'a zone must never claim more than it was given')
      .toBeLessThanOrEqual(rest.length * 8);
    if (r.bits === rest.length * 8) {
      // terminal: expect a wallet record
      const sl = r.cell?.beginParse();
      if (!sl || sl.remainingBits < 16) return { ok: false as const, hops, reason: 'terminal, no record' };
      const tag = sl.loadUint(16);
      if (tag !== 0x9fd3) return { ok: false as const, hops, reason: 'terminal tag ' + tag };
      return { ok: true as const, hops, address: sl.loadAddress() };
    }
    const nxt = nextResolverOf(r.cell);
    if (!nxt) return { ok: false as const, hops, reason: 'no next_resolver' };
    rest = rest.subarray(r.bits / 8);
    at = nxt;
  }
  return { ok: false as const, hops, reason: 'too many hops' };
}

const delegateBody = (to: Address) => beginCell()
  .storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
  .storeUint(CAT_NEXT_RESOLVER, 256)
  .storeRef(beginCell().storeUint(TAG_NEXT_RESOLVER, 16).storeAddress(to).endCell())
  .endCell();
const itemOwner = () => Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9');

/** register a name and put the holder's wallet record where R12 says it lives */
async function registerWithRecord(buyer: SandboxContract<TreasuryContract>, name: string, count: number) {
  const nameHash = regNameHash(name);
  const salt = 0xe0f1n;
  const content = uriSuffixCell(name);
  await buyer.send({ to: s.registrar, value: GRAM('0.1'),
    body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
  s.bc.now! += 120;
  await buyer.send({ to: s.registrar, value: GRAM('120'),
    body: revealBody({ nameHash, salt, emojiCount: count, numYears: 1, newOwner: buyer.address,
      name, content,
      signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
  const owner = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: nameHash } as any]);
  expect(owner.exitCode, `registration failed for ${name}`).toBe(0);
  await buyer.send({ to: s.itemAddr(nameHash), value: GRAM('0.1'),
    body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(buyer.address) }) });
  return nameHash;
}

beforeEach(async () => {
  s = await deployStack({ fund: '200' });
  alice = await s.bc.treasury('alice');
  bob = await s.bc.treasury('bob');
  // SHIPPING CONFIG: wire the NFT layer and deliberately do NOT AddResolver.
  await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
  // R24-4: staging is only half the wiring — the collection must acknowledge.
  await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
  for (const a of MAINNET_DNS_ACCOUNTS) {
    const { code, data } = cells(a);
    await s.bc.setShardAccount(a.address, createShardAccount({
      address: a.address, code, data, balance: GRAM('100'), workchain: a.address.workChain,
    }));
  }
});

// ===========================================================================
describe('.emojiverse.ton — the production chain, against real mainnet bytecode', () => {
  it('THE SHIPPING WALK: root -> .ton coll -> domain item -> our collection -> our item -> wallet', async () => {
    await registerWithRecord(alice, NAME, 3);

    // the entire integration: one message from the domain owner, pointing the
    // parent at our COLLECTION (R12 target; it used to be the resolver)
    const d = await s.bc.sendMessage(internal({
      from: itemOwner(), to: MAINNET_FOUNDATION_ITEM.address,
      value: GRAM('0.05'), body: delegateBody(s.collection),
    }));
    expect(d.transactions.some(t => (t.description as any)?.computePhase?.exitCode === 0)).toBe(true);

    const q = toInternalName(`${NAME}.foundation.ton`);
    const r = await walk(MAINNET_ROOT.address, q);
    expect(r.ok, `${r.reason}\n${JSON.stringify(r.hops.map(h => ({ at: h.at.toString(), bits: h.bits })), null, 2)}`).toBe(true);
    expect(r.address!.toString()).toBe(alice.address.toString());

    // five hops, and the last two are OURS
    expect(r.hops.length, 'root, .ton coll, domain item, our collection, our item').toBe(5);
    expect(r.hops[3].at.toString()).toBe(s.collection.toString());
    expect(r.hops[4].at.toString()).toBe(s.itemAddr(regNameHash(NAME)).toString());
    // the domain ITEM hands us the label BARE — the shape R9-1 called unserveable
    expect(r.hops[2].bits, 'the .ton item consumes only its self byte').toBe(8);
    // and we leave exactly the separator for the item
    expect(r.hops[4].bits, 'the item is asked with a lone "\\0"').toBe(8);
  });

  it('THE OLD INSTRUCTION IS NOW FATAL: delegating to the RESOLVER takes the zone dark', async () => {
    await registerWithRecord(alice, NAME, 3);
    await s.bc.sendMessage(internal({
      from: itemOwner(), to: MAINNET_FOUNDATION_ITEM.address,
      value: GRAM('0.05'), body: delegateBody(s.resolver),   // the pre-R12 runbook target
    }));
    const r = await walk(MAINNET_ROOT.address, toInternalName(`${NAME}.foundation.ton`));
    expect(r.ok, 'the legacy resolver holds no records post-R12').toBe(false);
    // it dies at the resolver, silently — no bounce, no exit code, just not-found
    expect(r.hops[r.hops.length - 1].at.toString()).toBe(s.resolver.toString());
    // ...and re-pointing at the collection repairs it with one message
    await s.bc.sendMessage(internal({
      from: itemOwner(), to: MAINNET_FOUNDATION_ITEM.address,
      value: GRAM('0.05'), body: delegateBody(s.collection),
    }));
    const fixed = await walk(MAINNET_ROOT.address, toInternalName(`${NAME}.foundation.ton`));
    expect(fixed.ok, fixed.reason).toBe(true);
    expect(fixed.address!.toString()).toBe(alice.address.toString());
  });

  it('the shipped client resolves the production chain end to end', async () => {
    await registerWithRecord(alice, NAME, 3);
    await s.bc.sendMessage(internal({
      from: itemOwner(), to: MAINNET_FOUNDATION_ITEM.address,
      value: GRAM('0.05'), body: delegateBody(s.collection),
    }));
    // the shipped client takes a plain get-method function returning {bits, data}
    const client = async (addr: string, _m: string, args: { subdomain: Buffer; category: bigint }) => {
      const r = await s.bc.runGetMethod(Address.parse(addr), 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(args.subdomain).endCell() } as any,
        { type: 'int', value: args.category } as any]);
      if (r.exitCode !== 0) throw new Error(`exit_code ${r.exitCode}`);
      const e: any = r.stack[1];
      return { bits: Number((r.stack[0] as any).value),
               data: (e?.type === 'cell' ? e.cell : null) as Cell | null };
    };
    const res = await resolve(client as any, MAINNET_ROOT.address.toString(), `${NAME}.foundation.ton`);
    expect(res.ok, res.reason).toBe(true);
    expect(res.address!.toString()).toBe(alice.address.toString());
  });
});

// ===========================================================================
describe('.emoji — the native-TLD chain', () => {
  /** a config-#4-style root entry for `.emoji`: consumes "\0emoji", leaves "\0" */
  async function nativeRoot(): Promise<Address> {
    const data = beginCell().storeAddress(s.admin.address).storeAddress(s.collection)
      .storeUint(3, 8).endCell();   // mode 3 = CONSUME_LABEL_LEAVE_SEPARATOR (zone shape)
    const addr = contractAddress(0, { code: PARENT_CODE(), data });
    await s.bc.sendMessage(internal({
      from: s.admin.address, to: addr, value: GRAM('5'),
      body: beginCell().endCell(), stateInit: { code: PARENT_CODE(), data },
    }));
    return addr;
  }

  it('a native .emoji root walks root -> our collection -> our item -> wallet', async () => {
    await registerWithRecord(alice, NAME, 3);
    const root = await nativeRoot();
    // the whole internal name, as a root-walking client sends it
    const q = Buffer.concat([Z, B('emoji'), Z, LBL, Z]);
    const r = await walk(root, q);
    expect(r.ok, `${r.reason}\n${JSON.stringify(r.hops.map(h => ({ at: h.at.toString(), bits: h.bits })))}`).toBe(true);
    expect(r.address!.toString()).toBe(alice.address.toString());
    expect(r.hops.length).toBe(3);
    expect(r.hops[1].at.toString()).toBe(s.collection.toString());
    expect(r.hops[2].at.toString()).toBe(s.itemAddr(regNameHash(NAME)).toString());
  });

  it('a client entering AT our collection resolves under both models', async () => {
    await registerWithRecord(alice, NAME, 3);
    const item = s.itemAddr(regNameHash(NAME));
    // MODEL B — root-walking client sends the whole name to the zone
    const b = await walk(s.collection, Buffer.concat([Z, B('emoji'), Z, LBL, Z]));
    expect(b.ok, b.reason).toBe(true);
    expect(b.address!.toString()).toBe(alice.address.toString());
    // MODEL A — zone-table client strips the suffix first
    const a = await walk(s.collection, Buffer.concat([Z, LBL, Z]));
    expect(a.ok, a.reason).toBe(true);
    expect(a.address!.toString()).toBe(alice.address.toString());
    // MODEL C — an item-style parent hands the label bare (R12b)
    const c = await walk(s.collection, Buffer.concat([LBL, Z]));
    expect(c.ok, c.reason).toBe(true);
    expect(c.address!.toString()).toBe(alice.address.toString());
    // all three land on the same item
    for (const w of [a, b, c]) expect(w.hops[w.hops.length - 1].at.toString()).toBe(item.toString());
  });
});

// ===========================================================================
describe('the two extensions agree — the root-agnostic property survives R12', () => {
  it('one registration answers identically via .emojiverse.ton and via .emoji', async () => {
    await registerWithRecord(alice, NAME, 3);
    await s.bc.sendMessage(internal({
      from: itemOwner(), to: MAINNET_FOUNDATION_ITEM.address,
      value: GRAM('0.05'), body: delegateBody(s.collection),
    }));
    const root = await nativeRootFor(s);

    const viaTon = await walk(MAINNET_ROOT.address, toInternalName(`${NAME}.foundation.ton`));
    const viaEmoji = await walk(root, Buffer.concat([Z, B('emoji'), Z, LBL, Z]));
    expect(viaTon.ok && viaEmoji.ok, 'both extensions resolve').toBe(true);
    expect(viaEmoji.address!.toString()).toBe(viaTon.address!.toString());
    // and both terminate at the SAME item — one name, one contract, one answer
    expect(viaEmoji.hops[viaEmoji.hops.length - 1].at.toString())
      .toBe(viaTon.hops[viaTon.hops.length - 1].at.toString());
  });

  it('a TRANSFER re-points both extensions at once, with no per-zone work', async () => {
    const nameHash = await registerWithRecord(alice, NAME, 3);
    await s.bc.sendMessage(internal({
      from: itemOwner(), to: MAINNET_FOUNDATION_ITEM.address,
      value: GRAM('0.05'), body: delegateBody(s.collection),
    }));
    const root = await nativeRootFor(s);
    const item = s.itemAddr(nameHash);

    await alice.send({ to: item, value: GRAM('0.6'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    // sold: records wiped, so BOTH extensions stop answering with the seller
    for (const [label, w] of [
      ['.emojiverse.ton', await walk(MAINNET_ROOT.address, toInternalName(`${NAME}.foundation.ton`))],
      ['.emoji', await walk(root, Buffer.concat([Z, B('emoji'), Z, LBL, Z]))],
    ] as const) {
      expect(w.ok, `${label}: a sold name must not resolve to the seller`).toBe(false);
    }
    // the buyer sets their own record once, and both extensions follow
    await bob.send({ to: item, value: GRAM('0.1'),
      body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(bob.address) }) });
    const viaTon = await walk(MAINNET_ROOT.address, toInternalName(`${NAME}.foundation.ton`));
    const viaEmoji = await walk(root, Buffer.concat([Z, B('emoji'), Z, LBL, Z]));
    expect(viaTon.address!.toString()).toBe(bob.address.toString());
    expect(viaEmoji.address!.toString()).toBe(bob.address.toString());
  });

  it('a LAPSED name goes dark on both extensions (F-6 at the terminal hop)', async () => {
    await registerWithRecord(alice, NAME, 3);
    await s.bc.sendMessage(internal({
      from: itemOwner(), to: MAINNET_FOUNDATION_ITEM.address,
      value: GRAM('0.05'), body: delegateBody(s.collection),
    }));
    const root = await nativeRootFor(s);
    expect((await walk(MAINNET_ROOT.address, toInternalName(`${NAME}.foundation.ton`))).ok).toBe(true);

    s.bc.now! += YEAR + GRACE + 10;
    const viaTon = await walk(MAINNET_ROOT.address, toInternalName(`${NAME}.foundation.ton`));
    const viaEmoji = await walk(root, Buffer.concat([Z, B('emoji'), Z, LBL, Z]));
    expect(viaTon.ok).toBe(false);
    expect(viaEmoji.ok).toBe(false);
    // both die AT THE ITEM — the contract that owns the term is the authority
    const itemAddr = s.itemAddr(regNameHash(NAME)).toString();
    expect(viaTon.hops[viaTon.hops.length - 1].at.toString()).toBe(itemAddr);
    expect(viaEmoji.hops[viaEmoji.hops.length - 1].at.toString()).toBe(itemAddr);
  });
});

/** deploy a config-#4-style `.emoji` root (mode 3 = zone shape) */
async function nativeRootFor(st: Stack): Promise<Address> {
  const data = beginCell().storeAddress(st.admin.address).storeAddress(st.collection)
    .storeUint(3, 8).endCell();
  const addr = contractAddress(0, { code: PARENT_CODE(), data });
  await st.bc.sendMessage(internal({
    from: st.admin.address, to: addr, value: GRAM('5'),
    body: beginCell().endCell(), stateInit: { code: PARENT_CODE(), data },
  }));
  return addr;
}
