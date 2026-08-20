// R16/DNS · D — the delegating side contracts, and the claims made about them.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell, beginCell, contractAddress, Dictionary } from '@ton/core';
import { SandboxContract, TreasuryContract, createShardAccount, internal } from '@ton/sandbox';
import { readFileSync } from 'fs';
import { deployStack, GRAM, Stack } from '../../../tests/_fixture';
import { setNftCollectionBody } from '../../../wrappers/EmojiRegistrarV4';
import { announceMinterBody } from '../../../wrappers/EmojiNft';
import { CATEGORY_WALLET } from '../../../wrappers/EmojiResolverV2';
import {
    MAINNET_DNS_ACCOUNTS, MAINNET_TON_COLLECTION, cells,
} from '../../../tests/fixtures/mainnetDns';
import { resolveAt, subOf, readRecord, register, Z } from './_dnsfix';

const bocOf = (n: string) => Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

beforeEach(async () => {
    s = await deployStack({ fund: '100' });
    alice = await s.bc.treasury('alice');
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

describe('D1 · "an unregistered name behaves exactly like .ton" — is that true?', () => {
    it('compares our router against the production .ton collection for an unknown label', async () => {
        const unknown = Buffer.from('\0zzzznobodyhasthisdomain9911\0', 'latin1');
        const ton = await resolveAt(s, MAINNET_TON_COLLECTION.address, subOf(unknown), CATEGORY_WALLET);
        const ours = await resolveAt(s, s.collection, subOf(Buffer.from('\0🐉🐉🐉\0', 'utf8')), CATEGORY_WALLET);
        const tonRec = readRecord(ton.cell);
        const ourRec = readRecord(ours.cell);
        console.log(`[D1] .ton collection, unknown label -> bits=${ton.bits} tag=0x${tonRec.tag.toString(16)} ` +
            `-> ${tonRec.address?.toString().slice(0, 12) ?? 'none'}`);
        console.log(`[D1] our collection, unknown label -> bits=${ours.bits} tag=0x${ourRec.tag.toString(16)} ` +
            `-> ${ourRec.address?.toString().slice(0, 12) ?? 'none'}`);
        // both must behave the same way for the R12 "matches .ton exactly" claim to hold
        expect(ton.bits > 0, '.ton delegates an unknown label to a derived item').toBe(true);
        expect(ours.bits > 0).toBe(true);
        expect(tonRec.tag).toBe(0xba93);
        expect(ourRec.tag).toBe(0xba93);
    });
});

describe('D2 · dns_probe — what a wildcard resolver will answer for', () => {
    let probe: Address;
    beforeEach(async () => {
        const code = bocOf('dns_probe');
        const data = beginCell().storeAddress(s.admin.address).storeAddress(alice.address).endCell();
        probe = contractAddress(0, { code, data });
        await s.bc.sendMessage(internal({
            from: s.admin.address, to: probe, value: GRAM('1'),
            body: beginCell().endCell(), stateInit: { code, data },
        }));
    });

    it('answers authoritatively for names at ANY depth, and for ragged input', async () => {
        const rows: string[] = [];
        const cases: [string, Buffer][] = [
            ['\\0label\\0', Buffer.from('\0label\0', 'latin1')],
            ['deep: \\0a\\0b\\0c\\0', Buffer.from('\0a\0b\0c\0', 'latin1')],
            ['no terminator', Buffer.from('label', 'latin1')],
            ['\\0 only', Z],
            ['\\0\\0\\0', Buffer.from([0, 0, 0])],
        ];
        for (const [what, q] of cases) {
            const r = await resolveAt(s, probe, subOf(q), CATEGORY_WALLET);
            const rec = readRecord(r.cell);
            rows.push(`  ${what.padEnd(20)} n=${String(q.length * 8).padStart(4)} bits=${String(r.bits).padStart(4)}` +
                ` tag=0x${rec.tag.toString(16)} -> ${rec.address?.toString().slice(0, 10) ?? 'none'}`);
        }
        // ragged: 12 bits, no byte-alignment guard at all
        const ragged: any = await resolveAt(s, probe, beginCell().storeUint(1, 12).endCell(), CATEGORY_WALLET);
        rows.push(`  ${'RAGGED 12 bits'.padEnd(20)} n=  12 bits=${String(ragged.bits).padStart(4)}` +
            ` exit=${ragged.exit}`);
        console.log('[D2] dns_probe:\n' + rows.join('\n'));
        // the deep case is the one that matters: one wildcard answers for every
        // sub-subdomain of the zone it is delegated from.
        const deep = await resolveAt(s, probe, subOf(Buffer.from('\0a\0b\0c\0', 'latin1')), CATEGORY_WALLET);
        expect(deep.bits).toBe(7 * 8);
        expect(readRecord(deep.cell).address!.toString()).toBe(alice.address.toString());
        // ...and it reports a NON-BYTE-ALIGNED resolved_bits for a ragged query
        expect(ragged.exit, 'no ERR_BAD_SUBDOMAIN guard').toBe(0);
        expect(ragged.bits % 8, 'resolved_bits is not byte-aligned').not.toBe(0);
    });

    it('category 0 really does return a dictionary (STATUS.md bug #4)', async () => {
        const r = await resolveAt(s, probe, subOf(Buffer.from('\0x\0', 'latin1')), 0n);
        const d = Dictionary.loadDirect(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell(), r.cell!);
        console.log(`[D2b] category 0 -> dict with ${d.size} entry(ies), keys ` +
            [...d.keys()].map(k => k.toString(16).slice(0, 8)).join(','));
        expect(d.size).toBe(1);
        expect(d.has(BigInt('0x' + CATEGORY_WALLET.toString(16)))).toBe(true);
    });
});

describe('D3 · dns_parent — the stand-in parent', () => {
    let parent: Address;
    const deployParent = async (mode: number) => {
        const code = bocOf('dns_parent');
        const data = beginCell().storeAddress(s.admin.address).storeAddress(s.collection)
            .storeUint(mode, 8).endCell();
        const at = contractAddress(0, { code, data });
        await s.bc.sendMessage(internal({
            from: s.admin.address, to: at, value: GRAM('1'),
            body: beginCell().endCell(), stateInit: { code, data },
        }));
        return at;
    };

    it('mode 0 returns a RECORD together with resolved_bits = 0, which TEP-81 reads as NOT FOUND', async () => {
        parent = await deployParent(0);
        const bare = await resolveAt(s, parent, subOf(Buffer.from('🚀🌙\0', 'utf8')), CATEGORY_WALLET);
        const withSep = await resolveAt(s, parent, subOf(Buffer.from('\0🚀🌙\0', 'utf8')), CATEGORY_WALLET);
        console.log(`[D3] mode 0, bare label   -> bits=${bare.bits} ` +
            `tag=0x${readRecord(bare.cell).tag.toString(16)}`);
        console.log(`[D3] mode 0, with \\0 sep -> bits=${withSep.bits} ` +
            `tag=0x${readRecord(withSep.cell).tag.toString(16)}`);
        // bits = 0 AND a dns_next_resolver record: a walker that reads the record
        // before checking resolved_bits re-queries with an UNSHRUNK name.
        expect(bare.bits).toBe(0);
        expect(readRecord(bare.cell).tag).toBe(0xba93);
        expect(withSep.bits).toBe(8);
    });

    it('a walker that ignores resolved_bits=0 would spin; wrappers/tonDnsClient.ts does not', async () => {
        parent = await deployParent(0);
        const { resolve } = await import('../../../wrappers/tonDnsClient');
        const call = async (address: string, _m: string, args: { subdomain: Buffer; category: bigint }) => {
            const r = await resolveAt(s, Address.parse(address), subOf(args.subdomain), args.category);
            if (r.exit !== 0) throw new Error(`exit ${r.exit}`);
            return { bits: r.bits, data: r.cell };
        };
        const res = await resolve(call, parent.toString(), '🚀🌙.x');
        console.log(`[D3b] walk from a mode-0 parent -> ok=${res.ok} hops=${res.hops.length} ` +
            `reason="${res.reason}"`);
        expect(res.ok).toBe(false);
        expect(res.reason).toMatch(/not found/);
    });
});
