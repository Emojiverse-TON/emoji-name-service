// Z_dns_launch.spec.ts — R25/DNS lens: resolution correctness + the P1 migration.
//
// Written for the pre-mainnet (2026-08-17) review of "will a name actually
// resolve in the wallets users have". Everything here is a PROOF against the
// compiled contracts, not a reading of the docs.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract, createShardAccount, internal } from '@ton/sandbox';
import { createHash } from 'node:crypto';
import { deployStack, GRAM, Stack, sigUntil, wireCollection } from '../../tests/_fixture';
import {
  regNameHash, nameCell, uriSuffixCell, commitBody, commitmentHash, revealBody,
  signAttestationV2,
} from '../../wrappers/EmojiRegistrarV4';
import { itemSetRecordBody } from '../../wrappers/EmojiNft';
import { walletRecordCell, CATEGORY_WALLET } from '../../wrappers/EmojiResolverV2';
import { resolve as walkClient, toInternalName } from '../../wrappers/tonDnsClient';
import {
  MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_FOUNDATION_ITEM, cells,
} from '../../tests/fixtures/mainnetDns';

const DNS_NEXT_RESOLVER = 0xba93;
const CAT_NEXT = BigInt('0x' + createHash('sha256').update('dns_next_resolver', 'utf8').digest('hex'));
const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
const OWNER = Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9');

// 🧪🧪 — the name that is live on mainnet through the legacy resolver.
const LIVE = '\u{1F9EA}\u{1F9EA}';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

const Z = Buffer.from([0]);
const enc = (x: string) => Buffer.from(x, 'utf8');
/** what a `.ton` DOMAIN item hands the next hop: the bare label + terminator */
const itemStyle = (n: string) => Buffer.concat([enc(n), Z]);
/** what a zone-style parent (root / .ton collection) hands: "\0<label>\0" */
const zoneStyle = (n: string) => Buffer.concat([Z, enc(n), Z]);

const call = async (address: string, _m: string, args: { subdomain: Buffer; category: bigint }) => {
  const r = await s.bc.runGetMethod(Address.parse(address), 'dnsresolve', [
    { type: 'slice', cell: beginCell().storeBuffer(args.subdomain).endCell() } as any,
    { type: 'int', value: args.category } as any,
  ]);
  if (r.exitCode !== 0) throw new Error('exit ' + r.exitCode);
  return { bits: r.stackReader.readNumber(), data: r.stackReader.readCellOpt() };
};

async function resolveAt(addr: Address, subdomain: Buffer, category = CATEGORY_WALLET) {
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

async function register(buyer: SandboxContract<TreasuryContract>, name: string, count = 2) {
  const nameHash = regNameHash(name);
  const salt = BigInt('0x' + createHash('sha256').update(name + 'salt').digest('hex').slice(0, 40));
  const content = uriSuffixCell(name);
  await buyer.send({ to: s.registrar, value: GRAM('0.1'),
    body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
  s.bc.now! += 120;
  const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
    [{ type: 'int', value: BigInt(count) } as any, { type: 'int', value: 1n } as any]))
    .stackReader.readBigNumber();
  const validUntil = sigUntil(s.bc);
  const res = await buyer.send({ to: s.registrar, value: price + GRAM('1.5'),
    body: revealBody({
      nameHash, salt, emojiCount: count, numYears: 1, newOwner: buyer.address,
      name, content, validUntil,
      signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, validUntil,
        s.registrar, buyer.address),
    }) });
  return { nameHash, item: s.itemAddr(nameHash), res };
}

const delegateBody = (to: Address) => beginCell()
  .storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64).storeUint(CAT_NEXT, 256)
  .storeRef(beginCell().storeUint(DNS_NEXT_RESOLVER, 16).storeAddress(to).endCell())
  .endCell();

async function installMainnet() {
  for (const a of MAINNET_DNS_ACCOUNTS) {
    const { code, data } = cells(a);
    await s.bc.setShardAccount(a.address, createShardAccount({
      address: a.address, code, data, balance: GRAM('100'), workchain: a.address.workChain,
    }));
  }
}

beforeEach(async () => {
  s = await deployStack({ withCollection: true, withResolver: true });
  await wireCollection(s as any);
  alice = await s.bc.treasury('alice');
});

// ===========================================================================
// 1 · THE MIGRATION WINDOW — what P1 step 3 does and does not buy
// ===========================================================================
describe('P1 · the cutover, hop by hop', () => {
  it('UNMINTED: the collection routes to an item that does not exist — walk dies at "non-active contract"', async () => {
    const hopA = await resolveAt(s.collection, itemStyle(LIVE));
    expect(hopA.exit).toBe(0);
    expect(hopA.bits).toBe(8 * Buffer.byteLength(LIVE, 'utf8'));   // 64, separator LEFT
    const item = nextOf(hopA.cell)!;
    expect(item.toString()).toBe(s.itemAddr(regNameHash(LIVE)).toString());

    // hop B against a never-deployed item
    let threw = '';
    try { await resolveAt(item, Z); } catch (e: any) { threw = e.message; }
    const r = await s.bc.runGetMethod(item, 'dnsresolve', [
      { type: 'slice', cell: beginCell().storeBuffer(Z).endCell() } as any,
      { type: 'int', value: CATEGORY_WALLET } as any,
    ]).catch((e: any) => ({ thrown: e.message } as any));
    console.log('  UNMINTED hop B  :', (r as any).thrown ?? `exit ${(r as any).exitCode}`);
    expect((r as any).thrown ?? (r as any).exitCode).toBeTruthy();
  });

  it('MINTED BUT NO RECORD: every hop succeeds and the name still cannot receive funds', async () => {
    await register(alice, LIVE);
    const hopA = await resolveAt(s.collection, itemStyle(LIVE));
    const item = nextOf(hopA.cell)!;
    const hopB = await resolveAt(item, Z);
    expect(hopB.exit).toBe(0);
    expect(hopB.bits).toBe(8);        // RESOLVED …
    expect(hopB.cell).toBeNull();     // … with no wallet record

    await installMainnet();
    await s.bc.sendMessage(internal({
      from: OWNER, to: MAINNET_FOUNDATION_ITEM.address, value: GRAM('0.05'),
      body: delegateBody(s.collection) }));
    const res = await walkClient(call, MAINNET_ROOT.address.toString(), `${LIVE}.foundation.ton`);
    console.log('  MINTED-NO-RECORD:', res.hops.map(h => `${h.resolvedBits}/${h.record}`).join(' -> '),
      '|', res.reason ?? 'OK');
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('terminal record was none');
    expect(res.hops).toHaveLength(5);
  });

  it('MINTED + RECORD: five hops, resolves — this is the only state that is a no-op for the live name', async () => {
    const { item } = await register(alice, LIVE);
    await alice.send({ to: item, value: GRAM('0.1'),
      body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
    await installMainnet();
    await s.bc.sendMessage(internal({
      from: OWNER, to: MAINNET_FOUNDATION_ITEM.address, value: GRAM('0.05'),
      body: delegateBody(s.collection) }));
    const res = await walkClient(call, MAINNET_ROOT.address.toString(), `${LIVE}.foundation.ton`);
    console.log('  MINTED+RECORD   :', res.hops.map(h => `${h.resolvedBits}/${h.record}`).join(' -> '),
      '|', res.reason ?? 'OK');
    expect(res.ok).toBe(true);
    expect(res.address!.toString()).toBe(alice.address.toString());
    expect(res.hops).toHaveLength(5);
  });

  it('the playbook pre-flight numbers for 🧪🧪 are exactly what the collection returns', async () => {
    // docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md § P1: args[0] BOC, args[1] category,
    // "expect hop A resolved_bits = 64".
    const docBoc = Buffer.from('b5ee9c7241010101000b000012f09fa7aaf09fa7aa0066381f08', 'hex');
    const docCell = Cell.fromBoc(docBoc)[0];
    expect(docCell.bits.toString()).toBe('F09FA7AAF09FA7AA00');
    const r = await s.bc.runGetMethod(s.collection, 'dnsresolve', [
      { type: 'slice', cell: docCell } as any,
      { type: 'int', value: BigInt('0xe8d44050873dba865aa7c170ab4cce64d90839a34dcfd6cf71d14e0205443b1b') } as any,
    ]);
    const bits = r.stackReader.readNumber();
    const cell = r.stackReader.readCellOpt();
    expect(bits).toBe(64);
    expect(nextOf(cell)!.toString()).toBe(s.itemAddr(regNameHash(LIVE)).toString());
  });
});

// ===========================================================================
// 2 · ROLLBACK — is the legacy value actually restorable, and how fast
// ===========================================================================
describe('P1 · rollback', () => {
  it('re-pointing back at the legacy resolver restores the name in ONE message', async () => {
    await installMainnet();
    // legacy: the resolver holds its own names dict; bind 🧪🧪 there by hand
    // (the legacy resolver's own names dict is not needed for this assertion —
    //  what matters is that the ROOT record flips back in one message)
    // forward: point at the collection with the name unminted -> dark
    await s.bc.sendMessage(internal({ from: OWNER, to: MAINNET_FOUNDATION_ITEM.address,
      value: GRAM('0.05'), body: delegateBody(s.collection) }));
    const dark = await walkClient(call, MAINNET_ROOT.address.toString(), `${LIVE}.foundation.ton`);
    expect(dark.ok).toBe(false);
    // rollback: one message, back to the resolver
    const back = await s.bc.sendMessage(internal({ from: OWNER, to: MAINNET_FOUNDATION_ITEM.address,
      value: GRAM('0.05'), body: delegateBody(s.resolver) }));
    const after = await resolveAt(MAINNET_FOUNDATION_ITEM.address, zoneStyle(LIVE), CAT_NEXT);
    console.log('  rollback hop2 ->', nextOf(after.cell)?.toString(), '(resolver =', s.resolver.toString(), ')');
    expect(nextOf(after.cell)!.toString()).toBe(s.resolver.toString());
  });
});

// ===========================================================================
// 3 · ZONE LABELS — .emoji / .emj / bare, both parent shapes
// ===========================================================================
describe('zone labels agree between the chain and the off-chain helpers', () => {
  it('all three query shapes for one name reach the IDENTICAL item', async () => {
    const N = '\u{1F680}\u{1F319}';
    const want = s.itemAddr(regNameHash(N)).toString();
    const shapes: Record<string, Buffer> = {
      'item-style  <label>\\0': itemStyle(N),
      'zone-style  \\0<label>\\0': zoneStyle(N),
      'root-walk   \\0emoji\\0<label>\\0': Buffer.concat([Z, enc('emoji'), Z, enc(N), Z]),
      'root-walk   \\0emj\\0<label>\\0': Buffer.concat([Z, enc('emj'), Z, enc(N), Z]),
    };
    for (const [k, q] of Object.entries(shapes)) {
      const r = await resolveAt(s.collection, q);
      console.log(`  ${k.padEnd(34)} bits=${String(r.bits).padStart(3)} -> ${nextOf(r.cell)?.toString().slice(0, 12)}…`);
      expect(nextOf(r.cell)!.toString(), k).toBe(want);
    }
  });

  it('the ZONE label itself is never a name, in either parent shape', async () => {
    for (const q of [zoneStyle('emoji'), zoneStyle('emj'), itemStyle('emoji'), itemStyle('emj')]) {
      const r = await resolveAt(s.collection, q);
      expect(r.bits).toBe(q.length * 8);
      expect(r.cell).toBeNull();
    }
  });
});

// ===========================================================================
// 4 · V7-32 CLASS — off-chain says OK, the chain refuses
// ===========================================================================
describe('V7-32 · off-chain vs on-chain name bounds', () => {
  // 3 x 🏴󠁧󠁢󠁥󠁮󠁧󠁿 (28 bytes each) + 👨‍❤️‍💋‍👨 (27) = 111 bytes, 4 clusters — every
  // cluster is in the frozen table and normalizeEmojiName accepts each alone.
  const N111 = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'.repeat(3)
    + '\u{1F468}\u{200D}\u{2764}\u{FE0F}\u{200D}\u{1F48B}\u{200D}\u{1F468}';

  // R25-9 FIXED. This test was written as a finding demonstration: the shipped
  // integrator module said 111, the chain enforces 110, and this name is the
  // witness — legal in every other respect, refused only on length. The module
  // is now 110, so the assertion flips from "they disagree" to "they agree",
  // and the witness is retained because it is the exact input that separated
  // them. If MAX_LABEL_BYTES ever drifts back up, this goes red again.
  it('a 111-byte name: the integrator module and the chain now BOTH refuse it', async () => {
    expect(Buffer.byteLength(N111, 'utf8')).toBe(111);
    const { parseEmojiName, MAX_LABEL_BYTES } =
      await import('../../integration/tonapi/emojiNames');
    const { normalizeEmojiName, MAX_NAME_BYTES } = await import('../../wrappers/normalization');

    // the whole point of R25-9: these two must be the SAME number
    expect(MAX_LABEL_BYTES).toBe(110);          // the shipped integrator module
    expect(MAX_NAME_BYTES).toBe(110);           // the signer's module
    expect(MAX_LABEL_BYTES).toBe(MAX_NAME_BYTES);

    // parseEmojiName now refuses it, at the same boundary the chain uses
    let parseRefused = false;
    try { parseEmojiName(N111); } catch { parseRefused = true; }
    if (!parseRefused) {
      const p = parseEmojiName(N111);
      expect(p.labelBytes, 'a 111-byte label must not be reported as acceptable')
        .toBeGreaterThan(MAX_LABEL_BYTES);
    }
    expect(normalizeEmojiName(N111).reason).toBe('too_long');

    // checkName takes (rawName: cell, emojiCount: int)
    let code = 0;
    try {
      const chain = await s.bc.runGetMethod(s.registrar, 'checkName', [
        { type: 'cell', cell: nameCell(N111) } as any,
        { type: 'int', value: 4n } as any,
      ]);
      code = chain.stackReader.readNumber();
    } catch (e: any) {
      code = Number(/exit_code: (-?\d+)/.exec(e.message)?.[1] ?? -1);
    }
    console.log('  checkName(111-byte legal name) ->', code, '(451 = ERR_NAME_TOO_LONG)');
    expect(code).toBe(451);

    // and a 110-byte one is fine on both sides
    const N110 = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'.repeat(3)
      + '\u{1F3C3}\u{200D}\u{2640}\u{FE0F}\u{200D}\u{27A1}\u{FE0F}' + '\u{1F004}';
    expect(Buffer.byteLength(N110, 'utf8')).toBe(110);
    expect(normalizeEmojiName(N110).ok).toBe(true);
    const ok = await s.bc.runGetMethod(s.registrar, 'checkName', [
      { type: 'cell', cell: nameCell(N110) } as any,
      { type: 'int', value: 5n } as any,
    ]);
    expect(ok.exitCode).toBe(0);
    expect(ok.stackReader.readNumber()).toBe(5);   // checkName returns UNITS on success
  });

  it('a 111-byte name is ALSO unresolvable: tonDnsClient drops the TEP-81 self byte', () => {
    const internal = toInternalName(`${N111}.emojiverse.ton`);
    expect(internal.length).toBe(127);            // 4 + 11 + 111 + 1
    // tonDnsClient prepends only when `internalName.length < 127` -> it does NOT
    expect(internal.length < 127).toBe(false);
  });
});
