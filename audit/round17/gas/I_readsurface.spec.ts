// R17-I. The READ surface under load.
//   I1  collection dnsresolve — the label byte-walk (TON DNS's get_top_domain_bits class)
//   I2  every registrar getter at 32,000 names and at 900 auction lots: which ones
//       cross the 1,000,000-gas mark that public RPC gas caps sit on?
import { describe, it } from 'vitest';
import { Address, Cell, beginCell, contractAddress } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import { legacyFees, g, pad, padr } from './_g17';
import { deployStack, GRAM, REG_CODE, uriSuffixCell, regNameHash } from '../../../tests/_fixture';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
} from '../../../wrappers/EmojiRegistrarV4';
import { bigRegistrarStorage, emptyNames, emptyAuctions, keyAt, addrOf, implant } from '../../../tests/_scale';

const RPC_CAP = 1_000_000;

describe('R17-I read surface under load', () => {

    it('I1. collection dnsresolve label walk vs query length', async () => {
        const s = await deployStack({ fund: '200' });
        legacyFees(s.bc);
        console.log('\ncollection dnsresolve("\\0<label>\\0") — one iteration per label BYTE');
        console.log('  ' + pad('label B', 9) + pad('query bits', 12) + pad('gas', 9) + pad('exit', 7) + '  resolved bits');
        for (const n of [2, 8, 32, 64, 100, 124]) {
            const q = beginCell().storeUint(0, 8).storeBuffer(Buffer.alloc(n, 0x41)).storeUint(0, 8).endCell();
            const sl = q.beginParse();
            try {
                const r: any = await s.bc.runGetMethod(s.collection, 'dnsresolve',
                    [{ type: 'slice', cell: q } as any, { type: 'int', value: 0n } as any]);
                const bits = r.stackReader.readBigNumber();
                console.log(`  ${pad(n, 9)}${pad(sl.remainingBits, 12)}${pad(Number(r.gasUsed ?? 0), 9)}${pad(r.exitCode, 7)}  ${bits}`);
            } catch (e: any) { console.log(`  ${pad(n, 9)} threw ${/exit_code: (-?\d+)/.exec(e.message)?.[1] ?? e.message}`); }
        }
        // no terminator at all -> the loop runs to the end of the slice
        const noTerm = beginCell().storeBuffer(Buffer.alloc(126, 0x41)).endCell();
        try {
            const r: any = await s.bc.runGetMethod(s.collection, 'dnsresolve', [{ type: 'slice', cell: noTerm } as any, { type: 'int', value: 0n } as any]);
            console.log(`  126 B, NO terminator: gas ${Number(r.gasUsed ?? 0)} exit ${r.exitCode} -> ${r.stackReader.readBigNumber()} bits (must be 0)`);
        } catch (e: any) { console.log(`  126 B, NO terminator threw ${e.message}`); }
    });

    it('I2. registrar getters at scale — which cross a 1,000,000-gas RPC cap?', async () => {
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        legacyFees(bc);
        const admin = await bc.treasury('admin', { balance: GRAM('1000000') });
        const kp = keyPairFromSeed(Buffer.alloc(32, 7));
        const cfgRef = registrarV2StorageCell({
            admin: admin.address, config: { feeDestination: admin.address, signerPublicKey: kp.publicKey, nftCollection: null,
                prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [] },
            resolvers: [] }).refs[0];
        const content = uriSuffixCell('\u{1F680}');

        const scenarios: [string, number, number][] = [
            ['0 names / 0 lots', 0, 0],
            ['32,000 names / 0 lots', 32000, 0],
            ['0 names / 500 lots', 0, 500],
            ['0 names / 900 lots', 0, 900],
            ['32,000 names / 900 lots', 32000, 900],
        ];
        const getters: [string, any[]][] = [
            ['totalNames', []], ['freeBalance', []], ['totalEscrowedBids', []],
            ['contractInfo', []], ['traction', []], ['resolverCount', []],
            ['isRegistered', [{ type: 'int', value: keyAt(5) }]],
            ['isAvailable', [{ type: 'int', value: keyAt(5) }]],
            ['expiryOf', [{ type: 'int', value: keyAt(5) }]],
            ['hasAuction', [{ type: 'int', value: keyAt(1_000_000) }]],
            ['partnerShare', []],
        ];
        for (const [label, nNames, nLots] of scenarios) {
            const names = emptyNames();
            for (let i = 0; i < nNames; i++) names.set(keyAt(i), { owner: addrOf(i % 997), expiresAt: 1900000000, emojiCount: 3, isPermanent: false, syncNonce: 1 });
            const auctions = emptyAuctions();
            for (let i = 0; i < nLots; i++) auctions.set(keyAt(1_000_000 + i), {
                // R24-6: `listedAt` is the struct's FIRST field now.
                listedAt: 1800000000, highBidder: addrOf(i % 401), highBid: 150_000_000_000n, startBid: 150_000_000_000n,
                duration: 86400, endsAt: 1800100000, numYears: 1, emojiCount: 1, content, label: content });   // R20-7
            const data = bigRegistrarStorage({ admin: admin.address, config: cfgRef, names, auctions, totalNames: nNames });
            const addr = contractAddress(0, { code: REG_CODE(), data });
            await implant(bc, addr, REG_CODE(), data, GRAM('500000'));
            const out: string[] = [];
            for (const [m, args] of getters) {
                try {
                    const r: any = await bc.runGetMethod(addr, m, args as any);
                    const gas = Number(r.gasUsed ?? 0);
                    out.push(`${padr(m, 20)}${pad(gas, 10)}${gas > RPC_CAP ? '  <-- OVER 1,000,000' : ''}`);
                } catch (e: any) { out.push(`${padr(m, 20)}  THREW ${/exit_code: (-?\d+)/.exec(e.message)?.[1] ?? e.message}`); }
            }
            console.log(`\n${label}`);
            console.log('  ' + out.join('\n  '));
        }
    });
});
