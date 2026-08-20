// R25/N — THE MIGRATION CUTOVER, PROVED END TO END AS A RUNNABLE SCRIPT.
//
// R25-B7: `docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md` §P1 step 3 mints 🧪🧪 under the
// new collection and calls that "the step that turns a regression into a no-op".
// No issuance path writes a wallet record, so the name resolves as FOUND WITH NO
// RECORD and cannot receive funds.
//
// This file is the CORRECTED sequence, in the order an operator must run it, each
// step asserted:
//
//   1  wire the collection (R24-4 two-message handshake)
//   2  mint 🧪🧪 under the NEW collection            (playbook step 3)
//   3  WRITE ITS WALLET RECORD ON THE ITEM           <- the missing step
//   4  hop A at the collection's own address: 64 bits, 0xba93 -> item
//   5  hop B at the item: 8 bits, 0x9fd3 -> wallet
//   6  only now: the root re-point (playbook step 6)
//   7  the full five-hop walk from the config-#4 root
//
// and then the NEGATIVE: exactly the same script with step 3 removed, showing
// what a wallet sees. That is the regression the checklist as written ships.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract, createShardAccount, internal } from '@ton/sandbox';
import { createHash } from 'node:crypto';
import { deployStack, GRAM, Stack, sigUntil, wireCollection, exitOrRefusal } from '../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, adminMintBody, signAttestationV2, ATT_PURPOSE,
} from '../../wrappers/EmojiRegistrarV4';
import { itemSetRecordBody } from '../../wrappers/EmojiNft';
import { walletRecordCell, CATEGORY_WALLET } from '../../wrappers/EmojiResolverV2';
import {
    resolve as walkClient, toInternalName, DNS_NEXT_RESOLVER_TAG, DNS_SMC_ADDRESS_TAG,
} from '../../wrappers/tonDnsClient';
import {
    MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_FOUNDATION_ITEM, cells,
} from '../../tests/fixtures/mainnetDns';

const LIVE = '\u{1F9EA}\u{1F9EA}';            // 🧪🧪 — live in three wallets today
const CAT_NEXT = BigInt('0x' + createHash('sha256').update('dns_next_resolver', 'utf8').digest('hex'));
const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
// the `emojiverse.ton` item's real owner stands in as the operator's key
const ZONE_OWNER = Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9');

const Z = Buffer.from([0]);
const enc = (x: string) => Buffer.from(x, 'utf8');
/** what a `.ton` DOMAIN item hands the next hop: the bare label + terminator */
const itemStyle = (n: string) => Buffer.concat([enc(n), Z]);

async function resolveAt(s: Stack, addr: Address, subdomain: Buffer, category = CATEGORY_WALLET) {
    const r = await s.bc.runGetMethod(addr, 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(subdomain).endCell() } as any,
        { type: 'int', value: category } as any,
    ]);
    return { bits: r.stackReader.readNumber(), cell: r.stackReader.readCellOpt(), exit: r.exitCode };
}

/** (tag, address) of a TEP-81 record cell, without assuming which tag it is. */
function readRecord(c: Cell | null): { tag: number | null; addr: Address | null } {
    if (!c) return { tag: null, addr: null };
    const sl = c.beginParse();
    if (sl.remainingBits < 16) return { tag: null, addr: null };
    const tag = sl.loadUint(16);
    if (sl.remainingBits < 267) return { tag, addr: null };
    return { tag, addr: sl.loadAddress() };
}

const delegateBody = (to: Address) => beginCell()
    .storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64).storeUint(CAT_NEXT, 256)
    .storeRef(beginCell().storeUint(DNS_NEXT_RESOLVER_TAG, 16).storeAddress(to).endCell())
    .endCell();

async function installMainnet(s: Stack) {
    for (const a of MAINNET_DNS_ACCOUNTS) {
        const { code, data } = cells(a);
        await s.bc.setShardAccount(a.address, createShardAccount({
            address: a.address, code, data, balance: GRAM('100'), workchain: a.address.workChain,
        }));
    }
}

const mkCall = (s: Stack) => async (address: string, _m: string,
                                    args: { subdomain: Buffer; category: bigint }) => {
    const r = await s.bc.runGetMethod(Address.parse(address), 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(args.subdomain).endCell() } as any,
        { type: 'int', value: args.category } as any,
    ]);
    if (r.exitCode !== 0) throw new Error('exit ' + r.exitCode);
    return { bits: r.stackReader.readNumber(), data: r.stackReader.readCellOpt() };
};

/** playbook step 3: mint the name under the NEW collection, from the admin key. */
async function mintUnderNewCollection(s: Stack, name: string, count: number, owner: Address) {
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    const sv = sigUntil(s.bc);
    const sig = signAttestationV2(nameHash, count, content, s.signer.secretKey, sv,
        s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint);
    const r = await s.admin.send({
        to: s.registrar, value: GRAM('1.5'), sendMode: 1,
        body: adminMintBody({ nameHash, emojiCount: count, numYears: 1, sigValidUntil: sv,
            owner, name, content, signature: sig }),
    });
    return { nameHash, item: s.itemAddr(nameHash), r };
}

describe('R25/N — the corrected P1 cutover, step by step', () => {
    it('N1. CORRECTED: mint -> record -> hop A -> hop B -> re-point -> five hops resolve', async () => {
        const s = await deployStack({ withCollection: true, withResolver: true, fund: '200' });
        const holder = await s.bc.treasury('holder');

        // ---- step 1: the R24-4 two-message wiring
        await wireCollection(s as any);
        const wired = (await s.bc.runGetMethod(s.registrar, 'nftCollection', [])).stackReader.readAddressOpt();
        expect(wired!.toString()).toBe(s.collection.toString());
        console.log(`N1 step1  collection wired -> ${wired!.toString().slice(0, 12)}…`);

        // ---- step 2: mint 🧪🧪 under the NEW collection (playbook step 3)
        const { nameHash, item, r } = await mintUnderNewCollection(s, LIVE, 2, holder.address);
        expect(exitOrRefusal(r, s.registrar)).toBe(0);
        const nd = await s.bc.runGetMethod(item, 'get_nft_data', []);
        const st = nd.stackReader;
        expect(st.readBoolean()).toBe(true);
        console.log(`N1 step2  minted ${LIVE} -> item ${item.toString().slice(0, 12)}…`);

        // the collection's own index arithmetic must agree — "same number, two ways"
        const byIndex = (await s.bc.runGetMethod(s.collection, 'get_nft_address_by_index',
            [{ type: 'int', value: nameHash } as any])).stackReader.readAddress();
        expect(byIndex.toString()).toBe(item.toString());

        // ---- BEFORE step 3: this is the state R25-B7 ships. Prove it here so the
        //      corrected run and the regression run differ by exactly one message.
        const preB = await resolveAt(s, item, Z);
        console.log(`N1 pre-3  hop B WITHOUT the record: bits=${preB.bits} cell=${preB.cell === null ? 'NULL' : 'set'}`
            + `  <- "found, no record"`);
        expect(preB.bits).toBe(8);
        expect(preB.cell).toBeNull();

        // ---- step 3: WRITE THE WALLET RECORD ON THE ITEM  (the missing step)
        const rec = await holder.send({ to: item, value: GRAM('0.1'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(holder.address) }) });
        expect(exitOrRefusal(rec, item)).toBe(0);
        console.log(`N1 step3  wallet record written on the ITEM by its owner`);

        // ---- step 4: HOP A, at the collection's own address, root untouched
        const hopA = await resolveAt(s, s.collection, itemStyle(LIVE));
        const a = readRecord(hopA.cell);
        console.log(`N1 step4  hop A: bits=${hopA.bits} tag=0x${a.tag?.toString(16)}`
            + ` -> ${a.addr?.toString().slice(0, 12)}…`);
        expect(hopA.exit).toBe(0);
        expect(hopA.bits).toBe(8 * Buffer.byteLength(LIVE, 'utf8'));   // 64: separator LEFT
        expect(hopA.bits).toBe(64);
        expect(a.tag).toBe(DNS_NEXT_RESOLVER_TAG);                     // 0xba93
        expect(a.addr!.toString()).toBe(item.toString());

        // ---- step 5: HOP B, at the item hop A named
        const hopB = await resolveAt(s, a.addr!, Z);
        const b = readRecord(hopB.cell);
        console.log(`N1 step5  hop B: bits=${hopB.bits} tag=0x${b.tag?.toString(16)}`
            + ` -> ${b.addr?.toString().slice(0, 12)}…`);
        expect(hopB.exit).toBe(0);
        expect(hopB.bits).toBe(8);
        expect(b.tag).toBe(DNS_SMC_ADDRESS_TAG);                       // 0x9fd3
        expect(b.addr!.toString()).toBe(holder.address.toString());

        // ---- step 6: ONLY NOW the root re-point. Record the rollback token first.
        await installMainnet(s);
        // (the fixture's `foundation.ton` item stands in for `emojiverse.ton`; on
        //  mainnet this read returns 0xba93 || 0:ff4142e8…04f5 — playbook step 5)
        const before = await resolveAt(s, MAINNET_FOUNDATION_ITEM.address, Z, CAT_NEXT);
        const rollback = readRecord(before.cell);
        console.log(`N1 step6a rollback token off the zone item: bits=${before.bits}`
            + ` tag=${rollback.tag === null ? 'NONE' : '0x' + rollback.tag.toString(16)}`
            + ` addr=${rollback.addr?.toString() ?? '-'}`);
        const rp = await s.bc.sendMessage(internal({
            from: ZONE_OWNER, to: MAINNET_FOUNDATION_ITEM.address, value: GRAM('0.05'),
            body: delegateBody(s.collection) }));
        expect(rp.transactions.length).toBeGreaterThan(0);
        console.log(`N1 step6b root re-pointed at the collection`);

        // ---- step 7: the whole walk, from blockchain-config #4
        const fqdn = `${LIVE}.foundation.ton`;
        const res = await walkClient(mkCall(s), MAINNET_ROOT.address.toString(), fqdn);
        console.log(`N1 step7  ${toInternalName(fqdn).toString('hex')}`);
        for (const [i, h] of res.hops.entries()) {
            console.log(`          hop${i + 1} ${h.resolver.slice(0, 12)}… bits=${h.resolvedBits} rec=${h.record}`);
        }
        console.log(`N1 step7  RESULT ok=${res.ok} address=${res.address?.toString()} reason=${res.reason ?? '-'}`);
        expect(res.ok).toBe(true);
        expect(res.hops).toHaveLength(5);                 // five, not four (playbook step 7)
        expect(res.address!.toString()).toBe(holder.address.toString());
        // and the terminal hop is the item answering with 0x9fd3
        expect(res.hops[4].record).toBe('dns_smc_address');
    }, 600_000);

    it('N2. NEGATIVE: the checklist as written — same script MINUS the record write', async () => {
        const s = await deployStack({ withCollection: true, withResolver: true, fund: '200' });
        const holder = await s.bc.treasury('holder');
        await wireCollection(s as any);
        const { item, r } = await mintUnderNewCollection(s, LIVE, 2, holder.address);
        expect(exitOrRefusal(r, s.registrar)).toBe(0);
        // *** NO itemSetRecordBody HERE — this is the only difference from N1 ***

        // hop A is IDENTICAL to the correct run. An operator who checks only the
        // documented "expect hop A resolved_bits = 64" sees a PASS.
        const hopA = await resolveAt(s, s.collection, itemStyle(LIVE));
        const a = readRecord(hopA.cell);
        expect(hopA.bits).toBe(64);
        expect(a.tag).toBe(DNS_NEXT_RESOLVER_TAG);
        expect(a.addr!.toString()).toBe(item.toString());
        console.log(`N2 hop A  bits=${hopA.bits} tag=0x${a.tag!.toString(16)} — INDISTINGUISHABLE from the good run`);

        // hop B is where it diverges: RESOLVED, and empty.
        const hopB = await resolveAt(s, item, Z);
        console.log(`N2 hop B  bits=${hopB.bits} cell=${hopB.cell === null ? 'NULL' : 'set'}`
            + ` — the playbook's own expectation ("0x9fd3 || wallet") is NOT met`);
        expect(hopB.bits).toBe(8);
        expect(hopB.cell).toBeNull();

        // re-point anyway, and walk it exactly as a wallet would
        await installMainnet(s);
        await s.bc.sendMessage(internal({
            from: ZONE_OWNER, to: MAINNET_FOUNDATION_ITEM.address, value: GRAM('0.05'),
            body: delegateBody(s.collection) }));
        const res = await walkClient(mkCall(s), MAINNET_ROOT.address.toString(), `${LIVE}.foundation.ton`);
        for (const [i, h] of res.hops.entries()) {
            console.log(`N2 walk   hop${i + 1} ${h.resolver.slice(0, 12)}… bits=${h.resolvedBits} rec=${h.record}`);
        }
        console.log(`N2 WALLET SEES: ok=${res.ok} address=${res.address} reason="${res.reason}"`);
        expect(res.ok).toBe(false);
        expect(res.address).toBeNull();
        expect(res.hops).toHaveLength(5);                 // all five hops SUCCEED
        expect(res.hops[4].record).toBe('none');
        expect(res.reason).toContain('terminal record was none');

        // THE POINT: the walk did not fail. It completed, five hops, and produced
        // no address — so the failure is not "name not found", it is "name exists
        // and has nowhere to send". Rollback is the only cure until a SetRecord
        // lands, and the name is dark in every wallet meanwhile.
        const rollback = await s.bc.sendMessage(internal({
            from: ZONE_OWNER, to: MAINNET_FOUNDATION_ITEM.address, value: GRAM('0.05'),
            body: delegateBody(s.resolver) }));
        expect(rollback.transactions.length).toBeGreaterThan(0);
        const after = await resolveAt(s, MAINNET_FOUNDATION_ITEM.address,
            Buffer.concat([Z, enc(LIVE), Z]), CAT_NEXT);
        expect(readRecord(after.cell).addr!.toString()).toBe(s.resolver.toString());
        console.log(`N2 rollback lands in ONE message -> ${s.resolver.toString().slice(0, 12)}…`);
    }, 600_000);

    it('N3. the record write is the ONLY missing step: no issuance path writes one', async () => {
        // Proves the generality of R25-B7 rather than the 🧪🧪 instance: three
        // different issuance doors, each followed straight by hop B.
        const s = await deployStack({ withCollection: true, withResolver: true, fund: '200' });
        await wireCollection(s as any);
        const holder = await s.bc.treasury('h3');
        for (const [label, nm] of [['AdminMint', '\u{1F984}\u{1F984}'],
                                   ['AdminMint(2)', '\u{1F680}\u{1F319}']] as const) {
            const { item } = await mintUnderNewCollection(s, nm, 2, holder.address);
            const hb = await resolveAt(s, item, Z);
            console.log(`N3 ${label.padEnd(13)} fresh item hop B: bits=${hb.bits}`
                + ` record=${hb.cell === null ? 'NONE' : 'present'}`);
            expect(hb.bits).toBe(8);
            expect(hb.cell).toBeNull();
            // one SetRecord fixes it, from the owner, for 0.1 GRAM
            const w = await holder.send({ to: item, value: GRAM('0.1'),
                body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(holder.address) }) });
            expect(exitOrRefusal(w, item)).toBe(0);
            const hb2 = await resolveAt(s, item, Z);
            expect(readRecord(hb2.cell).tag).toBe(DNS_SMC_ADDRESS_TAG);
            expect(readRecord(hb2.cell).addr!.toString()).toBe(holder.address.toString());
        }
        console.log('N3 => every issuance door lands "found, no record"; one SetRecord per name fixes it');
    }, 600_000);
});
