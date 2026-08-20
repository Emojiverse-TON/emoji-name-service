import { describe, it, expect, beforeEach } from 'vitest';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, Cell, beginCell, toNano, contractAddress, Dictionary } from '@ton/core';
import { createHash } from 'crypto';
import { runTolkCompiler } from '@ton/tolk-js';
import * as fs from 'fs'; import * as path from 'path';
import { subdomainCell, CATEGORY_WALLET, parseWalletRecord } from '../wrappers/EmojiResolverV2';

const ROOT = path.resolve(__dirname, '..');
async function compile(e: string): Promise<Cell> {
  const r = await runTolkCompiler({ entrypointFileName: e,
    fsReadCallback: (p: string) => fs.readFileSync(path.join(ROOT, 'contracts', path.basename(p)), 'utf-8') });
  if (r.status === 'error') throw new Error(r.message);
  return Cell.fromBoc(Buffer.from(r.codeBoc64, 'base64'))[0];
}

describe('dns_probe — information-free delegation probe', () => {
  let code: Cell, bc: Blockchain, admin: SandboxContract<TreasuryContract>,
      other: SandboxContract<TreasuryContract>, target: SandboxContract<TreasuryContract>, addr: Address;

  beforeEach(async () => {
    code = code ?? await compile('dns_probe.tolk');
    bc = await Blockchain.create();
    admin = await bc.treasury('admin');
    other = await bc.treasury('other');
    target = await bc.treasury('target');
    const data = beginCell().storeAddress(admin.address).storeAddress(target.address).endCell();
    addr = contractAddress(0, { code, data });
    await admin.send({ to: addr, value: toNano('0.5'), init: { code, data }, bounce: false });
  });

  const resolve = async (label: string, cat = CATEGORY_WALLET) => {
    const r = await bc.runGetMethod(addr, 'dnsresolve',
      [{ type: 'slice', cell: subdomainCell(label) }, { type: 'int', value: cat }]);
    const st = r.stackReader;
    const bits = st.readNumber();
    const cell = st.readCellOpt();
    return { bits, addr: cell ? parseWalletRecord(cell) : null };
  };

  it('Q1. resolves ANY label to the configured target (wildcard)', async () => {
    for (const l of ['🧪🧪', '🚀', 'anything', '👨‍👩‍👧']) {
      const r = await resolve(l);
      expect(r.bits).toBeGreaterThan(0);
      expect(r.addr!.equals(target.address)).toBe(true);
    }
  });

  it('Q2. stores NO per-name state — the contract cannot reveal which names matter', async () => {
    // identical answers regardless of label is the privacy property
    const a = await resolve('🧪🧪');
    const b = await resolve('completely-different');
    expect(a.addr!.equals(b.addr!)).toBe(true);
    expect(a.bits).not.toBe(b.bits);   // only the label length differs
  });

  it('Q3. category 0 returns a DICT of records; the wallet category returns the record', async () => {
    // Real clients (tonapi) query category 0 and parse the answer as a
    // dictionary of category -> record ref. Returning a bare record here made
    // them fail with "not enough refs" — caught against a live client, not in
    // sandbox, which is exactly why this assertion is now specific.
    const r = await bc.runGetMethod(addr, 'dnsresolve',
      [{ type: 'slice', cell: subdomainCell('x') }, { type: 'int', value: 0n }]);
    const st = r.stackReader;
    expect(st.readNumber()).toBeGreaterThan(0);
    const dictCell = st.readCellOpt();
    expect(dictCell).not.toBe(null);
    const d = Dictionary.loadDirect(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell(), dictCell!);
    const walletKey = BigInt('0x' + createHash('sha256').update('wallet').digest('hex'));
    const rec = d.get(walletKey);
    expect(rec).toBeDefined();
    expect(parseWalletRecord(rec!).equals(target.address)).toBe(true);

    // the specific-category path still returns the bare record
    expect((await resolve('x')).addr!.equals(target.address)).toBe(true);
  });

  it('Q4. an unknown category resolves the label but returns no record', async () => {
    const r = await resolve('x', 12345n);
    expect(r.bits).toBeGreaterThan(0);
    expect(r.addr).toBe(null);
  });

  it('Q5. only admin can repoint the target', async () => {
    const body = (t: Address) => beginCell().storeUint(1, 32).storeUint(0, 64).storeAddress(t).endCell();
    await other.send({ to: addr, value: toNano('0.1'), body: body(other.address) });
    expect((await resolve('x')).addr!.equals(target.address)).toBe(true);   // unchanged
    await admin.send({ to: addr, value: toNano('0.1'), body: body(other.address) });
    expect((await resolve('x')).addr!.equals(other.address)).toBe(true);
  });

  it('Q6. an empty query returns not-found', async () => {
    const r = await bc.runGetMethod(addr, 'dnsresolve',
      [{ type: 'slice', cell: beginCell().endCell() }, { type: 'int', value: CATEGORY_WALLET }]);
    expect(r.stackReader.readNumber()).toBe(0);
  });
});
