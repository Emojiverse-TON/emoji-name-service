// R30-reread P6. THE LOAD-ORDER QUESTION, MEASURED ON EVERY GATED ARM.
//
// This codebase has had five exit-9-before-the-guard defects, and the answer in
// every case was "put a bit-count guard first". The arms WITHOUT such a guard are
// justified on the claim that the SENDER CHECK runs first, so only a trusted
// principal can reach the truncated load. R17-7's own note says Tolk "emits ONE
// EAGER, CONTIGUOUS LOAD BLOCK at the point of the first field access" — if the
// compiler ever hoisted that block above the `assert`, every one of these arms
// would be an uncatalogued exit 9 reachable by anyone, with the value absorbed
// from a bounce-stripping wallet.
//
// Measure it rather than assume it. A stranger sends a 32-bit body at every arm
// whose only protection is its sender check.
import { describe, it, beforeAll, expect } from 'vitest';
import { beginCell, toNano, Address } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, Stack, wireCollection, exitOf } from '../../../tests/_fixture';

const op = (n: number) => beginCell().storeUint(n, 32).endCell();

describe('R30 P6 — gated arms: does the sender check beat the eager load?', () => {
    let s: Stack;
    let stranger: SandboxContract<TreasuryContract>;
    const seen: Record<string, number | undefined> = {};

    beforeAll(async () => {
        s = await deployStack({});
        await wireCollection(s as any);
        stranger = await s.bc.treasury('p6stranger');
    });

    async function probe(label: string, to: Address, code: number, expectExit: number) {
        const r = await stranger.send({ to, value: toNano('0.2'), body: op(code), sendMode: 1, bounce: false } as any);
        const e = exitOf(r, to);
        seen[label] = e;
        console.log(`${label.padEnd(38)} 32-bit body -> exit ${e}` + (e === 9 ? '   <<< EXIT 9, UNGUARDED' : ''));
        expect(e, `${label} must not be a bare cell-underflow`).not.toBe(9);
        if (expectExit >= 0) expect(e, label).toBe(expectExit);
    }

    it('registrar arms gated only by a sender check', async () => {
        // admin-gated (401), collection-gated (411)
        await probe('registrar WithdrawFees',        s.registrar, 0x00000004, 401);
        await probe('registrar UpdateSigner',        s.registrar, 0x00000005, 401);
        await probe('registrar SetNftCollection',    s.registrar, 0x0000000a, 401);
        await probe('registrar AddResolver',         s.registrar, 0x0000000b, 401);
        await probe('registrar RemoveResolver',      s.registrar, 0x0000000c, 401);
        await probe('registrar SetFirstYearPrice',   s.registrar, 0x0000000d, 401);
        await probe('registrar SetFeeDestination',   s.registrar, 0x0000000e, 401);
        await probe('registrar SetCommitTiming',     s.registrar, 0x0000000f, 401);
        await probe('registrar InitiateAdminTransfer', s.registrar, 0x00000020, 401);
        await probe('registrar SetAdminTimelock',    s.registrar, 0x00000023, 401);
        await probe('registrar SetReferralBps',      s.registrar, 0x00000024, 401);
        await probe('registrar SetReferrerRate',     s.registrar, 0x00000025, 401);
        await probe('registrar RemoveReferrerRate',  s.registrar, 0x00000026, 401);
        await probe('registrar SetPartner',          s.registrar, 0x0000004a, 401);
        await probe('registrar RemovePartner',       s.registrar, 0x0000004d, 401);
        await probe('registrar SetPermanentPrice',   s.registrar, 0x0000004c, 401);
        await probe('registrar SetNormalizationPolicy', s.registrar, 0x00000048, 401);
        await probe('registrar StartAuction',        s.registrar, 0x00000040, 401);
        await probe('registrar AdminMint',           s.registrar, 0x00000044, 401);
        await probe('registrar AdminImport',         s.registrar, 0x00000045, 401);
        await probe('registrar OwnerSynced',         s.registrar, 0x5ea3cc24, 411);
    });

    it('collection arms gated only by a sender check', async () => {
        await probe('collection Mint',             s.collection, 0x1f04537a, 402);
        await probe('collection UpdateExpiryReq',  s.collection, 0x3c81aa02, 402);
        await probe('collection ChangeAdmin',      s.collection, 0x94e81068, 401);
        await probe('collection SetMinter',        s.collection, 0x61b4dd35, 401);
        await probe('collection SetResolver',      s.collection, 0x61b4dd3a, 401);
        await probe('collection SetContent',       s.collection, 0x72c5ee46, 401);
        await probe('collection SetRoyalty',       s.collection, 0x83d6ff57, 401);
        await probe('collection AnnounceMinter',   s.collection, 0x61b4dd3d, 401);
    });

    it('resolver arms gated only by a sender check', async () => {
        await probe('resolver SyncNameOwner',    s.resolver, 0xb2033a58, 402);
        await probe('resolver UpdateNameExpiry', s.resolver, 0x9f81b3d2, 402);
        await probe('resolver DeleteName',       s.resolver, 0xc3144b69, 402);
        await probe('resolver ChangeAdmin',      s.resolver, 0x94e81068, 401);
        await probe('resolver SetRegistrar',     s.resolver, 0xe5366d8b, 401);
    });

    it('item arms gated only by a sender check (probe a DEPLOYED item)', async () => {
        // deploy an item by minting through the collection admin door
        const { mintBody } = await import('../../../wrappers/EmojiNft');
        const idx = 0xabcdefn;
        await s.admin.send({ to: s.collection, value: toNano('1'), body: mintBody({
            nameHash: idx, owner: s.admin.address, expiresAt: 0, isReserved: false,
            emojiCount: 1, syncNonce: 0, individualContent: (await import('../../../wrappers/EmojiNft')).snakeCell('x'),
        }) as any });
        const item = s.itemAddr(idx);
        const acct = await s.bc.getContract(item);
        console.log('item state:', acct.accountState?.type, 'balance', acct.balance);
        await probe('item InitOrReassign', item, 0x2b71c34f, 402);
        await probe('item UpdateExpiry',   item, 0x3c81aa02, 402);
    });

    it('summary', () => {
        const nines = Object.entries(seen).filter(([, v]) => v === 9);
        console.log('arms reaching a bare exit 9 from a stranger:', nines.length, nines);
        expect(nines.length).toBe(0);
    });
});
