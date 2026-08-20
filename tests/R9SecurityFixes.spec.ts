// R9SecurityFixes.spec.ts — regression tests pinning the three round-9 fixes
// found by the deeper adversarial sweep. Each asserts the SECURE behaviour, so it
// fails if any fix is ever reverted.
//
//   FIX 1 (HIGH)  — AcceptAdminTransfer clears a staged signer rotation, so a
//                   departing admin cannot install their key under the successor.
//   FIX 2 (MED)   — AcceptAdminTransfer clears a staged timelock decrease, so the
//                   successor never inherits a 0-second anti-theft window.
//   FIX 3 (LOW)   — MakePermanent syncs the resolver authoritatively (SyncNameOwner,
//                   0xb2033a58) not term-only (UpdateNameExpiry, 0x9f81b3d2), so a
//                   grace-edge upgrade can never delete the resolver entry.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import { deployStack, GRAM, YEAR, GRACE, exitOf, exitOrRefusal, Stack, sigUntil, ADMIN_PATH_VALUE } from './_fixture';
import {
  regNameHash, uriSuffixCell, adminMintBody, makePermanentBody, signAttestationV2,
  setNftCollectionBody, addResolverBody,
  updateSignerBody, applySignerBody, signSignerRotation,
  initiateAdminTransferBody, acceptAdminTransferBody, setAdminTimelockBody,
  DEFAULT_ADMIN_TIMELOCK, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import { walletRecordCell, CATEGORY_WALLET, setRecordBody } from '../wrappers/EmojiResolverV2';
import { announceMinterBody } from '../wrappers/EmojiNft';

const OP_SYNC_NAME_OWNER = 0xb2033a58;   // authoritative (owner + term)
const OP_UPDATE_EXPIRY   = 0x9f81b3d2;   // term-only (the wrong one for a live-state change)

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let buyer: SandboxContract<TreasuryContract>;
let eve: SandboxContract<TreasuryContract>;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
  (await s.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any)))
    .stackReader.readBigNumber();
const keyInt = (pk: Buffer) => BigInt('0x' + pk.toString('hex'));
async function pendingSigner() {
  const r = await s.bc.runGetMethod(s.registrar, 'pendingSigner', []);
  return { key: r.stackReader.readBigNumber(), at: r.stackReader.readBigNumber() };
}
/** opcodes of every message the registrar emitted to the resolver in this result */
function regToResolverOpcodes(res: any): number[] {
  const out: number[] = [];
  for (const t of res.transactions)
    for (const m of t.outMessages.values())
      if (t.address.toString(16).padStart(64, '0') === s.registrar.hash.toString('hex')
          && m.info.dest?.toString() === s.resolver.toString()) {
        const b = (m.body as Cell).beginParse();
        if (b.remainingBits >= 32) out.push(b.loadUint(32));
      }
  return out;
}
/** the resolver's authoritative owner for a name, keyed by nameHash (null = not resolving) */
async function resolverOwner(nameHash: bigint): Promise<string | null> {
  const r = await s.bc.runGetMethod(s.resolver, 'name_owner', [{ type: 'int', value: nameHash } as any]);
  return r.stackReader.readAddressOpt()?.toString() ?? null;
}

beforeEach(async () => {
  s = await deployStack({ fund: '80' });
  alice = await s.bc.treasury('alice');
  buyer = await s.bc.treasury('buyer');
  eve = await s.bc.treasury('eve');
  await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
  // R24-4: staging is only half the wiring — the collection must acknowledge.
  await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
  await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
});

describe('FIX 1 — a staged signer rotation does NOT survive an admin handover', () => {
  it('AcceptAdminTransfer clears pendingSigner; a post-accept ApplySigner has nothing to apply', async () => {
    const honest = await num(s.registrar, 'signerKey');
    const mallory = keyPairFromSeed(Buffer.alloc(32, 0x4d));
    const proof = signSignerRotation(mallory.secretKey, mallory.publicKey, s.registrar);

    // departing admin stages a rotation to their own key, then hands over
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: updateSignerBody(mallory.publicKey, proof) });
    expect((await pendingSigner()).key).toBe(keyInt(mallory.publicKey)); // staged
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: initiateAdminTransferBody(buyer.address) });
    s.bc.now! += DEFAULT_ADMIN_TIMELOCK + 1;
    const acc = await buyer.send({ to: s.registrar, value: GRAM('0.2'), body: acceptAdminTransferBody() });
    expect(exitOf(acc, s.registrar)).toBe(0);

    // SECURE: the staged signer is gone, so anyone's ApplySigner is a no-op error
    expect((await pendingSigner()).key).toBe(0n);
    expect((await pendingSigner()).at).toBe(0n);
    const applied = await eve.send({ to: s.registrar, value: GRAM('0.2'), body: applySignerBody() });
    // R14B1-3: 459 REFUNDS now. ApplySigner is permissionless by design, so a
    // caller who finds nothing staged is the expected loser of a keeper race —
    // and a throw kept their whole message value (measured: 0.998943 of 1.0).
    expect(exitOrRefusal(applied, s.registrar)).toBe(459); // ERR_NO_PENDING_SIGNER
    expect(await num(s.registrar, 'signerKey')).toBe(honest); // signer unchanged
  });
});

describe('FIX 2 — a staged timelock decrease does NOT survive an admin handover', () => {
  it('the successor inherits the prior timelock, not a 0-second window', async () => {
    // departing admin stages a decrease to 0, then hands over so it would mature at accept
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setAdminTimelockBody(0) });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: initiateAdminTransferBody(buyer.address) });
    s.bc.now! += DEFAULT_ADMIN_TIMELOCK + 1;
    await buyer.send({ to: s.registrar, value: GRAM('0.2'), body: acceptAdminTransferBody() });

    // SECURE: the successor's anti-theft timelock is NOT 0
    expect(await num(s.registrar, 'adminTimelock')).toBe(BigInt(DEFAULT_ADMIN_TIMELOCK));
    // prove the protection is intact: a stolen-key initiate cannot accept instantly
    await buyer.send({ to: s.registrar, value: GRAM('0.2'), body: initiateAdminTransferBody(eve.address) });
    const instant = await eve.send({ to: s.registrar, value: GRAM('0.2'), body: acceptAdminTransferBody() });
    expect(exitOf(instant, s.registrar)).toBe(420); // ERR_TIMELOCK_ACTIVE — window intact
  });
});

describe('FIX 3 — MakePermanent syncs the resolver authoritatively', () => {
  async function mintSingleToAlice(): Promise<bigint> {
    const name = '🔥';
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    // R10-2 raised the AdminMint floor to opsBudgetRegister + ADMIN_COMPUTE_BUDGET
    // (0.444 GRAM), so the long-name byte-walk can never exhaust the gas its own
    // message value bought. 0.6 clears it with headroom.
    await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
      body: adminMintBody({ nameHash, emojiCount: 1, numYears: 1, owner: alice.address, name, content,
        signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
    return nameHash;
  }

  it('emits SyncNameOwner (0xb2033a58), not term-only UpdateNameExpiry (0x9f81b3d2)', async () => {
    const nameHash = await mintSingleToAlice();
    const perm = await num(s.registrar, 'permanentPrice');
    const res = await alice.send({ to: s.registrar, value: perm + GRAM('0.6'), body: makePermanentBody(nameHash) });
    expect(exitOf(res, s.registrar)).toBe(0);
    const ops = regToResolverOpcodes(res);
    expect(ops).toContain(OP_SYNC_NAME_OWNER);
    expect(ops).not.toContain(OP_UPDATE_EXPIRY);
  });

  it('end-to-end: a permanent single still resolves at the resolver, forever', async () => {
    const nameHash = await mintSingleToAlice();
    expect(await resolverOwner(nameHash)).toBe(alice.address.toString()); // resolves after mint
    const perm = await num(s.registrar, 'permanentPrice');
    await alice.send({ to: s.registrar, value: perm + GRAM('0.6'), body: makePermanentBody(nameHash) });
    const isPerm = (await s.bc.runGetMethod(s.registrar, 'isPermanent',
      [{ type: 'int', value: nameHash } as any])).stackReader.readBoolean();
    expect(isPerm).toBe(true);
    // still resolves right after the upgrade (authoritative sync re-affirmed it)...
    expect(await resolverOwner(nameHash)).toBe(alice.address.toString());
    // ...and far past any grace window (permanent never lapses; the old term-only
    // push would have let a grace-edge upgrade delete this entry — R9-6).
    s.bc.now! += 20 * YEAR;
    expect(await resolverOwner(nameHash)).toBe(alice.address.toString());
  });
});
