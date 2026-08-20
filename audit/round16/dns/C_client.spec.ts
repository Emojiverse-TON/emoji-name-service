// R16/DNS · C — THE CLIENT-FACING WALK, against production bytecode.
//
// Same fixtures tests/MainnetDnsChain.spec.ts uses, but wired the way
// integration/emojiZone.ts says the launch config must be wired: the `.ton`
// parent's dns_next_resolver points at the COLLECTION (the R12 router), not at
// the legacy shared resolver.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell, beginCell } from '@ton/core';
import { SandboxContract, TreasuryContract, createShardAccount, internal } from '@ton/sandbox';
import { createHash } from 'node:crypto';
import { deployStack, GRAM, Stack } from '../../../tests/_fixture';
import { setNftCollectionBody } from '../../../wrappers/EmojiRegistrarV4';
import { itemSetRecordBody , announceMinterBody } from '../../../wrappers/EmojiNft';
import { walletRecordCell, CATEGORY_WALLET } from '../../../wrappers/EmojiResolverV2';
import { resolve, toInternalName, formatTrace } from '../../../wrappers/tonDnsClient';
import {
    MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_TON_COLLECTION,
    MAINNET_FOUNDATION_ITEM, cells,
} from '../../../tests/fixtures/mainnetDns';
import { register, itemState, resolveAt, subOf, readRecord } from './_dnsfix';

const sha256 = (s: string) => BigInt('0x' + createHash('sha256').update(s, 'utf8').digest('hex'));
const CAT_NEXT_RESOLVER = sha256('dns_next_resolver');
const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
const ITEM_OWNER = () => Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9');

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

/** MAX_NAME_BYTES worst case, lifted verbatim from tests/R13BlackhatValue.spec.ts */
// R24-3: MAX_NAME_BYTES 111 -> 110, so the trailing VS-16 that used to take this
// shape to exactly the old cap is gone. 6 * (emoji ZWJ emoji ZWJ emoji) = 108
// bytes / 6 units is the longest this construction reaches under the new ceiling.
function worstCaseCheapName(): string {
    const bases = ['\u{1F680}', '\u{1F311}', '\u{1F419}', '\u{1F30D}', '\u{1F344}', '\u{1F383}'];
    let str = '';
    for (const b of bases) str += b + '‍' + b + '‍' + b;
    return str;
}

async function ask(at: Address, bytes: Buffer, category: bigint) {
    const sub = beginCell().storeBuffer(bytes).endCell();
    const r = await s.bc.runGetMethod(at, 'dnsresolve',
        [{ type: 'slice', cell: sub } as any, { type: 'int', value: category } as any]);
    if (r.exitCode !== 0) throw new Error(`exit_code ${r.exitCode}`);
    const bits = Number((r.stack[0] as any).value);
    const e: any = r.stack[1];
    return { bits, data: (e?.type === 'cell' ? e.cell : null) as Cell | null };
}
const client = async (address: string, _m: string, args: { subdomain: Buffer; category: bigint }) =>
    ask(Address.parse(address), args.subdomain, args.category);

const delegateBody = (to: Address) => beginCell()
    .storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
    .storeUint(CAT_NEXT_RESOLVER, 256)
    .storeRef(beginCell().storeUint(0xba93, 16).storeAddress(to).endCell())
    .endCell();

beforeEach(async () => {
    s = await deployStack({ fund: '150' });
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
    // the LAUNCH wiring: the .ton parent delegates to the collection/router
    await s.bc.sendMessage(internal({
        from: ITEM_OWNER(), to: MAINNET_FOUNDATION_ITEM.address,
        value: GRAM('0.05'), body: delegateBody(s.collection),
    }));
});

describe('C1 · the launch wiring resolves end to end from the mainnet root', () => {
    it('a short name walks root -> .ton coll -> .ton item -> our collection -> our item', async () => {
        const name = '🚀🌙';
        const { item } = await register(s, alice, name, 2);
        await alice.send({
            to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }),
        });
        const res = await resolve(client, MAINNET_ROOT.address.toString(), `${name}.foundation.ton`);
        console.log('[C1]\n' + formatTrace(res));
        expect(res.ok, res.reason).toBe(true);
        expect(res.address!.toString()).toBe(alice.address.toString());
        expect(res.hops.map(h => h.resolver)).toEqual([
            MAINNET_ROOT.address.toString(),
            MAINNET_TON_COLLECTION.address.toString(),
            MAINNET_FOUNDATION_ITEM.address.toString(),
            s.collection.toString(),
            item.toString(),
        ]);
    });

    it('C1b a 108-byte name (MAX_NAME_BYTES = 110 since R24-3) also survives the walk', async () => {
        const name = worstCaseCheapName();
        const bytes = Buffer.byteLength(name, 'utf8');
        expect(bytes).toBe(108);
        const { item, exit } = await register(s, alice, name, 6);
        expect(exit, 'the 108-byte name registers').toBe(0);
        await alice.send({
            to: item, value: GRAM('0.3'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }),
        });

        // R24-3 IS WHAT THIS PARAGRAPH USED TO MEASURE THE ABSENCE OF.
        //
        // It read: "R8-8's guard is `internalName.length < 127`; the internal
        // name of a 111-byte name under a 14-byte parent is EXACTLY 127, so the
        // client sends no self-reference byte at all." That suppression is the
        // bug — real clients test UTF-16 code units, not bytes, so they prepend
        // anyway and throw `BitString overflow` at 128 bytes. With the cap at 110
        // the longest legal internal name is 126 and the self byte ALWAYS fits,
        // so there is no decision left to get wrong. Measured here on the shipped
        // client rather than argued.
        const fqdn = `${name}.foundation.ton`;
        const internal = toInternalName(fqdn);
        const res = await resolve(client, MAINNET_ROOT.address.toString(), fqdn);
        console.log(`[C1b] name ${bytes}B, fqdn ${Buffer.byteLength(fqdn, 'utf8')}B, ` +
            `internal ${internal.length}B, leading byte 0x${internal[0].toString(16)} ` +
            `(prepended \\0? ${Buffer.from(res.hops[0].query, 'hex')[0] === 0})`);
        console.log('[C1b]\n' + formatTrace(res));
        expect(internal.length, 'under the new cap this is comfortably inside 127').toBe(124);
        expect(internal.length + 1, 'and the self byte still fits').toBeLessThanOrEqual(127);
        expect(Buffer.from(res.hops[0].query, 'hex')[0], 'the client DID prepend it').toBe(0);
        expect(res.ok, res.reason).toBe(true);
        expect(res.address!.toString()).toBe(alice.address.toString());
    });

    it('C1c an unregistered name never reaches an initialised item', async () => {
        const res = await resolve(client, MAINNET_ROOT.address.toString(), '🐉🐉.foundation.ton');
        console.log(`[C1c] unregistered -> ok=${res.ok} reason="${res.reason}" hops=${res.hops.length}`);
        expect(res.ok).toBe(false);
        // 5 hops: the walker reaches the DERIVED item address and the get-method
        // throws because nothing is deployed there. R12 calls this "a client gets
        // 'no such contract' rather than a clean (0, null) ... this matches .ton
        // exactly". D1 measures whether that claim is true.
        expect(res.hops.length).toBe(5);
        expect(res.hops[4].resolvedBits).toBe(-1);
        expect(res.reason).toMatch(/threw/);
    });
});

describe('C2 · degenerate client input', () => {
    it('the root query, empty labels and deep names all fail closed', async () => {
        const rows: string[] = [];
        for (const fqdn of ['.', '', 'foundation.ton', '..foundation.ton',
                            'a.b.foundation.ton', '🚀🌙.🚀🌙.foundation.ton']) {
            const res = await resolve(client, MAINNET_ROOT.address.toString(), fqdn);
            rows.push(`  ${JSON.stringify(fqdn).padEnd(28)} ok=${String(res.ok).padEnd(5)} ` +
                `hops=${res.hops.length} reason=${res.reason ?? '-'}`);
            if (res.ok) expect(res.address, `${fqdn}: ok must imply an address`).not.toBeNull();
            for (const h of res.hops) {
                if (h.resolvedBits > 0) expect(h.resolvedBits % 8, `${fqdn}: byte aligned`).toBe(0);
            }
        }
        console.log('[C2]\n' + rows.join('\n'));
    });

    it('C2b a holder cannot plant a delegation record on their own name', async () => {
        const name = '🎨🎭';
        const { item } = await register(s, alice, name, 2);
        const bad = await alice.send({
            to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({
                category: CAT_NEXT_RESOLVER,
                record: beginCell().storeUint(0xba93, 16).storeAddress(alice.address).endCell(),
            }),
        });
        const exit = bad.transactions
            .filter((t: any) => t.inMessage?.info?.dest?.toString() === item.toString())
            .map((t: any) => t.description?.computePhase?.exitCode)[0];
        console.log(`[C2b] SetRecord(dns_next_resolver) -> exit ${exit} (422 = ERR_NEXT_RESOLVER_CAT)`);
        expect(exit).toBe(422);

        // ...and a next_resolver-SHAPED cell filed under `wallet` is a terminal
        // answer, so the walker refuses it rather than hopping.
        await alice.send({
            to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({
                category: CATEGORY_WALLET,
                record: beginCell().storeUint(0xba93, 16).storeAddress(alice.address).endCell(),
            }),
        });
        const res = await resolve(client, MAINNET_ROOT.address.toString(), `${name}.foundation.ton`);
        console.log(`[C2b] wallet record shaped as a delegation -> ok=${res.ok} reason="${res.reason}"`);
        expect(res.ok).toBe(false);
        expect(res.reason).toMatch(/terminal record was dns_next_resolver/);
    });
});
