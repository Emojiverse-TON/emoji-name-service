// R17-J. Pin the exact WithdrawFees lot ceiling and the exact sweep break-even.
import { describe, it } from 'vitest';
import { contractAddress } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import { legacyFees, phasesAt, g, pad } from './_g17';
import { GRAM, REG_CODE, uriSuffixCell } from '../../../tests/_fixture';
import {
    withdrawFeesBody, sweepCommitmentBody, commitBody, commitmentHash,
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
} from '../../../wrappers/EmojiRegistrarV4';
import { bigRegistrarStorage, emptyNames, emptyAuctions, keyAt, addrOf, implant } from '../../../tests/_scale';

describe('R17-J exact ceilings', () => {
  it('J1. binary search the exact WithdrawFees lot ceiling', async () => {
    const bc = await Blockchain.create(); bc.now = 1800000000; legacyFees(bc);
    const admin = await bc.treasury('admin', { balance: GRAM('10000000') });
    const kp = keyPairFromSeed(Buffer.alloc(32, 7));
    const cfgRef = registrarV2StorageCell({ admin: admin.address, config: {
        feeDestination: admin.address, signerPublicKey: kp.publicKey, nftCollection: null,
        prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
        commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [] }, resolvers: [] }).refs[0];
    const content = uriSuffixCell('\u{1F680}');
    const build = async (n: number) => {
      const auctions = emptyAuctions();
      for (let i = 0; i < n; i++) auctions.set(keyAt(6_000_000 + i), {
        // R24-6: `listedAt` is the struct's FIRST field now.
        listedAt: 1800000000, highBidder: addrOf(i % 401), highBid: 150_000_000_000n, startBid: 150_000_000_000n,
        duration: 86400, endsAt: 1800100000, numYears: 1, emojiCount: 1, content, label: content });   // R20-7
      const data = bigRegistrarStorage({ admin: admin.address, config: cfgRef, names: emptyNames(), auctions, totalNames: 0 });
      const addr = contractAddress(0, { code: REG_CODE(), data });
      await implant(bc, addr, REG_CODE(), data, GRAM('500000'));
      return addr;
    };
    let lo = 800, hi = 900;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      const addr = await build(mid);
      const r = await admin.send({ to: addr, value: GRAM('50'), body: withdrawFeesBody(1n, admin.address) });
      const ph = phasesAt(r, addr);
      console.log(`  lots ${pad(mid,4)}: exit ${pad(ph?.exit,5)} gas ${pad(ph?.gasUsed,8)}`);
      if (ph?.exit === 0) lo = mid; else hi = mid;
    }
    console.log(`  => WithdrawFees LAST WORKING lot count = ${lo}; FIRST FAILING = ${hi} (uncatchable exit -14 at the 1,000,000 global gas_limit)`);
  });

  it('J2. binary search the exact sweep break-even lot count', async () => {
    const bc = await Blockchain.create(); bc.now = 1800000000; legacyFees(bc);
    const admin = await bc.treasury('admin', { balance: GRAM('10000000') });
    const sweeper = await bc.treasury('sw', { balance: GRAM('100000') });
    const kp = keyPairFromSeed(Buffer.alloc(32, 7));
    const cfgRef = registrarV2StorageCell({ admin: admin.address, config: {
        feeDestination: admin.address, signerPublicKey: kp.publicKey, nftCollection: null,
        prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
        commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [] }, resolvers: [] }).refs[0];
    const content = uriSuffixCell('\u{1F680}');
    let clock = 1800000000;
    let lo = 20, hi = 40;
    while (hi - lo > 1) {
      const n = (lo + hi) >> 1;
      const auctions = emptyAuctions();
      for (let i = 0; i < n; i++) auctions.set(keyAt(7_000_000 + i), {
        // R24-6: `listedAt` is the struct's FIRST field now.
        listedAt: 1800000000, highBidder: addrOf(i % 401), highBid: 150_000_000_000n, startBid: 150_000_000_000n,
        duration: 86400, endsAt: 2000000000, numYears: 1, emojiCount: 1, content, label: content });   // R20-7
      const data = bigRegistrarStorage({ admin: admin.address, config: cfgRef, names: emptyNames(), auctions, totalNames: 0 });
      const addr = contractAddress(0, { code: REG_CODE(), data });
      await implant(bc, addr, REG_CODE(), data, GRAM('500000'));
      const c = commitmentHash(31337n + BigInt(n), 5n, sweeper.address);
      bc.now = clock; await sweeper.send({ to: addr, value: GRAM('0.05'), body: commitBody(c) });
      bc.now = clock + 90000;
      const before = (await bc.getContract(sweeper.address)).balance;
      await sweeper.send({ to: addr, value: GRAM('1'), body: sweepCommitmentBody(c) });
      const after = (await bc.getContract(sweeper.address)).balance;
      const net = after - before;
      console.log(`  lots ${pad(n,4)}: net to sweeper ${g(net)}`);
      if (net > 0n) lo = n; else hi = n;
      clock += 200000;
    }
    console.log(`  => sweeping is profitable up to ${lo} live lots; at ${hi} it is a LOSS and no rational bot runs it.`);
  });
});
