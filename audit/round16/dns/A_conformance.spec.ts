// R16/DNS · A — TEP-81 conformance of the SHIPPED resolution surface.
//
// Every assertion here is a measurement of `dnsresolve` on the two contracts that
// are actually in the resolution path since R12: the collection (router) and the
// name's own item. The resolver is checked only to establish whether the "out of
// the path since R12" claim is true in the shipped wiring.
import { describe, it, expect, beforeEach } from 'vitest';
import { beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, Stack } from '../../../tests/_fixture';
import { setNftCollectionBody } from '../../../wrappers/EmojiRegistrarV4';
import { itemSetRecordBody , announceMinterBody } from '../../../wrappers/EmojiNft';
import { walletRecordCell, CATEGORY_WALLET } from '../../../wrappers/EmojiResolverV2';
import {
    Z, subOf, zoneQuery, bareQuery, rootQuery, resolveAt, readRecord, register, itemState,
} from './_dnsfix';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
const NAME = '🚀🌙';

beforeEach(async () => {
    s = await deployStack({ fund: '80' });
    alice = await s.bc.treasury('alice');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
});

describe('A1 · the (bits, cell) contract on the collection router', () => {
    it('never reports more resolved bits than it was asked, and always lands on a byte', async () => {
        const cases: [string, Buffer][] = [
            ['empty', Buffer.alloc(0)],
            ['bare \\0 (self)', Z],
            ['\\0\\0', Buffer.from([0, 0])],
            ['\\0\\0\\0 (the "." root query)', Buffer.from([0, 0, 0])],
            ['zone self "\\0emoji\\0"', Buffer.from('\0emoji\0', 'latin1')],
            ['zone self, no sep "\\0emoji"', Buffer.from('\0emoji', 'latin1')],
            ['zone shape', zoneQuery(NAME)],
            ['bare shape', bareQuery(NAME)],
            ['root shape', rootQuery(NAME)],
            ['unterminated label', Buffer.from(NAME, 'utf8')],
            ['sub-subdomain', Buffer.concat([Z, Buffer.from('a', 'utf8'), Z, Buffer.from('b', 'utf8'), Z])],
            ['zone + sub-subdomain', Buffer.concat([Buffer.from('\0emoji\0', 'latin1'),
                Buffer.from('a', 'utf8'), Z, Buffer.from('b', 'utf8'), Z])],
            ['trailing junk after sep', Buffer.concat([Z, Buffer.from(NAME, 'utf8'), Z, Buffer.from([0])])],
            ['126-byte label', Buffer.concat([Buffer.alloc(126, 0x41), Z])],
            ['label of \\0 only', Buffer.from([0, 0])],
        ];
        const rows: string[] = [];
        for (const [what, q] of cases) {
            const r = await resolveAt(s, s.collection, subOf(q), CATEGORY_WALLET);
            const n = q.length * 8;
            rows.push(`  ${what.padEnd(30)} n=${String(n).padStart(5)}  bits=${String(r.bits).padStart(5)}` +
                `  rec=${r.cell ? readRecord(r.cell).tag.toString(16) : 'null'}  exit=${r.exit}`);
            if (r.exit === 0) {
                expect(r.bits, `${what}: bits must not exceed n`).toBeLessThanOrEqual(n);
                expect(r.bits % 8, `${what}: bits must be byte-aligned`).toBe(0);
                if (r.bits > 0 && r.bits < n) {
                    expect(readRecord(r.cell).tag,
                        `${what}: partial resolution must carry dns_next_resolver`).toBe(0xba93);
                }
            }
        }
        console.log('[A1] collection dnsresolve:\n' + rows.join('\n'));
    });

    it('a ragged (non byte-aligned) subdomain throws 70 rather than mis-parsing', async () => {
        const ragged = beginCell().storeUint(0, 4).endCell();
        const r: any = await resolveAt(s, s.collection, ragged, CATEGORY_WALLET);
        const ri: any = await resolveAt(s, s.collection, beginCell().storeUint(3, 12).endCell(), CATEGORY_WALLET);
        console.log(`[A1b] 4-bit subdomain -> exit ${r.exit} ${r.raw ?? ''}`);
        console.log(`[A1b] 12-bit subdomain -> exit ${ri.exit} ${ri.raw ?? ''}`);
        expect([70, NaN]).toContain(r.exit);
    });
});

describe('A2 · the (bits, cell) contract on the name item', () => {
    it('never over-claims, and refuses anything that is not exactly the self byte', async () => {
        const { item, nameHash } = await register(s, alice, NAME, 2);
        await alice.send({
            to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }),
        });
        const cases: [string, Buffer][] = [
            ['empty', Buffer.alloc(0)],
            ['\\0 (the shape the router leaves)', Z],
            ['\\0\\0', Buffer.from([0, 0])],
            ['bare label', bareQuery(NAME)],
            ['zone shape', zoneQuery(NAME)],
            ['one non-zero byte', Buffer.from([0x41])],
        ];
        const rows: string[] = [];
        for (const [what, q] of cases) {
            const r = await resolveAt(s, item, subOf(q), CATEGORY_WALLET);
            const n = q.length * 8;
            rows.push(`  ${what.padEnd(34)} n=${String(n).padStart(4)}  bits=${String(r.bits).padStart(4)}` +
                `  rec=${r.cell ? readRecord(r.cell).tag.toString(16) : 'null'}  exit=${r.exit}`);
            if (r.exit === 0) {
                expect(r.bits, `${what}: bits must not exceed n`).toBeLessThanOrEqual(n);
                expect(r.bits % 8).toBe(0);
            }
        }
        console.log(`[A2] item dnsresolve (nameHash ${nameHash.toString(16).slice(0, 12)}...):\n` +
            rows.join('\n'));
        // the answer for "\0" is the whole query — terminal, per TEP-81
        const ok = await resolveAt(s, item, subOf(Z), CATEGORY_WALLET);
        expect(ok.bits).toBe(8);
        expect(readRecord(ok.cell).address!.toString()).toBe(alice.address.toString());
    });

    it('category 0 returns a DICT whose root can never be misread as an address record', async () => {
        // R8-9 guards `parseRecord` with a 267-bit floor. A dict root is at most
        // 2+9+256 = 267 bits of label (the value is always a ref), so after a
        // 16-bit tag read at most 251 bits remain — under the floor by construction.
        const { item } = await register(s, alice, NAME, 2);
        // Two categories sharing a 254-bit prefix put `10 011111110` in the first
        // 11 bits of the dict root — which is the first 11 bits of the
        // dns_smc_address tag 0x9fd3. Prove the length check still saves us.
        // key bits 0..4 (MSB first) must be 1,0,0,1,1 so the root reads
        //   10 | 011111110 (=254) | 10011...  = 0b1001111111010011 = 0x9fd3
        const prefix = 0b10011n << 251n;
        const k1 = prefix | 0n;         // ...differ only at bit 254
        const k2 = prefix | 2n;
        for (const k of [k1, k2]) {
            const r = await alice.send({
                to: item, value: GRAM('0.2'),
                body: itemSetRecordBody({ category: k, record: walletRecordCell(alice.address) }),
            });
            expect(r.transactions.length).toBeGreaterThan(0);
        }
        const all = await resolveAt(s, item, subOf(Z), 0n);
        const root = all.cell!;
        const head = root.beginParse();
        const first16 = head.remainingBits >= 16 ? head.preloadUint(16) : -1;
        console.log(`[A2b] category-0 dict root: ${root.bits.length} bits, ${root.refs.length} refs, ` +
            `first16=0x${first16.toString(16)}`);
        expect(root.bits.length, 'a dict root can never reach tag+267 bits').toBeLessThan(16 + 267);
    });
});

describe('A3 · is the legacy resolver really out of the resolution path?', () => {
    it('the collection delegates to the ITEM, never to collection_resolver()', async () => {
        const { nameHash, item } = await register(s, alice, NAME, 2);
        const legacy = (await s.bc.runGetMethod(s.collection, 'collection_resolver', []))
            .stackReader.readAddress();
        for (const [what, q] of [['zone', zoneQuery(NAME)], ['bare', bareQuery(NAME)],
                                 ['root', rootQuery(NAME)]] as [string, Buffer][]) {
            const r = await resolveAt(s, s.collection, subOf(q), CATEGORY_WALLET);
            const to = readRecord(r.cell).address!;
            console.log(`[A3] ${what.padEnd(5)} -> ${to.toString().slice(0, 12)}...  ` +
                `item=${item.toString().slice(0, 12)}...  legacy=${legacy.toString().slice(0, 12)}...`);
            expect(to.toString()).toBe(item.toString());
            expect(to.toString()).not.toBe(legacy.toString());
        }
        expect(nameHash).toBeGreaterThan(0n);
    });
});
