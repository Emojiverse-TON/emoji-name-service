// R16 NFT-layer audit helpers. Additive only.
import { Address, beginCell, Cell, Builder } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { expect } from 'vitest';
import {
  deployStack, GRAM, YEAR, GRACE, exitOrRefusal, exitOf, registerOps, Stack,
  attest, ATT_PURPOSE, sigUntil, ITEM_CODE, regNameHash, uriSuffixCell,
} from '../../../tests/_fixture';
import {
  commitBody, commitmentHash, revealBody, setNftCollectionBody,
  adminMintBody, adminImportBody, adoptItemBody, ADOPT_ITEM_MIN_VALUE,
  pushTermBody, renewBody, makePermanentBody,
} from '../../../wrappers/EmojiRegistrarV4';
import { itemAddress , announceMinterBody } from '../../../wrappers/EmojiNft';

export { deployStack, GRAM, YEAR, GRACE, exitOrRefusal, exitOf, registerOps, attest,
         ATT_PURPOSE, sigUntil, ITEM_CODE, regNameHash, uriSuffixCell, internal };
export type { Stack };
export { setNftCollectionBody, adminMintBody, adminImportBody, adoptItemBody,
         ADOPT_ITEM_MIN_VALUE, commitBody, commitmentHash, revealBody, pushTermBody,
         renewBody, makePermanentBody };

export function item(s: Stack, h: bigint): Address {
  return itemAddress(ITEM_CODE(), h, s.collection);
}

export async function num(s: Stack, addr: Address, method: string, args: bigint[] = []) {
  const r = await s.bc.runGetMethod(addr, method, args.map((v) => ({ type: 'int', value: v } as any)));
  return r.stackReader.readBigNumber();
}

/** raw get-method call returning the stack items untyped */
export async function raw(s: Stack, addr: Address, method: string, args: any[] = []) {
  return s.bc.runGetMethod(addr, method, args);
}

export async function regOwner(s: Stack, h: bigint): Promise<Address> {
  return (await s.bc.runGetMethod(s.registrar, 'ownerOf',
    [{ type: 'int', value: h } as any])).stackReader.readAddress();
}

export async function itemOwner(s: Stack, h: bigint): Promise<Address | null> {
  const r = await s.bc.runGetMethod(item(s, h), 'get_nft_data', []);
  r.stackReader.readBoolean(); r.stackReader.readBigNumber(); r.stackReader.readAddress();
  return r.stackReader.readAddressOpt();
}
export async function itemNonce(s: Stack, h: bigint): Promise<number> {
  const r = await s.bc.runGetMethod(item(s, h), 'get_tier', []);
  r.stackReader.readNumber();
  return r.stackReader.readNumber();
}
export async function itemRec(s: Stack, h: bigint) {
  const r = await s.bc.runGetMethod(item(s, h), 'get_name_record', []);
  return { expiresAt: r.stackReader.readNumber(), reserved: r.stackReader.readBoolean(),
           inGrace: r.stackReader.readBoolean() };
}
export async function itemRecords(s: Stack, h: bigint) {
  const r = await s.bc.runGetMethod(item(s, h), 'get_records', []);
  return { count: r.stackReader.readNumber(), dict: r.stackReader.readCellOpt() };
}
export async function balOf(s: Stack, a: Address): Promise<bigint> {
  return (await s.bc.getContract(a)).balance;
}

/** Buy a name the normal way (commit/reveal). Returns nameHash. */
export async function register(s: Stack, name: string, count: number,
                               buyer: SandboxContract<TreasuryContract>, years = 1): Promise<bigint> {
  const h = regNameHash(name), content = uriSuffixCell(name), salt = 0x5a17n;
  await buyer.send({ to: s.registrar, value: GRAM('0.1'),
    body: commitBody(commitmentHash(h, salt, buyer.address)) });
  s.bc.now! += 120;
  const price = await num(s, s.registrar, 'priceRegister', [BigInt(count), BigInt(years)]);
  const ops = await registerOps(s.bc, s.registrar, name);
  const r = await buyer.send({ to: s.registrar, value: price + ops + GRAM('1'),
    body: revealBody({ nameHash: h, salt, emojiCount: count, numYears: years,
      newOwner: buyer.address, name, content,
      signature: attest(h, count, content, s.signer.secretKey, undefined, s.registrar, buyer.address) }) });
  expect(exitOrRefusal(r, s.registrar), `register ${name}`).toBe(0);
  return h;
}

export async function wire(s: Stack) {
  await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
  // R24-4: staging is only half the wiring — the collection must acknowledge.
  await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
}
