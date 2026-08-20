// R16 / off-chain trust surface — WRAPPER BODY vs CONTRACT STRUCT.
//
// Every body builder in wrappers/ is decoded against the struct layout lifted
// straight out of the .tolk source, with randomised field values, and the parse
// must consume the body EXACTLY (no leftover bits, no leftover refs) and return
// the values that went in.
import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { Address, beginCell, Cell } from '@ton/core';
import { loadStructs, roundTrip } from './_tolkStructs';
import * as R from '../../../wrappers/EmojiRegistrarV4';
import * as N from '../../../wrappers/EmojiNft';
import * as V from '../../../wrappers/EmojiResolverV2';

// R21-I3 (regression-integrity meta-audit): this was hardcoded to
// '/home/claude/audit/emoji-ns-backend' — a path that does not exist on this or
// any fresh checkout. loadStructs() therefore threw ENOENT at MODULE SCOPE and
// the whole file failed to COLLECT. Because nothing in CI ever ran audit/**,
// that has been invisible. Derive the repo root from this file's own location so
// the file is portable.
const ROOT = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '');
const { tagged, plain } = loadStructs(ROOT);

const REG = 'contracts/emoji_registrar_v4.tolk';
const COL = 'contracts/emoji_nft_collection.tolk';
const ITEM = 'contracts/emoji_nft_item.tolk';
const RES = 'contracts/emoji_resolver_v2.tolk';
const MOCK = 'contracts/mock_registrar.tolk';      // R21-I7: test-only, but the wrapper exports a builder for it

const addr = (n: number) => new Address(0, Buffer.alloc(32, n));
const cellOf = (s: string) => beginCell().storeBuffer(Buffer.from(s, 'utf8')).endCell();
const sig = Buffer.alloc(64, 9);

function rt(name: string, file: string, body: Cell) {
    const def = tagged.get(`${file}:${name}`);
    expect(def, `struct ${name} not found in ${file}`).toBeTruthy();
    return roundTrip(body, def!, plain);
}

describe('R16-W  wrapper bodies decode exactly against the contract structs', () => {
    it('the struct extractor actually found the message set', () => {
        const names = [...tagged.keys()];
        expect(names.length).toBeGreaterThan(50);
        expect(tagged.get(`${REG}:Reveal`)!.fields.length).toBe(10);
        expect(tagged.get(`${ITEM}:AskTransfer`)!.fields.length).toBe(6);
    });

    // -----------------------------------------------------------------------
    // R21-I7 · THE "ALL 71 BODY BUILDERS" CLAIM, MADE RUNNABLE.
    //
    // AUDIT_R16_BROAD_SUITE.md says the wrapper bodies were "round-tripped
    // against all 71 body builders". Two problems with that sentence as it stood:
    //
    //   1. this file has never executed — it read its repo root from a hardcoded
    //      '/home/claude/audit/emoji-ns-backend' and died at collection (R21-I3);
    //   2. the only exhaustiveness assertion in it was `names.length > 50`, which
    //      is a claim about the STRUCT EXTRACTOR, not about builder coverage, and
    //      would pass with 51 of 71 builders untested.
    //
    // So the coverage set is now DERIVED from the wrapper modules' own exports and
    // compared against the builders the two round-trip tests below actually drive.
    // A new `*Body` export that nobody round-trips fails here by name.
    // -----------------------------------------------------------------------
    it('every exported *Body builder in the wrappers is round-tripped by this file', () => {
        const exported: string[] = [];
        for (const [mod, tag] of [[R, 'EmojiRegistrarV4'], [N, 'EmojiNft'], [V, 'EmojiResolverV2']] as const)
            for (const k of Object.keys(mod))
                if (/Body$/.test(k) && typeof (mod as any)[k] === 'function') exported.push(`${tag}.${k}`);

        const src = readFileSync(fileURLToPath(import.meta.url), 'utf8');
        // every `R.xBody(` / `N.xBody(` / `V.xBody(` call in the round-trip tests
        const driven = new Set<string>();
        for (const m of src.matchAll(/\b([RNV])\.(\w+Body)\s*\(/g))
            driven.add(`${({ R: 'EmojiRegistrarV4', N: 'EmojiNft', V: 'EmojiResolverV2' })[m[1]]}.${m[2]}`);

        // Builders with no message struct to decode against: they build a PAYLOAD
        // cell or a storage cell, not a tagged body, so `roundTrip` has nothing to
        // compare them to. Each one named, so the exemption is auditable.
        const NOT_A_TAGGED_BODY = new Set<string>([]);

        const missing = exported.filter((e) => !driven.has(e) && !NOT_A_TAGGED_BODY.has(e));
        // eslint-disable-next-line no-console
        console.log(`\n  [R21-I7] ${exported.length} exported *Body builders, ${driven.size} round-tripped here`
            + (missing.length ? `, ${missing.length} NOT COVERED` : ', 0 uncovered'));
        if (missing.length) console.log('    ' + missing.join('\n    '));
        expect(exported.length, 'the wrappers export no body builders — the parse is broken')
            .toBeGreaterThan(40);
        expect(missing,
            'these wrapper body builders are never decoded against the contract struct they '
            + 'claim to encode — the "all N body builders" claim in AUDIT_R16_BROAD_SUITE.md '
            + 'is false for exactly these').toEqual([]);
    });

    it('registrar: every builder round-trips with no leftover bits or refs', () => {
        const bad: string[] = [];
        const check = (structName: string, body: Cell, expected?: Record<string, any>) => {
            let r;
            try { r = rt(structName, REG, body); }
            catch (e: any) { bad.push(`${structName}: ${e.message}`); return; }
            if (r.leftoverBits !== 0 || r.leftoverRefs !== 0) {
                bad.push(`${structName}: leftover ${r.leftoverBits} bits / ${r.leftoverRefs} refs`);
            }
            for (const [k, v] of Object.entries(expected ?? {})) {
                const got = r.fields[k];
                const ok = typeof v === 'bigint' ? got === v
                    : v instanceof Address ? (got as Address)?.equals(v)
                    : v instanceof Cell ? (got as Cell)?.equals(v)
                    : got === v;
                if (!ok) bad.push(`${structName}.${k}: got ${got} want ${v}`);
            }
        };

        check('Commit', R.commitBody(0x1234n, 7n), { queryId: 7n, commitment: 0x1234n });
        check('Reveal', R.revealBody({
            queryId: 3n, nameHash: 0xabcn, salt: 0xdefn, emojiCount: 5, numYears: 3,
            sigValidUntil: 1800000000, newOwner: addr(1), referrer: addr(2),
            name: '\u{1F680}\u{1F319}', content: cellOf('x'), signature: sig,
        }), { queryId: 3n, nameHash: 0xabcn, salt: 0xdefn, emojiCount: 5, numYears: 3 });
        check('Reveal', R.revealBody({
            nameHash: 1n, salt: 2n, emojiCount: 2, numYears: 1, sigValidUntil: 1,
            newOwner: addr(1), referrer: null, name: 'x', content: cellOf('x'), signature: sig,
        }));
        check('RenewName', R.renewV2Body({ queryId: 1n, nameHash: 9n, numYears: 4 }),
              { nameHash: 9n, numYears: 4 });
        check('WithdrawFees', R.withdrawFeesBody(12345n, addr(3), 2n), { amount: 12345n });
        check('UpdateSigner', R.updateSignerBody(Buffer.alloc(32, 4), sig, 5n));
        check('ApplySigner', R.applySignerBody(1n));
        check('CancelSigner', R.cancelSignerBody(1n));
        check('SetNftCollection', R.setNftCollectionBody(addr(4)));
        check('AddResolver', R.addResolverBody(addr(5)));
        check('RemoveResolver', R.removeResolverBody(addr(5)));
        check('SetFirstYearPrice', R.setFirstYearPriceBody(4, 12n), { emojiTier: 4, price: 12n });
        check('SetFeeDestination', R.setFeeDestinationBody(addr(6)));
        check('SetCommitTiming', R.setCommitTimingBody(60, 86400), { minDelay: 60, maxAge: 86400 });
        check('InitiateAdminTransfer', R.initiateAdminTransferBody(addr(7)));
        check('AcceptAdminTransfer', R.acceptAdminTransferBody());
        check('CancelAdminTransfer', R.cancelAdminTransferBody());
        check('SetAdminTimelock', R.setAdminTimelockBody(172800), { timelock: 172800 });
        check('SetReferralBps', R.setReferralBpsBody(500), { referralBps: 500 });
        check('SetReferrerRate', R.setReferrerRateBody(addr(8), 300), { bps: 300 });
        check('RemoveReferrerRate', R.removeReferrerRateBody(addr(8)));
        check('MakePermanent', R.makePermanentBody(11n), { nameHash: 11n });
        check('LockPrices', R.lockPricesBody());
        check('SetPermanentPrice', R.setPermanentPriceBody(250_000_000_000n));
        check('SetPartner', R.setPartnerBody(addr(9), 1500), { bps: 1500 });
        check('RemovePartner', R.removePartnerBody(addr(9)));
        check('StartAuction', R.startAuctionBody({
            nameHash: 5n, emojiCount: 1, numYears: 1, startBid: 150_000_000_000n,
            duration: 86400, sigValidUntil: 1, name: '\u{1F680}', content: cellOf('x'), signature: sig,
        }), { emojiCount: 1, duration: 86400, startBid: 150_000_000_000n });
        check('PlaceBid', R.placeBidBody(6n));
        check('SettleAuction', R.settleAuctionBody(6n));
        check('CancelAuction', R.cancelAuctionBody(6n));
        // R24-4: the two halves of the staged collection handshake. The registrar
        // INGRESS shape and the collection EGRESS shape share opcode 0x0000002a,
        // so both wrappers are decoded against their own contract's struct.
        check('ConfirmNftCollection', R.confirmNftCollectionBody(9n));
        // R24-4b: the staged pointer's retraction. Same 96-bit shape as the
        // promote above and one opcode along (0x0000002b), admin-only rather than
        // target-only — so a wrapper that fat-fingers the tag by one lands on the
        // op whose authorisation rule is the OPPOSITE of the one it wanted, which
        // is precisely what this round-trip exists to catch.
        check('CancelNftCollection', R.cancelNftCollectionBody(9n));
        check('SetNormalizationPolicy', R.setNormalizationPolicyBody(0xfeedn));
        check('LockNormalizationPolicy', R.lockNormalizationPolicyBody());
        check('AdminMint', R.adminMintBody({
            nameHash: 7n, emojiCount: 1, numYears: 0, sigValidUntil: 1, owner: addr(2),
            name: '\u{1F680}', content: cellOf('x'), signature: sig,
        }), { emojiCount: 1, numYears: 0 });
        check('AdminImport', R.adminImportBody({
            nameHash: 8n, emojiCount: 3, expiresAt: 1900000000, isPermanent: true,
            isReserved: true, syncNonce: 42, sigValidUntil: 1, owner: addr(2),
            name: '\u{1F680}\u{1F319}\u{1F525}', content: cellOf('x'), signature: sig,
        }), { emojiCount: 3, expiresAt: 1900000000, isPermanent: true, isReserved: true, syncNonce: 42 });
        check('LockImports', R.lockImportsBody());
        check('SweepCommitment', R.sweepCommitmentBody(0x99n));
        check('PushTerm', R.pushTermBody(0x99n));
        check('AdoptItem', R.adoptItemBody(0x99n));

        expect(bad).toEqual([]);
    });

    it('collection + item + resolver: every builder round-trips exactly', () => {
        const bad: string[] = [];
        const check = (file: string, structName: string, body: Cell, expected?: Record<string, any>) => {
            let r;
            try { r = rt(structName, file, body); }
            catch (e: any) { bad.push(`${structName}: ${e.message}`); return; }
            if (r.leftoverBits !== 0 || r.leftoverRefs !== 0) {
                bad.push(`${structName}: leftover ${r.leftoverBits} bits / ${r.leftoverRefs} refs`);
            }
            for (const [k, v] of Object.entries(expected ?? {})) {
                const got = r.fields[k];
                const ok = typeof v === 'bigint' ? got === v
                    : v instanceof Address ? (got as Address)?.equals(v)
                    : v instanceof Cell ? (got as Cell)?.equals(v)
                    : got === v;
                if (!ok) bad.push(`${structName}.${k}: got ${JSON.stringify(got)} want ${v}`);
            }
        };

        check(COL, 'Mint', N.mintBody({
            queryId: 1n, nameHash: 5n, owner: addr(1), expiresAt: 1900000000,
            isReserved: true, emojiCount: 4, syncNonce: 3, individualContent: cellOf('x'),
        }), { nameHash: 5n, expiresAt: 1900000000, isReserved: true, emojiCount: 4, syncNonce: 3 });
        check(COL, 'UpdateExpiryReq', N.updateExpiryBody({ nameHash: 5n, newExpiresAt: 1900000001 }),
              { nameHash: 5n, newExpiresAt: 1900000001 });
        check(COL, 'ChangeAdmin', N.changeAdminBody(addr(2)));
        check(COL, 'AcceptAdmin', N.acceptAdminBody());
        check(COL, 'CancelAdmin', N.cancelAdminBody());
        check(COL, 'SetMinter', N.setMinterBody(addr(3)));
        // R24-4: the collection's own admin op, and the EGRESS shape it emits.
        check(COL, 'AnnounceMinter', N.announceMinterBody(11n));
        check(COL, 'ApplyMinter', N.applyMinterBody());
        check(COL, 'CancelMinter', N.cancelMinterBody());
        check(COL, 'LockHandover', N.lockHandoverBody());
        check(COL, 'SetResolver', N.setResolverBody(addr(4)));
        check(COL, 'ApplyResolver', N.applyResolverBody());
        check(COL, 'CancelResolver', N.cancelResolverBody());
        check(COL, 'SetContent', N.setContentBody(N.offchainContentCell('https://a/'), N.uriPrefixCell('https://a/')));
        check(COL, 'ApplyContent', N.applyContentBody());
        check(COL, 'CancelContent', N.cancelContentBody());
        check(COL, 'SetRoyalty', N.setRoyaltyBody({ numerator: 5, denominator: 100, destination: addr(5) }));
        check(COL, 'ApplyRoyalty', N.applyRoyaltyBody());
        check(COL, 'CancelRoyalty', N.cancelRoyaltyBody());
        check(COL, 'AskRoyaltyParams', N.getRoyaltyParamsBody());

        check(ITEM, 'AskTransfer', N.transferBody({
            newOwner: addr(6), responseDestination: addr(7),
            customPayload: cellOf('cp'), forwardTonAmount: 1000n, forwardPayload: cellOf('fp'),
        }), { forwardTonAmount: 1000n });
        check(ITEM, 'AskTransfer', N.transferBody({ newOwner: addr(6) }));
        check(ITEM, 'AskTransfer', N.transferBody({ newOwner: addr(6), conformant: false }));
        check(ITEM, 'AskStaticData', N.getStaticDataBody());
        check(ITEM, 'InitOrReassign', N.initOrReassignBody({
            owner: addr(8), expiresAt: 1900000000, isReserved: true, emojiCount: 6,
            syncNonce: 9, authoritative: true, adopt: true, individualContent: cellOf('x'),
        }), { expiresAt: 1900000000, isReserved: true, emojiCount: 6, syncNonce: 9,
              authoritative: true, adopt: true });
        check(ITEM, 'UpdateExpiry', N.itemUpdateExpiryBody({ newExpiresAt: 5, authoritative: true }),
              { newExpiresAt: 5, authoritative: true });
        check(ITEM, 'ResyncOwner', N.resyncOwnerBody());
        check(ITEM, 'SetRecord', N.itemSetRecordBody({ category: V.CATEGORY_WALLET, record: cellOf('r') }));
        check(ITEM, 'SetRecord', N.itemSetRecordBody({ category: V.CATEGORY_WALLET, record: null }));

        check(RES, 'SyncNameOwner', V.syncNameOwnerBody({ labelHash: 3n, newOwner: addr(1), expiresAt: 99 }),
              { labelHash: 3n, expiresAt: 99 });
        check(RES, 'UpdateNameExpiry', V.updateNameExpiryBody({ labelHash: 3n, newExpiresAt: 99 }));
        check(RES, 'DeleteName', V.deleteNameBody(3n));
        check(RES, 'SetRecord', V.setRecordBody({ labelHash: 3n, category: V.CATEGORY_WALLET, record: cellOf('r') }));
        check(RES, 'SetRecord', V.setRecordBody({ labelHash: 3n, category: V.CATEGORY_WALLET, record: null }));
        check(RES, 'ChangeAdmin', V.resolverChangeAdminBody(addr(2)));
        check(RES, 'AcceptAdmin', V.resolverAcceptAdminBody());
        check(RES, 'CancelAdmin', V.resolverCancelAdminBody());
        check(RES, 'SetRegistrar', V.setResolverRegistrarBody(addr(3)));
        check(RES, 'ApplyRegistrar', V.applyRegistrarBody());
        check(RES, 'CancelRegistrar', V.cancelRegistrarBody());
        check(RES, 'LockHandover', V.resolverLockHandoverBody());
        // R21-I7: the one builder that was not covered by anything.
        check(MOCK, 'RegisterStub', V.registerStubBody({
            queryId: 8n, nameHash: 0x77n, owner: addr(9), expiresAt: 1900000000,
            isReserved: true, individualContent: cellOf('m'),
        }), { queryId: 8n, nameHash: 0x77n, expiresAt: 1900000000 });

        expect(bad).toEqual([]);
    });

    it('the wrappers\' opcode tables agree with the struct tags', () => {
        const mismatched: string[] = [];
        const pairs: [Record<string, number>, string, Record<string, string>][] = [
            [R.RegV4Op as any, REG, {
                commit: 'Commit', reveal: 'Reveal', renew: 'RenewName', withdrawFees: 'WithdrawFees',
                updateSigner: 'UpdateSigner', applySigner: 'ApplySigner', cancelSigner: 'CancelSigner',
                setNftCollection: 'SetNftCollection', addResolver: 'AddResolver',
                removeResolver: 'RemoveResolver', setFirstYearPrice: 'SetFirstYearPrice',
                setFeeDestination: 'SetFeeDestination', setCommitTiming: 'SetCommitTiming',
                initiateAdminTransfer: 'InitiateAdminTransfer', acceptAdminTransfer: 'AcceptAdminTransfer',
                cancelAdminTransfer: 'CancelAdminTransfer', setAdminTimelock: 'SetAdminTimelock',
                setReferralBps: 'SetReferralBps', setReferrerRate: 'SetReferrerRate',
                removeReferrerRate: 'RemoveReferrerRate', sweepCommitment: 'SweepCommitment',
                pushTerm: 'PushTerm', adoptItem: 'AdoptItem', startAuction: 'StartAuction',
                placeBid: 'PlaceBid', settleAuction: 'SettleAuction', cancelAuction: 'CancelAuction',
                adminMint: 'AdminMint', setPartner: 'SetPartner', removePartner: 'RemovePartner',
                makePermanent: 'MakePermanent', setPermanentPrice: 'SetPermanentPrice',
                lockPrices: 'LockPrices', adminImport: 'AdminImport', lockImports: 'LockImports',
                setNormalizationPolicy: 'SetNormalizationPolicy',
                lockNormalizationPolicy: 'LockNormalizationPolicy',
                confirmNftCollection: 'ConfirmNftCollection',   // R24-4
                cancelNftCollection: 'CancelNftCollection',     // R24-4b
            }],
            [V.ResolverOp as any, RES, {
                syncNameOwner: 'SyncNameOwner',
                deleteName: 'DeleteName', setRecord: 'SetRecord', changeAdmin: 'ChangeAdmin',
                setRegistrar: 'SetRegistrar',
            }],
            [N.Op as any, COL, {
                mint: 'Mint', updateExpiry: 'UpdateExpiryReq', syncOwner: 'SyncOwner',
                ownerSynced: 'OwnerSynced', initOrReassign: 'InitOrReassign',
                getRoyaltyParams: 'AskRoyaltyParams', reportRoyaltyParams: 'ReportRoyaltyParams',
                changeAdmin: 'ChangeAdmin', setMinter: 'SetMinter', setContent: 'SetContent',
                setRoyalty: 'SetRoyalty',
                // R24-4: `announceMinter` is the collection's own admin op;
                // `confirmNftCollection` is the EGRESS shape it emits, declared in
                // the collection with the registrar's opcode.
                announceMinter: 'AnnounceMinter',
                confirmNftCollection: 'ConfirmNftCollection',
            }],
            [N.Op as any, ITEM, {
                transfer: 'AskTransfer', ownershipAssigned: 'OwnershipAssigned',
                excesses: 'Excesses', getStaticData: 'AskStaticData',
                reportStaticData: 'ReportStaticData', initOrReassign: 'InitOrReassign',
                syncOwner: 'SyncOwner', setRecord: 'SetRecord',
            }],
        ];
        for (const [table, file, map] of pairs) {
            for (const [k, structName] of Object.entries(map)) {
                const def = tagged.get(`${file}:${structName}`);
                if (!def) { mismatched.push(`${file}:${structName} missing`); continue; }
                if (table[k] !== def.tag) {
                    mismatched.push(`${k}=0x${table[k].toString(16)} but struct ${structName}=0x${def.tag.toString(16)}`);
                }
            }
        }
        expect(mismatched).toEqual([]);
    });
});
