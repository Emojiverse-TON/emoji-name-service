// R30-reread P5. A real registration, then the item's own surfaces:
//   * dnsresolve with a NEGATIVE / oversized category on a name that HAS records
//     (the `records.uDictGetRef(256, category as int)` path P4 could not reach)
//   * get_domain / get_full_domain / get_nft_data stack shapes
//   * R23-9's residual: MIN_RECORD_BITS is a LENGTH floor, not a TAG whitelist
//   * masterchain `newOwner` on a Reveal (the item refuses a masterchain TRANSFER
//     destination with 333; does the MINT path refuse a masterchain owner?)
import { describe, it, beforeAll, expect } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    deployStack, Stack, wireCollection, regNameHash, nameCell, uriSuffixCell,
    attest, sigUntil, registerOps, exitOf, rejectionCode, GRAM,
} from '../../../tests/_fixture';
import { commitBody, revealBody, commitmentHash, DEFAULT_COMMIT_MIN_DELAY } from '../../../wrappers/EmojiRegistrarV4';
import { itemSetRecordBody } from '../../../wrappers/EmojiNft';
import { catId } from '../../../wrappers/EmojiResolverV2';

const MAX256 = (1n << 256n) - 1n;
const NAME = '🚀🌙';

async function register(s: Stack, buyer: SandboxContract<TreasuryContract>,
                        name: string, owner?: Address) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    const salt = 0x5a17n;
    const commitment = commitmentHash(h, salt, buyer.address);
    await buyer.send({ to: s.registrar, value: toNano('0.1'), body: commitBody(commitment) });
    s.bc.now = (s.bc.now ?? 0) + DEFAULT_COMMIT_MIN_DELAY + 5;
    const sig = attest(h, 2, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address);
    const ops = await registerOps(s.bc, s.registrar, name);
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
        [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
    const res = await buyer.send({
        to: s.registrar, value: price + ops + toNano('0.5'),
        body: revealBody({
            nameHash: h, salt, emojiCount: 2, numYears: 1,
            sigValidUntil: sigUntil(s.bc), newOwner: owner ?? buyer.address,
            referrer: null, rawName: nameCell(name), content, signature: sig,
        }),
    });
    return { h, res, content };
}

describe('R30 P5 — a live item', () => {
    let s: Stack;
    let buyer: SandboxContract<TreasuryContract>;
    let h: bigint;
    let item: Address;

    beforeAll(async () => {
        s = await deployStack({});
        await wireCollection(s as any);
        buyer = await s.bc.treasury('p5buyer');
        const r = await register(s, buyer, NAME);
        h = r.h;
        item = s.itemAddr(h);
        const nd = await s.bc.runGetMethod(item, 'get_nft_data', []);
        console.log('get_nft_data stack:', nd.stack.map((e: any) => e.type), 'exit', nd.exitCode);
        expect(nd.exitCode).toBe(0);
    });

    it('get_domain / get_full_domain / get_name_data / get_records shapes', async () => {
        for (const m of ['get_domain', 'get_full_domain', 'get_name_data', 'get_records', 'get_tier', 'get_name_record']) {
            const r = await s.bc.runGetMethod(item, m, []);
            console.log(m.padEnd(16), 'exit', r.exitCode, r.stack.map((e: any) => e.type));
        }
        const d = await s.bc.runGetMethod(item, 'get_domain', []);
        const sl = (d.stack[0] as any).cell.beginParse();
        const bytes = sl.loadBuffer(sl.remainingBits / 8);
        console.log('get_domain bytes:', bytes.toString('utf8'), '=', bytes.toString('hex'));
        expect(bytes.toString('utf8')).toBe(NAME);
    });

    it('write a wallet record, then dnsresolve with -1 and 2^256-1 categories', async () => {
        const wallet = beginCell().storeUint(0x9fd3, 16).storeUint(0, 8)
            .storeAddress(buyer.address).storeUint(0, 8).endCell();
        const w = await buyer.send({ to: item, value: toNano('0.1'),
            body: itemSetRecordBody({ category: catId('wallet'), record: wallet }) });
        console.log('SetRecord exit', exitOf(w, item));
        expect(exitOf(w, item)).toBe(0);

        const sub = beginCell().storeUint(0, 8).endCell();   // "\0"
        for (const [label, cat] of [['wallet', catId('wallet')], ['-1', -1n],
                                    ['2^256-1', MAX256], ['0 (whole set)', 0n]] as [string, bigint][]) {
            let out: string;
            try {
                const r = await s.bc.runGetMethod(item, 'dnsresolve',
                    [{ type: 'slice', cell: sub } as any, { type: 'int', value: cat } as any]);
                out = `exit ${r.exitCode} ${JSON.stringify(r.stack.map((e: any) => e.type))} bits=${(r.stack[0] as any).value}`;
            } catch (e: any) { out = 'THREW ' + (e.exitCode ?? e.message); }
            console.log(`item dnsresolve("\\0", ${label}) -> ${out}`);
        }
    });

    it('R23-9 residual: a 16-bit record with a NON-TEP-81 tag is accepted', async () => {
        // MIN_RECORD_BITS is a length floor. 0x0000 is 16 bits and is not one of
        // TEP-81's five constructors (9fd3 ba93 ad01 7473 1eda).
        const garbage = beginCell().storeUint(0x0000, 16).endCell();
        const r = await buyer.send({ to: item, value: toNano('0.1'),
            body: itemSetRecordBody({ category: catId('site'), record: garbage }) });
        console.log('SetRecord(16-bit 0x0000 under `site`) exit', exitOf(r, item));
        const rec = await s.bc.runGetMethod(item, 'get_records', []);
        console.log('get_records ->', rec.stack.map((e: any) => e.type),
                    'count', (rec.stack[0] as any).value);
        // the whole-set answer now contains a leaf no strict DNSRecordSet reader can parse
        const sub = beginCell().storeUint(0, 8).endCell();
        const whole = await s.bc.runGetMethod(item, 'dnsresolve',
            [{ type: 'slice', cell: sub } as any, { type: 'int', value: 0n } as any]);
        console.log('dnsresolve("\\0", 0) exit', whole.exitCode, whole.stack.map((e: any) => e.type));
        expect(exitOf(r, item)).toBe(0);   // accepted, which is the point
    });

    it('a MASTERCHAIN owner: refused by the item on TRANSFER (333) — is it refused on MINT?', async () => {
        const mcOwner = Address.parse('-1:' + '11'.repeat(32));
        const buyer2 = await s.bc.treasury('p5buyer2');
        const { res, h: h2 } = await register(s, buyer2, '🦄🐸', mcOwner);
        const code = rejectionCode(res, s.registrar, buyer2.address);
        console.log('Reveal with masterchain newOwner -> code', code);
        const item2 = s.itemAddr(h2);
        const nd = await s.bc.runGetMethod(item2, 'get_nft_data', []);
        const ownerSlice = (nd.stack[3] as any);
        console.log('item2 get_nft_data owner slot type', ownerSlice.type);
        if (ownerSlice.type === 'slice') {
            const a = ownerSlice.cell.beginParse().loadAddress();
            console.log('item2 owner =', a.toRawString());
        }
        const ow = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h2 } as any]);
        console.log('registrar ownerOf type', (ow.stack[0] as any).type);
    });
});
