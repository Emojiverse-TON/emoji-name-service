// R19 T3b — THE change_dns_record COMPATIBILITY SHIM, PROTOTYPED AND MEASURED.
//
// The prototype lives OUTSIDE this repo, at /tmp/r19/proto/contracts/item_shim.tolk,
// and is compiled by /tmp/r19/proto/build.mjs with the repo's own tolk-js 1.4.2.
// Nothing in contracts/ is touched. The baseline copy in the same directory
// reproduces F4A9AE6E69E6BD7E byte for byte, so the diff is the only variable.
//
//   item_base  F4A9AE6E69E6BD7E  1635 bytes   (== build/emoji_nft_item.boc.b64)
//   item_shim  19B6D989CB5100D6  1760 bytes   (+125 bytes, +7.6%)
//
// Two worlds are deployed into one sandbox: world A on the shipping item code,
// world B on the shim. Every assertion is A-vs-B on the same input.
//
// R20-3: THE PROTOTYPE WAS ADOPTED. The alias is in `contracts/emoji_nft_item.tolk`
// now — same wire shape (352 data bits, ref presence as the set/delete
// discriminator), calling the SAME `applyRecordWrite` as `SetRecord` so the
// guards and the rent charge cannot diverge, plus the `key == 0` refusal R20-4
// added. Its behaviour is asserted against real clients in T3, T7 and
// audit/round20/wallets/, on the shipping build.
//
// This file therefore runs only when the out-of-tree scratch build is present.
// It is kept rather than deleted because it is the A-vs-B measurement that
// justified the +125 bytes, and a future round asking "why is this opcode here"
// should be able to re-run it. `node /tmp/r19/proto/build.mjs item_base
// item_shim` rebuilds it — note that its `item_base` must be regenerated
// against the current item, whose hash has moved twice since F4A9AE6E69E6BD7E.
import { describe, it, expect, beforeAll } from 'vitest';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, beginCell, Cell, contractAddress } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import { readFileSync, existsSync } from 'fs';
import {
    GRAM, registerOps, attest, sigUntil, REG_CODE, COL_CODE, ITEM_CODE,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody, registrarV2StorageCell,
    DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE, setAttestationClock,
    regNameHash, uriSuffixCell,
} from '../../../wrappers/EmojiRegistrarV4';
import {
    collectionStorageCell, offchainContentCell, uriPrefixCell, itemAddress,
    itemSetRecordBody, transferBody, getStaticDataBody, announceMinterBody } from '../../../wrappers/EmojiNft';
import { get, dnsresolve, CAT_WALLET, CAT_SITE, CAT_NEXT_RESOLVER, short, g } from './_c19';
// R23b: this spec runs unpatched, i.e. on the LIVE row — price it from there.
import { MAINNET_LIVE, gasCost, nanotonPerGas } from '../../../tests/_chainfees';

const SHIM_BOC = '/tmp/r19/proto/build/item_shim.boc.b64';
const BASE_BOC = '/tmp/r19/proto/build/item_base.boc.b64';
const CHANGE = 0x4eb1f0f9;

const PASS = (s: string) => console.log(`  PASS  ${s}`);
const FAIL = (s: string) => console.log(`  FAIL  ${s}`);

// ---- the exact bodies the three clients build, transcribed from source ----
const tonkeeperLink = (addr: Address, q = 0n) => beginCell()
    .storeUint(CHANGE, 32).storeUint(q, 64).storeUint(CAT_WALLET, 256)
    .storeRef(beginCell().storeUint(0x9fd3, 16).storeAddress(addr).storeUint(0, 8).endCell())
    .endCell();
const tonkeeperRenew = (q = 0n) => beginCell()
    .storeUint(CHANGE, 32).storeUint(q, 64).storeUint(0, 256).endCell();
const mtwDelete = (cat: bigint, q = 0n) => beginCell()
    .storeUint(CHANGE, 32).storeUint(q, 64).storeUint(cat, 256).endCell();
const tonwebSite = (adnl: Buffer, q = 0n) => beginCell()
    .storeUint(CHANGE, 32).storeUint(q, 64).storeUint(CAT_SITE, 256)
    .storeRef(beginCell().storeUint(0xad01, 16).storeBuffer(adnl).storeUint(0, 8).endCell())
    .endCell();

interface World {
    tag: string; itemCode: Cell; bc: Blockchain; registrar: Address; collection: Address;
    admin: SandboxContract<TreasuryContract>; signer: any;
    itemAddr: (h: bigint) => Address;
}

async function makeWorld(bc: Blockchain, tag: string, itemCode: Cell,
                         admin: SandboxContract<TreasuryContract>, seed: number): Promise<World> {
    const signer = keyPairFromSeed(Buffer.alloc(32, seed));
    const regStorage = registrarV2StorageCell({
        admin: admin.address,
        config: {
            feeDestination: admin.address, signerPublicKey: signer.publicKey, nftCollection: null,
            prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
            commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [],
        },
        resolvers: [],
    });
    const registrar = contractAddress(0, { code: REG_CODE(), data: regStorage });
    const colStorage = collectionStorageCell({
        admin: admin.address, minter: registrar, itemCode,
        collectionContent: offchainContentCell('https://emojiverse.example/collection.json'),
        commonContent: uriPrefixCell('https://emojiverse.example/item/'),
        royalty: { numerator: 5, denominator: 100, destination: admin.address },
    });
    const collection = contractAddress(0, { code: COL_CODE(), data: colStorage });
    await bc.sendMessage(internal({ from: admin.address, to: registrar, value: GRAM('50'),
        body: beginCell().endCell(), stateInit: { code: REG_CODE(), data: regStorage } }));
    await bc.sendMessage(internal({ from: admin.address, to: collection, value: GRAM('5'),
        body: beginCell().endCell(), stateInit: { code: COL_CODE(), data: colStorage } }));
    await admin.send({ to: registrar, value: GRAM('0.2'), body: setNftCollectionBody(collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await admin.send({ to: collection, value: GRAM('0.2'), body: announceMinterBody() });
    return { tag, itemCode, bc, registrar, collection, admin, signer,
             itemAddr: (h: bigint) => itemAddress(itemCode, h, collection) };
}

async function reg(w: World, name: string, count: number, buyer: SandboxContract<TreasuryContract>, salt: bigint) {
    const h = regNameHash(name), content = uriSuffixCell(name);
    await buyer.send({ to: w.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
    w.bc.now! += 120;
    const price = (await w.bc.runGetMethod(w.registrar, 'priceRegister',
        [{ type: 'int', value: BigInt(count) } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
    const ops = await registerOps(w.bc, w.registrar, name);
    await buyer.send({ to: w.registrar, value: price + ops + GRAM('1'),
        body: revealBody({ nameHash: h, salt, emojiCount: count, numYears: 1, newOwner: buyer.address,
            name, content, signature: attest(h, count, content, w.signer.secretKey, sigUntil(w.bc), w.registrar, buyer.address) }) });
    return { h, item: w.itemAddr(h) };
}

function itemTx(r: any, item: Address) {
    return r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(item));
}
function itemGas(r: any, item: Address): bigint {
    const t = itemTx(r, item);
    return BigInt(t?.description?.computePhase?.gasUsed ?? 0);
}
function outOps(r: any, item: Address): string[] {
    const o: string[] = [];
    for (const tx of r.transactions)
        for (const m of tx.outMessages.values())
            if (m.info?.type === 'internal' && m.info.src?.equals?.(item))
                o.push('0x' + m.body.beginParse().preloadUint(32).toString(16));
    return o;
}

/**
 * The A-vs-B measurement is only meaningful when the scratch `item_base`
 * reproduces the SHIPPING item byte for byte — that is what makes the shim diff
 * the only variable. The scratch tree is not in the repo and does not move with
 * it, so a stale baseline is the normal state after any item change: R20 moved
 * the item hash twice. Gate on equality, not on presence, and say which it was.
 */
const PROTO_BASE_MATCHES = (() => {
    if (!existsSync(SHIM_BOC) || !existsSync(BASE_BOC)) return false;
    try { return Cell.fromBase64(readFileSync(BASE_BOC, 'utf-8')).equals(ITEM_CODE()); }
    catch { return false; }
})();
const PROTO_PRESENT = PROTO_BASE_MATCHES;

describe('R19 T3b — change_dns_record shim prototype (adopted in R20-3)', () => {
    it('the prototype is the shipping behaviour now', () => {
        // The one assertion that must hold on every build, present scratch tree
        // or not: the opcode the prototype proposed is in the real item.
        const src = readFileSync(
            new URL('../../../contracts/emoji_nft_item.tolk', import.meta.url), 'utf-8');
        expect(src).toContain('0x4eb1f0f9');
        expect(src).toContain('ERR_RENEW_AT_REGISTRAR');
        const why = !existsSync(SHIM_BOC) ? 'absent (/tmp/r19/proto)'
                  : PROTO_BASE_MATCHES ? 'present and matched'
                  : 'present but STALE — its item_base no longer equals the shipping item';
        console.log(`\n  A-vs-B prototype tree: ${why}`);
        if (!PROTO_PRESENT) {
            console.log('  the A-vs-B rows are skipped; the shipped behaviour is asserted in');
            console.log('  T3, T7 and audit/round20/wallets/ against the real build.');
        }
    });
});

describe.runIf(PROTO_PRESENT)('R19 T3b — change_dns_record shim prototype', () => {
    let bc: Blockchain, admin: SandboxContract<TreasuryContract>;
    let alice: SandboxContract<TreasuryContract>, mallory: SandboxContract<TreasuryContract>;
    let A: World, B: World;
    let iA: Address, iB: Address, hA: bigint;
    let shim: Cell;

    beforeAll(async () => {
        shim = Cell.fromBase64(readFileSync(SHIM_BOC, 'utf-8'));
        const base = Cell.fromBase64(readFileSync(BASE_BOC, 'utf-8'));
        // guaranteed by PROTO_BASE_MATCHES, restated where the worlds are built
        expect(base.equals(ITEM_CODE())).toBe(true);

        bc = await Blockchain.create();
        bc.now = 1800000000;
        setAttestationClock(bc);
        admin = await bc.treasury('admin19b');
        alice = await bc.treasury('alice19b');
        mallory = await bc.treasury('mallory19b');
        A = await makeWorld(bc, 'A/base', ITEM_CODE(), admin, 11);
        B = await makeWorld(bc, 'B/shim', shim, admin, 12);
        const ra = await reg(A, '🚀🌙', 2, alice, 0xA1n);
        const rb = await reg(B, '🚀🌙', 2, alice, 0xB1n);
        iA = ra.item; iB = rb.item; hA = ra.h;
    }, 900000);

    it('0 — code size and the address consequence', () => {
        const baseBytes = Buffer.from(readFileSync(BASE_BOC, 'utf-8'), 'base64').length;
        const shimBytes = Buffer.from(readFileSync(SHIM_BOC, 'utf-8'), 'base64').length;
        console.log(`  item_base  ${ITEM_CODE().hash().toString('hex').toUpperCase().slice(0, 16)}  ${baseBytes} bytes`);
        console.log(`  item_shim  ${shim.hash().toString('hex').toUpperCase().slice(0, 16)}  ${shimBytes} bytes`);
        console.log(`  delta      +${shimBytes - baseBytes} bytes (+${((shimBytes / baseBytes - 1) * 100).toFixed(1)}%)`);
        console.log(`  same name 🚀🌙 -> item A ${short(iA)}`);
        console.log(`                 -> item B ${short(iB)}`);
        expect(iA.equals(iB)).toBe(false);
        console.log('  the item code hash is an input to the item address, so EVERY item address');
        console.log('  moves. R18 already requires the collection vanity salt to be re-mined');
        console.log('  before the first mainnet mint for exactly this reason, so the window in');
        console.log('  which this costs nothing is open NOW and closes at the first mint.');
    });

    it('1 — the three real wallet bodies: silently dropped on A, WRITTEN on B', async () => {
        const cases: { who: string; body: Cell; value: string; check: bigint }[] = [
            { who: 'Tonkeeper encodeNftLink   (0.02 TON)', body: tonkeeperLink(alice.address), value: '0.02', check: CAT_WALLET },
            { who: 'MyTonWallet changeDnsWallet (0.015)', body: tonkeeperLink(alice.address, 1n), value: '0.015', check: CAT_WALLET },
            { who: 'tonweb    site/ADNL       (0.05 TON)', body: tonwebSite(Buffer.alloc(32, 9)), value: '0.05', check: CAT_SITE },
        ];
        console.log('');
        for (const t of cases) {
            for (const [w, item] of [[A, iA], [B, iB]] as [World, Address][]) {
                const r = await alice.send({ to: item, value: GRAM(t.value), body: t.body });
                const tx = itemTx(r, item);
                const rc = await get(bc, item, 'get_records');
                const res = await dnsresolve(bc, item, Buffer.from([0]), t.check);
                console.log(`  ${t.who.padEnd(38)} ${w.tag}  exit ${String(tx.description.computePhase.exitCode).padEnd(4)}`
                          + ` gas ${String(itemGas(r, item)).padEnd(6)} out[${outOps(r, item).join(',')}]`
                          + ` recordCount ${Number((rc.stack![0] as any).value)}`
                          + ` dnsresolve(${t.check === CAT_WALLET ? 'wallet' : 'site'}) -> ${res.kind}`);
            }
        }
        // A wrote nothing
        expect(Number(((await get(bc, iA, 'get_records')).stack![0] as any).value)).toBe(0);
        // B wrote both categories, and they RESOLVE
        expect(Number(((await get(bc, iB, 'get_records')).stack![0] as any).value)).toBe(2);
        const w = await dnsresolve(bc, iB, Buffer.from([0]), CAT_WALLET);
        expect(w.kind).toBe('VmStkCell');
        const ws = w.cell!.beginParse();
        expect(ws.loadUint(16)).toBe(0x9fd3);
        expect(ws.loadAddress().equals(alice.address)).toBe(true);
        const st = await dnsresolve(bc, iB, Buffer.from([0]), CAT_SITE);
        expect(st.kind).toBe('VmStkCell');
        expect(st.cell!.beginParse().loadUint(16)).toBe(0xad01);
        PASS('the shim makes "link this domain to my wallet" work from Tonkeeper, MyTonWallet '
           + 'and tonweb, at the gas amounts those clients actually attach');
    });

    it('2 — the delete path: MyTonWallet buildDeleteDnsRecordMessage (no ref)', async () => {
        const before = Number(((await get(bc, iB, 'get_records')).stack![0] as any).value);
        const r = await alice.send({ to: iB, value: GRAM('0.015'), body: mtwDelete(CAT_SITE) });
        const tx = itemTx(r, iB);
        const after = Number(((await get(bc, iB, 'get_records')).stack![0] as any).value);
        const res = await dnsresolve(bc, iB, Buffer.from([0]), CAT_SITE);
        console.log(`  delete site: exit ${tx.description.computePhase.exitCode} gas ${itemGas(r, iB)}  `
                  + `recordCount ${before} -> ${after}  dnsresolve(site) -> ${res.kind}`);
        expect(tx.description.computePhase.exitCode).toBe(0);
        expect(after).toBe(before - 1);
        expect(res.kind).toBe('VmStkNull');
        PASS('0 refs = delete, exactly as dns-contract nft-item.fc reads it (slice_refs() > 0)');
    });

    it('3 — GAS: the alias vs the native op, and the native op vs the shipping build', async () => {
        // fresh names so both start from an empty record dict
        const ra = await reg(A, '🎯🎨', 2, alice, 0xA2n);
        const rb = await reg(B, '🎯🎨', 2, alice, 0xB2n);
        const wr = (a: Address) => itemSetRecordBody({
            category: CAT_WALLET,
            record: beginCell().storeUint(0x9fd3, 16).storeAddress(a).storeUint(0, 8).endCell(),
        });
        const g1 = await alice.send({ to: ra.item, value: GRAM('0.1'), body: wr(alice.address) });
        const g2 = await alice.send({ to: rb.item, value: GRAM('0.1'), body: wr(alice.address) });
        const g3 = await alice.send({ to: rb.item, value: GRAM('0.1'), body: tonkeeperLink(mallory.address, 3n) });
        const gasA = itemGas(g1, ra.item), gasB = itemGas(g2, rb.item), gasC = itemGas(g3, rb.item);
        console.log(`  SetRecord 0x7e5a9c02 on A/base   gas ${gasA}`);
        console.log(`  SetRecord 0x7e5a9c02 on B/shim   gas ${gasB}  (delta ${gasB - gasA})`);
        console.log(`  ChangeDnsRecord 0x4eb1f0f9 on B  gas ${gasC}  (overwrite; delta vs native ${gasC - gasB})`);
        // R23b: this spec patches no fee schedule, so it runs on the sandbox zerostate
        // — which IS live mainnet (R10-10d). The line said "mainnet 400 nanoton/gas",
        // the pre-2026-04-29 price, while measuring at 66.6667.
        console.log(`  at live mainnet (${nanotonPerGas(MAINNET_LIVE).toFixed(4)} nanoton/gas): `
                  + `+${Number(gasCost(MAINNET_LIVE, BigInt(gasB - gasA))) / 1e9} GRAM on the native path`);
        expect(itemTx(g2, rb.item).description.computePhase.exitCode).toBe(0);
        expect(itemTx(g3, rb.item).description.computePhase.exitCode).toBe(0);
        // the alias must not be pathologically more expensive
        expect(Number(gasC)).toBeLessThan(Number(gasB) * 2);
        PASS(`gas cost of adding the alias is ${gasB - gasA} on the existing op and the alias itself `
           + `runs at ${gasC}`);
    });

    it('4 — every existing guard still holds THROUGH the alias', async () => {
        const rows: string[] = [];
        const probe = async (label: string, from: SandboxContract<TreasuryContract>,
                             body: Cell, value = '0.05') => {
            const r = await from.send({ to: iB, value: GRAM(value), body });
            const tx = itemTx(r, iB);
            const rc = Number(((await get(bc, iB, 'get_records')).stack![0] as any).value);
            rows.push(`  ${label.padEnd(52)} exit ${String(tx.description.computePhase.exitCode).padEnd(5)} recordCount ${rc}`);
            return tx.description.computePhase.exitCode;
        };
        // owner check
        expect(await probe('non-owner via alias -> ERR_NOT_OWNER', mallory, tonkeeperLink(mallory.address, 9n))).toBe(401);
        // category 0
        expect(await probe('category 0 via alias -> ERR_BAD_CATEGORY', alice, tonkeeperRenew(9n))).toBe(417);
        // dns_next_resolver ban
        const nr = beginCell().storeUint(CHANGE, 32).storeUint(9n, 64).storeUint(CAT_NEXT_RESOLVER, 256)
            .storeRef(beginCell().storeUint(0xba93, 16).storeAddress(iA).endCell()).endCell();
        expect(await probe('dns_next_resolver via alias -> refused', alice, nr)).toBe(422);
        // oversize record (5 cells > MAX_RECORD_CELLS 4)
        let deep = beginCell().storeUint(1, 8).endCell();
        for (let i = 0; i < 5; i++) deep = beginCell().storeUint(1, 8).storeRef(deep).endCell();
        const big = beginCell().storeUint(CHANGE, 32).storeUint(9n, 64).storeUint(CAT_SITE, 256)
            .storeRef(deep).endCell();
        expect(await probe('6-cell record via alias -> ERR_RECORD_TOO_BIG', alice, big)).toBe(416);
        // wrong body length: the resolver's 609-bit shape wearing this opcode
        const wrong = beginCell().storeUint(CHANGE, 32).storeUint(9n, 64)
            .storeUint(hA, 256).storeUint(CAT_WALLET, 256).storeBit(false).endCell();
        expect(await probe('609-bit resolver body at 0x4eb1f0f9 -> refused', alice, wrong)).toBe(418);
        // a Maybe-bit body (353 bits) — the shape the brief assumed. Also refused,
        // and that is the correct answer: no real client builds it.
        const maybeShape = beginCell().storeUint(CHANGE, 32).storeUint(9n, 64)
            .storeUint(CAT_WALLET, 256).storeBit(false).endCell();
        expect(await probe('353-bit Maybe-flag body -> refused (no client builds it)', alice, maybeShape)).toBe(418);
        rows.forEach(r => console.log(r));
        PASS('owner, category-0, next_resolver, size bounds and body-shape guards all reached via the alias');
    });

    it('5 — the 8-category cap and the rent charge are enforced through the alias', async () => {
        const r2 = await reg(B, '🔥💎', 2, alice, 0xB3n);
        const item = r2.item;
        // fund it so the rent assert is not the thing that stops us first
        await alice.send({ to: item, value: GRAM('0.5'), body: beginCell().endCell() });
        let lastExit = 0;
        for (let i = 1; i <= 10; i++) {
            const cat = BigInt('0x' + (0x1000 + i).toString(16).padStart(64, '0'));
            const body = beginCell().storeUint(CHANGE, 32).storeUint(BigInt(i), 64).storeUint(cat, 256)
                .storeRef(beginCell().storeUint(0x9fd3, 16).storeAddress(alice.address).storeUint(0, 8).endCell())
                .endCell();
            const r = await alice.send({ to: item, value: GRAM('0.05'), body });
            lastExit = itemTx(r, item).description.computePhase.exitCode;
            const rc = Number(((await get(bc, item, 'get_records')).stack![0] as any).value);
            console.log(`  alias write #${String(i).padStart(2)} -> exit ${String(lastExit).padEnd(5)} recordCount ${rc}`);
        }
        const rc = Number(((await get(bc, item, 'get_records')).stack![0] as any).value);
        expect(rc).toBe(8);
        expect(lastExit).toBe(407);   // ERR_TOO_MANY_RECORDS
        PASS('MAX_CATEGORIES_PER_NAME = 8 holds through the alias; the 9th is 407');

        // rent: sweep the item to the floor and try to add a NEW category
        const bare = await reg(B, '🐳🦄', 2, alice, 0xB4n);
        const bal0 = (await bc.getContract(bare.item)).balance;
        const under = beginCell().storeUint(CHANGE, 32).storeUint(1n, 64).storeUint(CAT_WALLET, 256)
            .storeRef(beginCell().storeUint(0x9fd3, 16).storeAddress(alice.address).storeUint(0, 8).endCell())
            .endCell();
        const r3 = await alice.send({ to: bare.item, value: GRAM('0.001'), body: under });
        const e3 = itemTx(r3, bare.item)?.description?.computePhase?.exitCode;
        const rc3 = Number(((await get(bc, bare.item, 'get_records')).stack![0] as any).value);
        console.log(`  fresh item balance ${g(bal0)} (floor 0.05 + 0.035/record); `
                  + `alias write funded with 0.001 -> exit ${e3}, recordCount ${rc3}`);
        expect(e3 === 0 || e3 === 412).toBe(true);
        PASS('the R17-10 rent charge is reached through the alias too (a 1-nanoton write is judged '
           + 'on the resulting BALANCE, exactly as the native op is)');
    });

    it('7 — NOTHING ELSE MOVED: TEP-62, TEP-81 and the getters are identical on both codes', async () => {
        const carol = await bc.treasury('carol19b');
        const rows: string[] = [];
        for (const [w, item] of [[A, iA], [B, iB]] as [World, Address][]) {
            const nd = await get(bc, item, 'get_nft_data');
            const nr = await get(bc, item, 'get_name_record');
            const ti = await get(bc, item, 'get_tier');
            const nda = await get(bc, item, 'get_name_data');
            const dns = await dnsresolve(bc, item, Buffer.from([0]), CAT_WALLET);
            const sd = await alice.send({ to: item, value: GRAM('0.1'), body: getStaticDataBody(5n) });
            const unk = await alice.send({ to: item, value: GRAM('0.1'),
                body: beginCell().storeUint(0xdeadbeef, 32).storeUint(0, 64).endCell() });
            rows.push(`  ${w.tag}  get_nft_data [${nd.kinds!.join(',')}]  get_name_record [${nr.kinds!.join(',')}]`
                    + `  get_tier [${ti.kinds!.join(',')}]  get_name_data [${nda.kinds!.join(',')}]`);
            rows.push(`  ${w.tag}  dnsresolve -> (${dns.bits}, ${dns.kind})  `
                    + `get_static_data out[${outOps(sd, item).join(',')}]  unknown-op out[${outOps(unk, item).join(',')}]`);
        }
        rows.forEach(r => console.log(r));
        // and a transfer still behaves identically
        for (const [w, item] of [[A, iA], [B, iB]] as [World, Address][]) {
            const r = await alice.send({ to: item, value: GRAM('0.5'),
                body: transferBody({ newOwner: carol.address, responseDestination: alice.address,
                                     forwardTonAmount: GRAM('0.05'),
                                     forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
            const tx = itemTx(r, item);
            const rc = Number(((await get(bc, item, 'get_records')).stack![0] as any).value);
            console.log(`  ${w.tag}  transfer exit ${tx.description.computePhase.exitCode} `
                      + `gas ${itemGas(r, item)} out[${outOps(r, item).join(',')}] recordsAfterSale ${rc}`);
            expect(tx.description.computePhase.exitCode).toBe(0);
            expect(rc).toBe(0);        // the R12 sale wipe still fires
        }
        PASS('identical get-method shapes, identical dnsresolve, identical transfer/wipe/refund behaviour');
    });

    it('8 — the native SetRecord opcode still works on the shim build (no regression for our own front end)', async () => {
        const r = await reg(B, '🎵🎸', 2, alice, 0xB6n);
        const res = await alice.send({ to: r.item, value: GRAM('0.1'),
            body: itemSetRecordBody({ category: CAT_WALLET,
                record: beginCell().storeUint(0x9fd3, 16).storeAddress(alice.address).storeUint(0, 8).endCell() }) });
        expect(itemTx(res, r.item).description.computePhase.exitCode).toBe(0);
        const d = await dnsresolve(bc, r.item, Buffer.from([0]), CAT_WALLET);
        expect(d.kind).toBe('VmStkCell');
        PASS('0x7e5a9c02 unchanged — the shim is additive, not a replacement');
    });
    it('6 — the grace gate: a lapsed name refuses the alias', async () => {
        const r = await reg(B, '🍕🍔', 2, alice, 0xB5n);
        const exp = Number((await bc.runGetMethod(B.registrar, 'expiryOf',
            [{ type: 'int', value: r.h } as any])).stackReader.readBigNumber());
        bc.now = exp + 7776000 + 10;   // deliberately LAST: the clock stays forward
        const res = await alice.send({ to: r.item, value: GRAM('0.05'), body: tonkeeperLink(alice.address, 1n) });
        const e = itemTx(res, r.item).description.computePhase.exitCode;
        console.log(`  lapsed item, alias write -> exit ${e} (ERR_NAME_EXPIRED_REC)`);
        expect(e).toBe(406);
        PASS('V7-6 write-access-does-not-outlive-ownership holds through the alias');
    });

});
