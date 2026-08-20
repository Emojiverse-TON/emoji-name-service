// Emoji Name Service — resolver v2 ownership-sync tests
// Proves the ENS-plus behavior end-to-end across FOUR contracts:
//   registrar(mock) + collection + item + resolver
// A transferred name NEVER resolves to the previous owner; the new owner
// must set their own record (and the seller's primary name dies via the
// forward-verify round-trip).

import { describe, it, expect, beforeEach } from 'vitest';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, Cell, toNano } from '@ton/core';
import { runTolkCompiler } from '@ton/tolk-js';
import * as fs from 'fs';
import * as path from 'path';
import {
    nameHash, snakeCell, collectionStateInit, collectionAddress, itemAddress,
    transferBody, CollectionConfig,
} from '../wrappers/EmojiNft';
import {
    CATEGORY_WALLET, ResolverErr, walletRecordCell, parseWalletRecord, subdomainCell,
    resolverStateInit, resolverAddress, ResolverConfig,
    mockRegistrarStateInit, mockRegistrarAddress, MockRegistrarConfig,
    syncNameOwnerBody, setRecordBody, registerStubBody, verifyPrimaryName,
} from '../wrappers/EmojiResolverV2';

const ROOT = path.resolve(__dirname, '..');

async function compile(entry: string): Promise<Cell> {
    const result = await runTolkCompiler({
        entrypointFileName: entry,
        fsReadCallback: (p: string) => {
            if (p.includes('tolk-stdlib') || p.startsWith('@stdlib')) {
                return fs.readFileSync(
                    path.join(ROOT, 'node_modules/@ton/tolk-js/dist/tolk-stdlib', path.basename(p)),
                    'utf-8'
                );
            }
            return fs.readFileSync(path.join(ROOT, 'contracts', path.basename(p)), 'utf-8');
        },
    });
    if (result.status === 'error') throw new Error(result.message);
    return Cell.fromBoc(Buffer.from(result.codeBoc64, 'base64'))[0];
}

function exitCodeOfTxTo(res: any, to: Address): number | undefined {
    const txs = res.transactions.filter((t: any) =>
        t.inMessage?.info?.dest instanceof Address && t.inMessage.info.dest.equals(to));
    if (txs.length === 0) return undefined;
    const t = txs[txs.length - 1];
    return t.description?.computePhase?.type === 'vm' ? t.description.computePhase.exitCode : undefined;
}

describe('Resolver v2 — ownership sync + wipe-on-transfer', () => {
    let itemCode: Cell, collCode: Cell, resolverCode: Cell, registrarCode: Cell;
    let blockchain: Blockchain;
    let deployer: SandboxContract<TreasuryContract>;
    let alice: SandboxContract<TreasuryContract>;
    let bob: SandboxContract<TreasuryContract>;
    let collAddr: Address, resolverAddr: Address, registrarAddr: Address;

    const NOW = 1_800_000_000;
    const YEAR = 365 * 24 * 3600;
    const NAME = '🚀🌙';
    const IDX = nameHash(NAME);

    beforeEach(async () => {
        itemCode = itemCode ?? await compile('emoji_nft_item.tolk');
        collCode = collCode ?? await compile('emoji_nft_collection.tolk');
        resolverCode = resolverCode ?? await compile('emoji_resolver_v2.tolk');
        registrarCode = registrarCode ?? await compile('mock_registrar.tolk');

        blockchain = await Blockchain.create();
        blockchain.now = NOW;
        deployer = await blockchain.treasury('deployer');
        alice = await blockchain.treasury('alice');
        bob = await blockchain.treasury('bob');

        // circular refs (registrar needs collection+resolver; collection needs
        // registrar as minter; resolver needs registrar) — resolved by
        // computing all addresses first from init states, .ton-deploy style.
        // Fixed-point: registrar storage references coll+resolver addresses,
        // which reference registrar... so we deploy in dependency order using
        // deterministic address pre-computation:
        //   1. registrar depends on (collection, resolver)
        //   2. collection.minter = registrar, resolver.registrar = registrar
        // Break the cycle: compute registrar address from a config that uses
        // placeholder-free ordering — collection + resolver configs must know
        // the registrar address BEFORE it exists. We instead deploy registrar
        // LAST but compute its address FIRST is impossible (its data embeds
        // the other two). Standard solution: deploy collection + resolver with
        // deployer as temporary authority, then rotate to the registrar via
        // admin ops. That mirrors mainnet ops reality anyway.
        const collCfg: CollectionConfig = {
            admin: deployer.address,
            minter: deployer.address, // temporary; rotated below
            itemCode,
            collectionContent: snakeCell('https://meta.example/collection.json'),
            commonContent: snakeCell('https://meta.example/items/'),
            royalty: { numerator: 5, denominator: 100, destination: deployer.address },
        };
        collAddr = collectionAddress(collCode, collCfg);
        await deployer.send({ to: collAddr, value: toNano('0.5'), init: collectionStateInit(collCode, collCfg), bounce: false });

        const resCfg: ResolverConfig = { admin: deployer.address, registrar: deployer.address };
        resolverAddr = resolverAddress(resolverCode, resCfg);
        await deployer.send({ to: resolverAddr, value: toNano('0.5'), init: resolverStateInit(resolverCode, resCfg), bounce: false });

        const regCfg: MockRegistrarConfig = { admin: deployer.address, collection: collAddr, resolver: resolverAddr };
        registrarAddr = mockRegistrarAddress(registrarCode, regCfg);
        await deployer.send({ to: registrarAddr, value: toNano('1'), init: mockRegistrarStateInit(registrarCode, regCfg), bounce: false });

        // rotate authorities to the registrar
        const { setMinterBody } = await import('../wrappers/EmojiNft');
        await deployer.send({ to: collAddr, value: toNano('0.05'), body: setMinterBody(registrarAddr) });
        const { setResolverRegistrarBody } = await import('../wrappers/EmojiResolverV2');
        await deployer.send({ to: resolverAddr, value: toNano('0.05'), body: setResolverRegistrarBody(registrarAddr) });
    });

    async function register(name: string, owner: Address, expiresAt: number) {
        const idx = nameHash(name);
        const res = await deployer.send({
            to: registrarAddr, value: toNano('0.3'),
            body: registerStubBody({ nameHash: idx, owner, expiresAt, individualContent: snakeCell(name) }),
        });
        return { idx, res, item: itemAddress(itemCode, idx, collAddr) };
    }

    async function dnsresolve(label: string, category: bigint = CATEGORY_WALLET) {
        const r = await blockchain.runGetMethod(resolverAddr, 'dnsresolve', [
            { type: 'slice', cell: subdomainCell(label) },
            { type: 'int', value: category },
        ]);
        const st = r.stackReader;
        return { bits: Number(st.readBigNumber()), value: st.readCellOpt() };
    }

    async function nameOwner(idx: bigint): Promise<Address | null> {
        const r = await blockchain.runGetMethod(resolverAddr, 'name_owner', [{ type: 'int', value: idx }]);
        return r.stackReader.readAddressOpt();
    }

    async function setWallet(from: SandboxContract<TreasuryContract>, idx: bigint, wallet: Address) {
        return from.send({
            to: resolverAddr, value: toNano('0.05'),
            body: setRecordBody({ labelHash: idx, category: CATEGORY_WALLET, record: walletRecordCell(wallet) }),
        });
    }

    it('1. registration binds owner in resolver; name resolves to NOTHING until owner sets a record', async () => {
        const { idx, res, item } = await register(NAME, alice.address, NOW + YEAR);
        expect(exitCodeOfTxTo(res, resolverAddr)).toBe(0);
        expect(exitCodeOfTxTo(res, item)).toBe(0);        // NFT minted in same flow
        expect((await nameOwner(idx))!.equals(alice.address)).toBe(true);
        const r = await dnsresolve(NAME);
        expect(r.bits).toBeGreaterThan(0);                 // name known
        expect(r.value).toBeNull();                        // but no record yet
    });

    it('2. owner sets wallet record -> byte-for-byte TEP-81 resolution', async () => {
        const { idx } = await register(NAME, alice.address, NOW + YEAR);
        const res = await setWallet(alice, idx, alice.address);
        expect(exitCodeOfTxTo(res, resolverAddr)).toBe(0);
        const r = await dnsresolve(NAME);
        // full subdomain consumed: (bytes of 🚀🌙 + terminator) * 8 bits
        expect(r.bits).toBe((Buffer.from(NAME, 'utf-8').length + 1) * 8);
        expect(parseWalletRecord(r.value!).equals(alice.address)).toBe(true);
    });

    it('3. non-owner cannot write records; unknown name cannot be written at all', async () => {
        const { idx } = await register(NAME, alice.address, NOW + YEAR);
        const res = await setWallet(bob, idx, bob.address);
        expect(exitCodeOfTxTo(res, resolverAddr)).toBe(ResolverErr.notNameOwner);
        const res2 = await setWallet(alice, nameHash('🔥🐍'), alice.address);
        expect(exitCodeOfTxTo(res2, resolverAddr)).toBe(ResolverErr.nameUnknown);
    });

    it('4. FULL CHAIN — NFT sale wipes resolution: transfer -> SyncOwner -> OwnerSynced -> SyncNameOwner -> records gone', async () => {
        const { idx, item } = await register(NAME, alice.address, NOW + YEAR);
        await setWallet(alice, idx, alice.address);
        expect(parseWalletRecord((await dnsresolve(NAME)).value!).equals(alice.address)).toBe(true);

        // Getgems-style TEP-62 transfer alice -> bob
        const res = await alice.send({
            to: item, value: toNano('0.5'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address }),
        });
        // every hop of the chain succeeded
        expect(exitCodeOfTxTo(res, item)).toBe(0);
        expect(exitCodeOfTxTo(res, collAddr)).toBe(0);
        expect(exitCodeOfTxTo(res, registrarAddr)).toBe(0);
        expect(exitCodeOfTxTo(res, resolverAddr)).toBe(0);

        // the name NEVER resolves to alice again
        const r = await dnsresolve(NAME);
        expect(r.bits).toBeGreaterThan(0);
        expect(r.value).toBeNull();
        // ownership rebound to bob
        expect((await nameOwner(idx))!.equals(bob.address)).toBe(true);

        // seller can no longer write; buyer registers their address; resolves to buyer
        expect(exitCodeOfTxTo(await setWallet(alice, idx, alice.address), resolverAddr)).toBe(ResolverErr.notNameOwner);
        expect(exitCodeOfTxTo(await setWallet(bob, idx, bob.address), resolverAddr)).toBe(0);
        expect(parseWalletRecord((await dnsresolve(NAME)).value!).equals(bob.address)).toBe(true);
    });

    it('5. primary-name forward-verify: seller\'s reverse claim dies with the wipe, buyer\'s validates after re-registering', async () => {
        const { idx, item } = await register(NAME, alice.address, NOW + YEAR);
        await setWallet(alice, idx, alice.address);
        expect(verifyPrimaryName((await dnsresolve(NAME)).value, alice.address)).toBe(true);

        await alice.send({ to: item, value: toNano('0.5'), body: transferBody({ newOwner: bob.address }) });

        // alice's primary name 🚀🌙 now fails the round-trip with zero reverse-contract changes
        expect(verifyPrimaryName((await dnsresolve(NAME)).value, alice.address)).toBe(false);
        expect(verifyPrimaryName((await dnsresolve(NAME)).value, bob.address)).toBe(false); // bob hasn't set records yet

        await setWallet(bob, idx, bob.address);
        expect(verifyPrimaryName((await dnsresolve(NAME)).value, bob.address)).toBe(true);
        expect(verifyPrimaryName((await dnsresolve(NAME)).value, alice.address)).toBe(false);
    });

    it('6. SyncNameOwner spoof: only the registrar can rebind/wipe', async () => {
        const { idx } = await register(NAME, alice.address, NOW + YEAR);
        await setWallet(alice, idx, alice.address);
        const res = await bob.send({
            to: resolverAddr, value: toNano('0.05'),
            body: syncNameOwnerBody({ labelHash: idx, newOwner: bob.address }),
        });
        expect(exitCodeOfTxTo(res, resolverAddr)).toBe(ResolverErr.notRegistrar);
        // record untouched
        expect(parseWalletRecord((await dnsresolve(NAME)).value!).equals(alice.address)).toBe(true);
    });

    it('7. post-grace re-registration wipes the lapsed owner\'s records too', async () => {
        const expiry = NOW + YEAR;
        const { idx } = await register(NAME, alice.address, expiry);
        await setWallet(alice, idx, alice.address);
        blockchain.now = expiry + 7776000 + 100;   // past grace
        const { res } = await register(NAME, bob.address, blockchain.now + YEAR);
        expect(exitCodeOfTxTo(res, resolverAddr)).toBe(0);
        expect((await dnsresolve(NAME)).value).toBeNull();
        expect((await nameOwner(idx))!.equals(bob.address)).toBe(true);
    });

    it('8. adversarial labels resolve byte-for-byte and key separately (ZWJ / skin-tone / flag)', async () => {
        for (const n of ['👨‍👩‍👧🚀', '👍🏽👍🏽', '🇮🇹🇮🇹']) {
            const { idx } = await register(n, alice.address, NOW + YEAR);
            await setWallet(alice, idx, alice.address);
            const r = await dnsresolve(n);
            expect(r.bits).toBe((Buffer.from(n, 'utf-8').length + 1) * 8);
            expect(parseWalletRecord(r.value!).equals(alice.address)).toBe(true);
        }
        // confusable pair keys separately: 😗 registered, 😙 not found
        const { idx } = await register('😗😗', alice.address, NOW + YEAR);
        await setWallet(alice, idx, alice.address);
        expect((await dnsresolve('😗😗')).value).not.toBeNull();
        expect((await dnsresolve('😙😙')).bits).toBe(0);
    });

    it('9. category 0 returns the whole record dict; unknown category returns null with bits resolved', async () => {
        const { idx } = await register(NAME, alice.address, NOW + YEAR);
        await setWallet(alice, idx, alice.address);
        const all = await dnsresolve(NAME, 0n);
        expect(all.bits).toBeGreaterThan(0);
        expect(all.value).not.toBeNull();       // the dict cell
        const other = await dnsresolve(NAME, 12345n);
        expect(other.bits).toBeGreaterThan(0);
        expect(other.value).toBeNull();
    });

    it('10. leading \\0 self-reference byte tolerated (client-form compatibility)', async () => {
        const { idx } = await register(NAME, alice.address, NOW + YEAR);
        await setWallet(alice, idx, alice.address);
        const { beginCell } = await import('@ton/core');
        const withLeadingZero = beginCell()
            .storeUint(0, 8)
            .storeBuffer(Buffer.from(NAME, 'utf-8'))
            .storeUint(0, 8)
            .endCell();
        const r = await blockchain.runGetMethod(resolverAddr, 'dnsresolve', [
            { type: 'slice', cell: withLeadingZero },
            { type: 'int', value: CATEGORY_WALLET },
        ]);
        const st = r.stackReader;
        expect(Number(st.readBigNumber())).toBeGreaterThan(0);
        expect(parseWalletRecord(st.readCellOpt()!).equals(alice.address)).toBe(true);
    });
});
