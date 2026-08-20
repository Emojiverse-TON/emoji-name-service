// R10WireFormat.spec.ts — WRAPPER/CONTRACT WIRE-FORMAT DIFFERENTIAL.
//
// The R9-4c bug class: a wrapper builder whose bytes do not match the contract
// struct it is aimed at. Because `lazy Union.fromSlice()` does NOT assert the
// body was fully consumed, a body with EXTRA trailing bits is silently accepted
// and a body with the fields in the wrong order is silently MISREAD — and a body
// that is too short throws exit 9, which a test reads as "correctly rejected".
// All three are invisible to the contract suite, because the suite builds its
// messages with the same wrapper it is trying to validate.
//
// So this file does not trust the wrapper OR my reading of the contract. It
// PARSES contracts/*.tolk, derives the field layout of every `struct (0x…)` and
// every storage struct straight from the source of truth, and then replays every
// wrapper-built cell through that layout. A field that the wrapper writes and
// the struct does not declare shows up as residual bits; a field the struct
// declares and the wrapper omits shows up as an underflow.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, Slice } from '@ton/core';
import { readFileSync, readdirSync } from 'fs';

import * as R from '../wrappers/EmojiRegistrarV4';
import * as N from '../wrappers/EmojiNft';
import * as V from '../wrappers/EmojiResolverV2';
// R23: the chain's fee schedule, guarded by R10-10 at the bottom of this file.
import * as CF from './_chainfees';

// ---------------------------------------------------------------------------
// 1. A minimal Tolk struct reader. Source of truth = contracts/*.tolk.
// ---------------------------------------------------------------------------

type Field = { name: string; type: string };
type StructDef = { name: string; opcode: number | null; fields: Field[] };

/**
 * R22-3. THE COMMENT STRIPPER ATE THE ITEM CONTRACT, AND NOTHING SAID SO.
 *
 * This ran the two comment forms as SEPARATE passes — `/* … *\/` first over the
 * whole file, then `//` per line. That ordering is wrong, because it lets a `/*`
 * that only exists INSIDE a line comment open a block comment.
 *
 * R22-1 documented the stale-ITEM_FULL_RENT finding in emoji_nft_item.tolk with
 * the sentence "the first time `audit/**` was executed by CI" — and the glob
 * `audit/**` contains the two characters `/*`. The non-greedy matcher closed it
 * at the next real `*\/`, 360 lines later, deleting EVERY struct declaration in
 * the item (they live at 412–597). `ITEM` came back as an empty map: nine tests
 * failed with "no struct AskTransfer", "no struct ItemStorage", and — the
 * dangerous one — R10-8 quietly dropped `item.UpdateExpiry` from its
 * cross-contract opcode census and reported a SMALLER collision set.
 *
 * No struct moved. `ItemStorage`, `ItemInitState` and `itemInitStateCell` are
 * still field-for-field identical; R22 really was two constants.
 *
 * Both forms are now stripped in ONE left-to-right alternation, so whichever
 * delimiter appears first wins and a `//` line consumes its own `/*`. A block
 * comment collapses to its newlines rather than to nothing, so stripping can
 * never fuse two tokens across the hole it leaves.
 *
 * The deeper lesson is that a struct mirror keyed on SOURCE TEXT is fragile by
 * construction: prose in a contract can silently shrink this file's corpus, and
 * a differential test with an empty corpus is a test that agrees with anything.
 * `expectedStructs` below is the guard — the census must stay loud.
 */
function loadStructs(file: string): Map<string, StructDef> {
    const src = readFileSync(`contracts/${file}`, 'utf-8');
    const clean = src.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
        (m) => (m.startsWith('//') ? '' : m.replace(/[^\n]/g, '')));
    const out = new Map<string, StructDef>();
    const re = /struct\s*(?:\(\s*(0x[0-9a-fA-F]+)\s*\)\s*)?([A-Za-z_]\w*)\s*\{([^}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(clean))) {
        const [, op, name, body] = m;
        const fields: Field[] = [];
        for (const raw of body.split('\n')) {
            const t = raw.trim();
            if (!t) continue;
            const fm = /^([A-Za-z_]\w*)\s*:\s*(.+?)\s*$/.exec(t);
            if (!fm) continue;
            fields.push({ name: fm[1], type: fm[2].replace(/,$/, '').trim() });
        }
        out.set(name, { name, opcode: op ? Number(BigInt(op)) : null, fields });
    }
    return out;
}

const SOURCES = {
    item: 'emoji_nft_item.tolk',
    collection: 'emoji_nft_collection.tolk',
    registrar: 'emoji_registrar_v4.tolk',
    resolver: 'emoji_resolver_v2.tolk',
    mock: 'mock_registrar.tolk',
} as const;

const ITEM = loadStructs(SOURCES.item);
const COLL = loadStructs(SOURCES.collection);
const REG = loadStructs(SOURCES.registrar);
const RES = loadStructs(SOURCES.resolver);
const MOCK = loadStructs(SOURCES.mock);

// --- bit-level readers, deliberately NOT reusing the wrapper's helpers -------

/** MsgAddress per TL-B, hand-decoded so the encoding itself is asserted. */
function readAddress(s: Slice, optional: boolean): Address | null {
    const tag = s.loadUint(2);
    if (tag === 0) {
        if (!optional) throw new Error('addr_none in a non-optional `address` field');
        return null;
    }
    if (tag !== 2) throw new Error(`unsupported MsgAddress tag ${tag} (want addr_std$10)`);
    const anycast = s.loadUint(1);
    if (anycast !== 0) throw new Error('anycast set');
    const wc = s.loadInt(8);
    const hash = s.loadUintBig(256);
    return new Address(wc, Buffer.from(hash.toString(16).padStart(64, '0'), 'hex'));
}

function readField(s: Slice, type: string, structs: Map<string, StructDef>): any {
    const um = /^uint(\d+)$/.exec(type);
    if (um) return s.loadUintBig(Number(um[1]));
    const im = /^int(\d+)$/.exec(type);
    if (im) return s.loadIntBig(Number(im[1]));
    const bm = /^bits(\d+)$/.exec(type);
    if (bm) return s.loadBits(Number(bm[1]));
    switch (type) {
        case 'bool': return s.loadBit();
        case 'coins': return s.loadCoins();
        case 'address': return readAddress(s, false);
        case 'address?': return readAddress(s, true);
        case 'cell': return s.loadRef();
        case 'cell?': return s.loadBit() ? s.loadRef() : null;
        case 'slice': return s;
        case 'RemainingBitsAndRefs': {
            const rest = s.clone();
            s.skip(s.remainingBits);
            while (s.remainingRefs) s.loadRef();
            return rest;
        }
    }
    if (/^Cell<.+>\?$/.test(type)) return s.loadBit() ? s.loadRef() : null;
    if (/^Cell<.+>$/.test(type)) return s.loadRef();
    if (/^map<.+>$/.test(type)) return s.loadBit() ? s.loadRef() : null; // TVM dict = Maybe ^Cell
    const nested = structs.get(type);
    if (nested) return readStructInline(s, nested, structs);        // structs serialise INLINE
    throw new Error(`unhandled Tolk type: ${type}`);
}

function readStructInline(s: Slice, def: StructDef, structs: Map<string, StructDef>) {
    const out: Record<string, any> = {};
    for (const f of def.fields) out[f.name] = readField(s, f.type, structs);
    return out;
}

/**
 * Replay `cell` through `structName`'s declared layout.
 * Asserts the opcode, then asserts ZERO residual bits and ZERO residual refs —
 * which is the whole point: `lazy` parsing in the contract would have swallowed
 * both silently.
 */
function decode(cell: Cell, structs: Map<string, StructDef>, structName: string) {
    const def = structs.get(structName);
    if (!def) throw new Error(`no struct ${structName}`);
    const s = cell.beginParse();
    if (def.opcode !== null) {
        const op = s.loadUint(32);
        expect(op, `${structName} opcode`).toBe(def.opcode);
    }
    const out = readStructInline(s, def, structs);
    const trailing = def.fields.some((f) => f.type === 'RemainingBitsAndRefs');
    if (!trailing) {
        expect(s.remainingBits, `${structName}: ${s.remainingBits} residual BITS`).toBe(0);
        expect(s.remainingRefs, `${structName}: ${s.remainingRefs} residual REFS`).toBe(0);
    }
    return out;
}

// --- fixtures ---------------------------------------------------------------

const A1 = new Address(0, Buffer.alloc(32, 0x11));
const A2 = new Address(0, Buffer.alloc(32, 0xff));
const A3 = new Address(0, Buffer.alloc(32, 0x42));
const SIG = Buffer.alloc(64, 0xab);
const KEY = Buffer.alloc(32, 0xcd);
const CONTENT = beginCell().storeUint(0x1234, 16).endCell();
const NH = 0x1122334455667788112233445566778811223344556677881122334455667788n;

// ---------------------------------------------------------------------------
// 1b. THE CORPUS GUARD — see the R22-3 note on `loadStructs`.
// ---------------------------------------------------------------------------
//
// Every assertion below is differential against a corpus lifted out of prose-
// heavy source text. If the corpus silently shrinks, the differentials do not
// go red — they go VACUOUS. R22-3 is the proof: the item's whole struct table
// vanished, and R10-8's opcode census answered with one fewer participant while
// still looking like an ordinary expectation mismatch.
//
// So the parser is now held to a count it cannot fake: one `struct` at column
// zero in the raw file must produce exactly one entry in the parsed map. This
// needs no maintenance when a struct is added or removed, and it fails LOUDLY
// and FIRST the next time a comment eats a declaration.
describe('R10-0 the struct corpus is complete', () => {
    for (const [label, file] of Object.entries(SOURCES)) {
        it(`${label}: every declared struct survives comment-stripping`, () => {
            const declared = (readFileSync(`contracts/${file}`, 'utf-8')
                .match(/^struct\s/gm) ?? []).length;
            expect(declared, `${file} declares no structs at all`).toBeGreaterThan(0);
            expect(loadStructs(file).size, `${file}: parser lost structs`).toBe(declared);
        });
    }
});

// ---------------------------------------------------------------------------
// 2. REGISTRAR
// ---------------------------------------------------------------------------

describe('R10-1 registrar: every builder vs emoji_registrar_v4.tolk', () => {
    const cases: [string, Cell, string][] = [
        ['commitBody', R.commitBody(NH, 7n), 'Commit'],
        ['revealBody', R.revealBody({
            queryId: 9n, nameHash: NH, salt: 5n, emojiCount: 3, numYears: 2,
            sigValidUntil: 111, newOwner: A1, referrer: A2, rawName: CONTENT,
            content: CONTENT, signature: SIG,
        }), 'Reveal'],
        ['renewV2Body', R.renewV2Body({ nameHash: NH, numYears: 3 }), 'RenewName'],
        ['withdrawFeesBody', R.withdrawFeesBody(1234n, A1), 'WithdrawFees'],
        ['updateSignerBody', R.updateSignerBody(KEY, SIG), 'UpdateSigner'],
        ['applySignerBody', R.applySignerBody(), 'ApplySigner'],
        ['cancelSignerBody', R.cancelSignerBody(), 'CancelSigner'],
        ['setNftCollectionBody', R.setNftCollectionBody(A1), 'SetNftCollection'],
        ['addResolverBody', R.addResolverBody(A1), 'AddResolver'],
        ['removeResolverBody', R.removeResolverBody(A1), 'RemoveResolver'],
        ['setFirstYearPriceBody', R.setFirstYearPriceBody(3, 99n), 'SetFirstYearPrice'],
        ['setFeeDestinationBody', R.setFeeDestinationBody(A1), 'SetFeeDestination'],
        ['setCommitTimingBody', R.setCommitTimingBody(60, 86400), 'SetCommitTiming'],
        ['initiateAdminTransferBody', R.initiateAdminTransferBody(A1), 'InitiateAdminTransfer'],
        ['acceptAdminTransferBody', R.acceptAdminTransferBody(), 'AcceptAdminTransfer'],
        ['cancelAdminTransferBody', R.cancelAdminTransferBody(), 'CancelAdminTransfer'],
        ['setAdminTimelockBody', R.setAdminTimelockBody(172800), 'SetAdminTimelock'],
        ['setReferralBpsBody', R.setReferralBpsBody(500), 'SetReferralBps'],
        ['setReferrerRateBody', R.setReferrerRateBody(A1, 1000), 'SetReferrerRate'],
        ['removeReferrerRateBody', R.removeReferrerRateBody(A1), 'RemoveReferrerRate'],
        ['sweepCommitmentBody', R.sweepCommitmentBody(NH), 'SweepCommitment'],
        ['startAuctionBody', R.startAuctionBody({
            nameHash: NH, emojiCount: 1, numYears: 1, startBid: 150n, duration: 86400,
            rawName: CONTENT, content: CONTENT, signature: SIG,
        }), 'StartAuction'],
        ['placeBidBody', R.placeBidBody(NH), 'PlaceBid'],
        ['settleAuctionBody', R.settleAuctionBody(NH), 'SettleAuction'],
        ['cancelAuctionBody', R.cancelAuctionBody(NH), 'CancelAuction'],
        ['adminMintBody', R.adminMintBody({
            nameHash: NH, emojiCount: 2, numYears: 1, owner: A1,
            rawName: CONTENT, content: CONTENT, signature: SIG,
        }), 'AdminMint'],
        ['adminImportBody', R.adminImportBody({
            nameHash: NH, emojiCount: 2, expiresAt: 1900000000, isPermanent: true, owner: A1,
            rawName: CONTENT, content: CONTENT, signature: SIG,
        }), 'AdminImport'],
        ['lockImportsBody', R.lockImportsBody(), 'LockImports'],
        ['setNormalizationPolicyBody', R.setNormalizationPolicyBody(NH), 'SetNormalizationPolicy'],
        ['lockNormalizationPolicyBody', R.lockNormalizationPolicyBody(), 'LockNormalizationPolicy'],
        ['makePermanentBody', R.makePermanentBody(NH), 'MakePermanent'],
        ['lockPricesBody', R.lockPricesBody(), 'LockPrices'],
        ['setPermanentPriceBody', R.setPermanentPriceBody(1000n), 'SetPermanentPrice'],
        ['setPartnerBody', R.setPartnerBody(A1, 300), 'SetPartner'],
        ['removePartnerBody', R.removePartnerBody(A1), 'RemovePartner'],
    ];
    for (const [name, cell, struct] of cases) {
        it(`${name} -> ${struct}`, () => { decode(cell, REG, struct); });
    }

    it('revealBody parties ref matches RevealParties', () => {
        const body = R.revealBody({
            nameHash: NH, salt: 1n, emojiCount: 2, numYears: 1, newOwner: A1, referrer: A2,
            rawName: CONTENT, content: CONTENT, signature: SIG,
        });
        const d = decode(body, REG, 'Reveal');
        const p = readStructInline((d.parties as Cell).beginParse(), REG.get('RevealParties')!, REG);
        expect((p.newOwner as Address).equals(A1)).toBe(true);
        expect((p.referrer as Address).equals(A2)).toBe(true);
    });

    it('revealBody with no referrer encodes addr_none, not a Maybe bit', () => {
        const body = R.revealBody({
            nameHash: NH, salt: 1n, emojiCount: 2, numYears: 1, newOwner: A1, referrer: null,
            rawName: CONTENT, content: CONTENT, signature: SIG,
        });
        const d = decode(body, REG, 'Reveal');
        const s = (d.parties as Cell).beginParse();
        const p = readStructInline(s, REG.get('RevealParties')!, REG);
        expect(p.referrer).toBeNull();
        expect(s.remainingBits).toBe(0);
    });

    it('signature refs are exactly 512 bits (SignatureCell)', () => {
        for (const body of [
            R.revealBody({ nameHash: NH, salt: 1n, emojiCount: 2, numYears: 1, newOwner: A1,
                rawName: CONTENT, content: CONTENT, signature: SIG }),
            R.startAuctionBody({ nameHash: NH, emojiCount: 1, numYears: 1, startBid: 1n,
                duration: 1, rawName: CONTENT, content: CONTENT, signature: SIG }),
            R.adminMintBody({ nameHash: NH, emojiCount: 2, numYears: 1, owner: A1,
                rawName: CONTENT, content: CONTENT, signature: SIG }),
            R.adminImportBody({ nameHash: NH, emojiCount: 2, expiresAt: 1, owner: A1,
                rawName: CONTENT, content: CONTENT, signature: SIG }),
            R.updateSignerBody(KEY, SIG),
        ]) {
            const refs = body.refs;
            const sig = refs[refs.length - 1].beginParse();
            expect(sig.remainingBits).toBe(512);
            expect(sig.remainingRefs).toBe(0);
        }
    });
});

describe('R10-2 registrar storage cells vs Storage/Config/PriceConfig', () => {
    const cfg: R.ConfigInit = {
        feeDestination: A1,
        signerPublicKey: KEY,
        nftCollection: A2,
        prices: R.DEFAULT_PRICES,
        commitMinDelay: 60,
        commitMaxAge: 86400,
        referralBps: 500,
        normalizationPolicyHash: NH,
        partners: [{ addr: A3, bps: 300 }],
        permanentPrice: 1000n,
        referrerRates: [{ referrer: A3, bps: 1200 }],
        resolvers: [A1, A2],
    };

    it('pricesCell -> PriceConfig', () => {
        const c = R.pricesCell(R.DEFAULT_PRICES, NH, true, [{ addr: A3, bps: 300 }], 42n, true, true);
        const d = decode(c, REG, 'PriceConfig');
        expect(d.normalizationPolicyHash).toBe(NH);
        expect(d.policyLocked).toBe(true);
        expect(d.permanentPrice).toBe(42n);
        expect(d.pricesLocked).toBe(true);
        expect(d.importsLocked).toBe(true);
        expect(d.p2).toBe(R.DEFAULT_PRICES.p2);
        expect(d.p67).toBe(R.DEFAULT_PRICES.p67);
    });

    it('configCell -> Config', () => {
        const d = decode(R.configCell(cfg), REG, 'Config');
        expect((d.feeDestination as Address).equals(A1)).toBe(true);
        expect(d.signerPublicKey).toBe(BigInt('0x' + KEY.toString('hex')));
        expect((d.nftCollection as Address).equals(A2)).toBe(true);
        expect(d.commitMinDelay).toBe(60n);
        expect(d.commitMaxAge).toBe(86400n);
        expect(d.referralBps).toBe(500n);
        decode(d.prices as Cell, REG, 'PriceConfig');
    });

    it('configCell with nftCollection=null encodes addr_none', () => {
        const d = decode(R.configCell({ ...cfg, nftCollection: null }), REG, 'Config');
        expect(d.nftCollection).toBeNull();
    });

    it('registrarV2StorageCell -> Storage (and Aux)', () => {
        const d = decode(R.registrarV2StorageCell({ admin: A1, config: cfg, resolvers: [A2] }), REG, 'Storage');
        expect((d.admin as Address).equals(A1)).toBe(true);
        expect(d.pendingAdmin).toBeNull();
        expect(d.adminTimelock).toBe(BigInt(R.DEFAULT_ADMIN_TIMELOCK));
        expect(d.totalRevenue).toBe(0n);
        decode(d.config as Cell, REG, 'Config');
        decode(d.aux as Cell, REG, 'Aux');
    });
});

// ---------------------------------------------------------------------------
// 3. NFT COLLECTION + ITEM
// ---------------------------------------------------------------------------

describe('R10-3 NFT builders vs their target contract struct', () => {
    const collCases: [string, Cell, string][] = [
        ['mintBody', N.mintBody({
            nameHash: NH, owner: A1, expiresAt: 1900000000, isReserved: true,
            emojiCount: 3, syncNonce: 7, individualContent: CONTENT,
        }), 'Mint'],
        ['updateExpiryBody', N.updateExpiryBody({ nameHash: NH, newExpiresAt: 1900000000 }), 'UpdateExpiryReq'],
        ['getRoyaltyParamsBody', N.getRoyaltyParamsBody(), 'AskRoyaltyParams'],
        ['changeAdminBody', N.changeAdminBody(A1), 'ChangeAdmin'],
        ['acceptAdminBody', N.acceptAdminBody(), 'AcceptAdmin'],
        ['cancelAdminBody', N.cancelAdminBody(), 'CancelAdmin'],
        ['applyMinterBody', N.applyMinterBody(), 'ApplyMinter'],
        ['cancelMinterBody', N.cancelMinterBody(), 'CancelMinter'],
        ['lockHandoverBody', N.lockHandoverBody(), 'LockHandover'],
        ['setMinterBody', N.setMinterBody(A1), 'SetMinter'],
        ['setResolverBody', N.setResolverBody(A1), 'SetResolver'],
        ['applyResolverBody', N.applyResolverBody(), 'ApplyResolver'],
        ['cancelResolverBody', N.cancelResolverBody(), 'CancelResolver'],
        ['setContentBody', N.setContentBody(CONTENT, CONTENT), 'SetContent'],
        ['applyContentBody', N.applyContentBody(), 'ApplyContent'],
        ['cancelContentBody', N.cancelContentBody(), 'CancelContent'],
        ['setRoyaltyBody', N.setRoyaltyBody({ numerator: 5, denominator: 100, destination: A1 }), 'SetRoyalty'],
    ];
    for (const [name, cell, struct] of collCases) {
        it(`collection: ${name} -> ${struct}`, () => { decode(cell, COLL, struct); });
    }

    const itemCases: [string, Cell, string][] = [
        ['transferBody', N.transferBody({
            newOwner: A1, responseDestination: A2, customPayload: CONTENT,
            forwardTonAmount: 5n, forwardPayload: CONTENT,
        }), 'AskTransfer'],
        ['getStaticDataBody', N.getStaticDataBody(), 'AskStaticData'],
        ['initOrReassignBody', N.initOrReassignBody({
            owner: A1, expiresAt: 1900000000, isReserved: true, emojiCount: 4,
            syncNonce: 9, authoritative: true, individualContent: CONTENT,
        }), 'InitOrReassign'],
        ['itemUpdateExpiryBody', N.itemUpdateExpiryBody({ newExpiresAt: 1900000000 }), 'UpdateExpiry'],
        ['resyncOwnerBody', N.resyncOwnerBody(), 'ResyncOwner'],
    ];
    for (const [name, cell, struct] of itemCases) {
        it(`item: ${name} -> ${struct}`, () => { decode(cell, ITEM, struct); });
    }

    it('initOrReassignBody: content Maybe bit precedes `authoritative` (R9-4c regression)', () => {
        const withContent = N.initOrReassignBody({
            owner: A1, expiresAt: 1, authoritative: true, individualContent: CONTENT,
        });
        const d = decode(withContent, ITEM, 'InitOrReassign');
        expect((d.content as Cell).equals(CONTENT)).toBe(true);
        expect(d.authoritative).toBe(true);
        // and it must be byte-identical to what the COLLECTION declares
        decode(withContent, COLL, 'InitOrReassign');
    });

    it('royaltyCell -> RoyaltyParams', () => {
        const d = readStructInline(
            N.royaltyCell({ numerator: 5, denominator: 100, destination: A1 }).beginParse(),
            COLL.get('RoyaltyParams')!, COLL);
        expect(d.numerator).toBe(5n);
        expect(d.denominator).toBe(100n);
    });
});

describe('R10-4 ItemInitState == ItemStorage == itemInitStateCell', () => {
    it('the collection struct and the item struct declare identical fields', () => {
        const a = COLL.get('ItemInitState')!.fields.map((f) => `${f.name}:${f.type}`);
        const b = ITEM.get('ItemStorage')!.fields.map((f) => `${f.name}:${f.type}`);
        expect(a).toEqual(b);
    });

    it('itemInitStateCell parses cleanly under BOTH structs', () => {
        const c = N.itemInitStateCell(NH, A1);
        for (const [structs, nm] of [[COLL, 'ItemInitState'], [ITEM, 'ItemStorage']] as const) {
            const s = c.beginParse();
            const d = readStructInline(s, structs.get(nm)!, structs as any);
            expect(s.remainingBits, `${nm}: residual bits`).toBe(0);
            expect(s.remainingRefs, `${nm}: residual refs`).toBe(0);
            expect(d.index).toBe(NH);
            expect((d.collection as Address).equals(A1)).toBe(true);
            expect(d.owner).toBeNull();
            expect(d.expiresAt).toBe(0n);
            expect(d.isReserved).toBe(false);
            expect(d.emojiCount).toBe(0n);
            expect(d.syncNonce).toBe(0n);
            expect(d.content).toBeNull();
        }
    });
});

describe('R10-5 collection storage cell vs CollectionStorage/CollectionOps/DnsConfig', () => {
    const cc: N.CollectionConfig = {
        vanitySalt: 0xdeadbeefn,
        admin: A1,
        minter: A2,
        itemCode: CONTENT,
        collectionContent: N.offchainContentCell('https://x/c.json'),
        commonContent: N.uriPrefixCell('https://x/item/'),
        royalty: { numerator: 5, denominator: 100, destination: A3 },
        resolver: A3,
    };

    it('collectionStorageCell -> CollectionStorage', () => {
        const d = decode(N.collectionStorageCell(cc), COLL, 'CollectionStorage');
        expect(d.vanitySalt).toBe(0xdeadbeefn);
        expect((d.admin as Address).equals(A1)).toBe(true);
        expect((d.minter as Address).equals(A2)).toBe(true);
        const ops = decode(d.ops as Cell, COLL, 'CollectionOps');
        expect((ops.royalty as any).numerator).toBe(5n);
        expect((ops.royalty as any).denominator).toBe(100n);
        expect(ops.pendingContent).toBeNull();
        expect(ops.handoverLocked).toBe(false);
        expect(ops.pendingAdmin).toBeNull();
        expect(ops.pendingAdminAt).toBe(0n);
        expect(ops.pendingMinter).toBeNull();
        expect(ops.pendingMinterAt).toBe(0n);
        const dns = decode(ops.dns as Cell, COLL, 'DnsConfig');
        expect((dns.resolver as Address).equals(A3)).toBe(true);
        expect(dns.pendingResolver).toBeNull();
        expect(dns.pendingResolverAt).toBe(0n);
    });

    it('CollectionStorage stays inside TON\'s 4-ref ceiling', () => {
        expect(N.collectionStorageCell(cc).refs.length).toBeLessThanOrEqual(4);
    });
});

// ---------------------------------------------------------------------------
// 4. RESOLVER + MOCK REGISTRAR
// ---------------------------------------------------------------------------

describe('R10-6 resolver builders vs emoji_resolver_v2.tolk', () => {
    const cases: [string, Cell, string][] = [
        ['syncNameOwnerBody', V.syncNameOwnerBody({ labelHash: NH, newOwner: A1, expiresAt: 5 }), 'SyncNameOwner'],
        ['updateNameExpiryBody', V.updateNameExpiryBody({ labelHash: NH, newExpiresAt: 5 }), 'UpdateNameExpiry'],
        ['deleteNameBody', V.deleteNameBody(NH), 'DeleteName'],
        ['setRecordBody', V.setRecordBody({ labelHash: NH, category: V.CATEGORY.wallet, record: CONTENT }), 'SetRecord'],
        ['setRecordBody(null)', V.setRecordBody({ labelHash: NH, category: V.CATEGORY.wallet, record: null }), 'SetRecord'],
        ['resolverChangeAdminBody', V.resolverChangeAdminBody(A1), 'ChangeAdmin'],
        ['resolverAcceptAdminBody', V.resolverAcceptAdminBody(), 'AcceptAdmin'],
        ['resolverCancelAdminBody', V.resolverCancelAdminBody(), 'CancelAdmin'],
        ['applyRegistrarBody', V.applyRegistrarBody(), 'ApplyRegistrar'],
        ['cancelRegistrarBody', V.cancelRegistrarBody(), 'CancelRegistrar'],
        ['resolverLockHandoverBody', V.resolverLockHandoverBody(), 'LockHandover'],
        ['setResolverRegistrarBody', V.setResolverRegistrarBody(A1), 'SetRegistrar'],
    ];
    for (const [name, cell, struct] of cases) {
        it(`${name} -> ${struct}`, () => { decode(cell, RES, struct); });
    }

    it('resolverStorageCell -> ResolverStorage/ResolverHandover', () => {
        const d = decode(V.resolverStorageCell({ admin: A1, registrar: A2 }), RES, 'ResolverStorage');
        expect((d.admin as Address).equals(A1)).toBe(true);
        expect((d.registrar as Address).equals(A2)).toBe(true);
        expect(d.names).toBeNull();
        const h = decode(d.handover as Cell, RES, 'ResolverHandover');
        expect(h.handoverLocked).toBe(false);
        expect(h.pendingAdmin).toBeNull();
        expect(h.pendingAdminAt).toBe(0n);
        expect(h.pendingRegistrar).toBeNull();
        expect(h.pendingRegistrarAt).toBe(0n);
    });
});

describe('R10-7 mock registrar', () => {
    it('registerStubBody -> RegisterStub', () => {
        decode(V.registerStubBody({
            nameHash: NH, owner: A1, expiresAt: 5, isReserved: true, individualContent: CONTENT,
        }), MOCK, 'RegisterStub');
    });
    it('mockRegistrarStorageCell -> MockRegistrarStorage', () => {
        const s = V.mockRegistrarStorageCell({ admin: A1, collection: A2, resolver: A3 }).beginParse();
        readStructInline(s, MOCK.get('MockRegistrarStorage')!, MOCK);
        expect(s.remainingBits).toBe(0);
        expect(s.remainingRefs).toBe(0);
    });
});

// ---------------------------------------------------------------------------
// 5. OPCODE COLLISIONS ACROSS CONTRACTS
// ---------------------------------------------------------------------------

describe('R10-8 duplicate opcodes with different shapes', () => {
    it('enumerates every opcode reused with a DIFFERENT field list', () => {
        const byOp = new Map<number, { where: string; sig: string }[]>();
        for (const [file, m] of [['item', ITEM], ['collection', COLL],
                                 ['registrar', REG], ['resolver', RES], ['mock', MOCK]] as const) {
            for (const d of m.values()) {
                if (d.opcode === null) continue;
                const sig = d.fields.map((f) => f.type).join(',');
                if (!byOp.has(d.opcode)) byOp.set(d.opcode, []);
                byOp.get(d.opcode)!.push({ where: `${file}.${d.name}`, sig });
            }
        }
        const collisions: string[] = [];
        for (const [op, uses] of byOp) {
            const shapes = new Set(uses.map((u) => u.sig));
            if (shapes.size > 1) {
                collisions.push(`0x${op.toString(16)}: ` +
                    uses.map((u) => `${u.where}(${u.sig})`).join(' | '));
            }
        }
        // Documented, and each has its OWN builder:
        //   0x3c81aa02 — UpdateExpiryReq carries a nameHash because it is ROUTING
        //                (sent to the collection); UpdateExpiry does not, because
        //                an item already knows which name it is.
        //   0x5ea3cc24 — the mock's OwnerSynced predates F-12's syncNonce.
        //
        // R12-3: SetRecord is DELIBERATELY NOT on this list. It first shipped
        // sharing the resolver's 0xd4255c7a on the UpdateExpiry precedent, but the
        // two shapes are prefix-compatible and `lazy` parsing does not reject
        // trailing bits — so a front end that aimed at the item while still using
        // the resolver's builder was ACCEPTED, writing an empty record under a
        // garbage category with exit 0. UpdateExpiry survives that argument only
        // because it is an INTERNAL message the collection alone builds; SetRecord
        // is user-facing. The item's op is now 0x7e5a9c02 and the old body fails
        // loudly — and, since R12-3-GAP, so does any body that is not exactly 353
        // bits. A new entry appearing here for a USER-FACING op is a red flag.
        //
        // R12-1-FIX: UpdateExpiry/UpdateExpiryFwd gained a trailing `bool`. It is
        // the minter-origin bit (the same one InitOrReassign carries for R7-10) and
        // it keeps the item from re-ruling on grace against its own stale replica
        // and wiping a paying holder's records. The collection sets it; nothing
        // outside can. The two ROUTING shapes (…Req/…ReqFwd) keep the nameHash and
        // do not carry it — the collection reads its own origin, so the bit is
        // minted at the hop that knows the answer, not forwarded from the one that
        // does not.
        // R16-2: all four shapes gained a trailing `uint32` syncNonce. Unlike the
        // R12-1-FIX bool — which is minted at the hop that knows the answer — this
        // one is minted at the REGISTRAR, because it is the registry's record of
        // which issuance is live, and neither of the other two contracts can read
        // it. So it appears on all four shapes, routing and terminal alike: the
        // collection relays it without ruling on it, and the item compares it
        // against its own before honouring the R12-1-FIX exemption.
        expect(collisions.sort()).toEqual([
            '0x3c81aa02: item.UpdateExpiry(uint64,uint32,bool,uint32) | collection.UpdateExpiryReq(uint64,uint256,uint32,uint32)'
            + ' | collection.UpdateExpiryFwd(uint64,uint32,bool,uint32) | registrar.UpdateExpiryReqFwd(uint64,uint256,uint32,uint32)',
            '0x5ea3cc24: collection.OwnerSynced(uint64,uint256,address,uint32)'
            + ' | registrar.OwnerSynced(uint64,uint256,address,uint32) | mock.OwnerSynced(uint64,uint256,address)',
        ]);
    });
});

// ---------------------------------------------------------------------------
// 6. MIRRORED VALUE CONSTANTS
// ---------------------------------------------------------------------------

/**
 * R22-4. THE STRUCT MIRRORS ARE GUARDED. THE VALUE MIRRORS ARE NOT, AND THEY ARE
 * THE ONES THAT HAVE ACTUALLY GONE STALE — THREE TIMES.
 *
 * Everything above this line differentials a WRAPPER against a struct lifted out
 * of the contract, so a field that moves is caught. Nothing differentials a
 * NUMBER. And the numbers are copied everywhere: `ITEM_FULL_RENT`,
 * `MINT_VALUE_FUNDED`, `ITEM_MIN_STORAGE`, `RECORD_RENT_RESERVE`,
 * `ADMIN_COMPUTE_BUDGET` and `REGISTER_COMPUTE_PER_BYTE` are re-declared as
 * literals in 29 places across the two trees `npm run ci` runs, every one of them
 * a second copy of a contract constant that is free to drift from it.
 *
 * The programme's own record on this bug class:
 *
 *   R13-1     mirrored ops constant no longer matched the contract; every
 *             hand-computed `cost + ops` in the suite underpaid.
 *   R14B1-15  REGISTER_COMPUTE_PER_BYTE 1.6M -> 2M, and the mirror in
 *             tests/_fixture.ts had to be hand-edited. Nothing would have failed
 *             if that edit had been forgotten.
 *   R21-I5    flagged that mirror as a drift risk and replaced it with
 *             `registerComputePerByte()`, which asks the chain.
 *   R20-5b    ITEM_FULL_RENT's comment claimed MINT_VALUE had been raised to fund
 *             it. It had not been. The item landed on 0.078 against a claimed 0.33.
 *   R22-1     ITEM_FULL_RENT stale for the SECOND time (0.36 against a 0.3915
 *             break-even), because R21's code growth moved the number underneath it.
 *
 * A getter is the right answer where one exists — `registerOpsBudget` is why
 * tests/_fixture.ts `registerOps()` cannot go stale, and why R22-3's fix to
 * tests/BusinessFlows.spec.ts cannot either. But these six are compile-time
 * constants with no get-method, so the only source of truth is the source, and
 * the only thing that makes a mirror safe is a census that reads both sides.
 *
 * This is that census. It is static (no sandbox, ~10ms), it needs no maintenance
 * when a mirror is added or removed, and when a contract constant moves it names
 * every file that still carries the old number instead of letting one of them sit
 * green and wrong until a round happens to measure it.
 *
 * IF THIS GOES RED, THE CONTRACT IS THE TRUTH: update the test mirrors, and only
 * then decide whether the assertions built on them are still the right ones.
 */

/** The `const NAME: int = 123;` a .tolk source declares — what the chain compiles. */
function tolkConst(file: string, name: string): bigint {
    const src = readFileSync(`contracts/${file}`, 'utf-8');
    const m = new RegExp(`^const\\s+${name}\\s*(?::\\s*int\\s*)?=\\s*(\\d+)`, 'm').exec(src);
    if (!m) throw new Error(`contracts/${file} no longer declares a literal \`${name}\``);
    return BigInt(m[1]);
}

const MIRRORED: Record<string, string> = {
    ITEM_MIN_STORAGE:          SOURCES.item,
    RECORD_RENT_RESERVE:       SOURCES.item,
    ITEM_FULL_RENT:            SOURCES.item,
    // R25-4 DELETED `MINT_VALUE`, and this census is where that surfaced in the
    // suite rather than in a comment: `tolkConst` throws BY NAME when a constant
    // it is asked to mirror stops existing, so removing the entry is a deliberate
    // act with a diff, exactly like changing a value would be. The adopt leg now
    // forwards `MINT_VALUE_FUNDED` like every issuance, so there is one mint value
    // and one mirror. `ADOPT_ITEM_MIN_VALUE` in wrappers/EmojiRegistrarV4.ts is
    // derived from it (+ PUSH_TERM_GAS) and is pinned against the chain's own
    // refusal point in audit/round25/R25A_rent_coupling.spec.ts.
    MINT_VALUE_FUNDED:         SOURCES.registrar,
    MINT_HOP_GAS:              SOURCES.registrar,
    ADMIN_COMPUTE_BUDGET:      SOURCES.registrar,
    REGISTER_COMPUTE_PER_BYTE: SOURCES.registrar,
    // R23. THE CENSUS DID NOT LIST THE TRANSFER-FLOOR AND PER-OP CONSTANTS, AND
    // THAT IS EXACTLY WHERE THE NEXT STALE MIRROR WAS.
    //
    // `NOTIFY_MAX` was mirrored as `GRAM('0.39')` in tests/R7NftConformance.spec.ts
    // and went stale the moment R23 took the contract to 0.05. `nanotonLiteral`
    // already understood the `GRAM('...')` form, and the declaration matched the
    // regex — the only reason nothing fired is that the name was not in this map.
    // A census is only as good as its enumeration, so the enumeration is now the
    // whole set of funding constants R23 measured, not the six R22 happened to be
    // holding at the time.
    NOTIFY_VALUE:              SOURCES.item,
    NOTIFY_MAX:                SOURCES.item,
    MIN_TRANSFER_GAS:          SOURCES.item,
    SYNC_VALUE:                SOURCES.registrar,
    PUSH_TERM_GAS:             SOURCES.registrar,
    COMMIT_MIN_VALUE:          SOURCES.registrar,
    SWEEP_BOUNTY:              SOURCES.registrar,
    AUCTION_SETTLE_VALUE:      SOURCES.registrar,
    AUCTION_OPS_RESERVE:       SOURCES.registrar,
    MIN_STORAGE:               SOURCES.registrar,
};

/**
 * Every .ts under the two trees `npm run ci` executes.
 *
 * `audit/round8*` is excluded because it is archived evidence against
 * 02D581789F2B2251 / 94C259AAB7939635 / CE3DE1F68A52A34A — three generations of
 * contract ago, quarantined wholesale, and its constants are supposed to be the
 * old ones. Everything else is in scope, quarantined or not: a quarantined file
 * is out of the RUN, not out of the repo, and it gets un-quarantined by someone
 * who needs its numbers to be current.
 */
function gatedSources(): string[] {
    const out: string[] = [];
    for (const root of ['tests', 'audit']) {
        for (const rel of readdirSync(root, { recursive: true, encoding: 'utf-8' })) {
            const p = `${root}/${rel}`;
            if (p.endsWith('.ts') && !p.startsWith('audit/round8')) out.push(p);
        }
    }
    return out;
}

/** The nanoton literals a test actually writes. Anything else is not a mirror. */
function nanotonLiteral(expr: string): bigint | null {
    const t = expr.trim();
    const digits = /^(\d[\d_]*)n?$/.exec(t);
    if (digits) return BigInt(digits[1].replace(/_/g, ''));
    const gram = /^(?:GRAM|toNano)\(\s*'([\d.]+)'\s*\)$/.exec(t);
    if (gram) return BigInt(Math.round(parseFloat(gram[1]) * 1e9));
    return null;   // computed, imported, or derived — not a copy of the literal
}

describe('R10-9 mirrored value constants match the contract', () => {
    const files = gatedSources();

    // The census must be loud, for the same reason R10-0 exists: a differential
    // over an empty corpus agrees with anything. If the walker stops finding the
    // trees, this fails before the assertion below can pass vacuously.
    it('the walker sees both gated trees', () => {
        expect(files.some((f) => f.startsWith('tests/')), 'no tests/ sources').toBe(true);
        expect(files.some((f) => f.startsWith('audit/')), 'no audit/ sources').toBe(true);
        expect(files.length).toBeGreaterThan(100);
    });

    it('every literal mirror in tests/ and audit/ equals the contract constant', () => {
        const truth = new Map<string, bigint>();
        for (const [name, file] of Object.entries(MIRRORED)) truth.set(name, tolkConst(file, name));

        const stale: string[] = [];
        let examined = 0;
        for (const f of files) {
            const src = readFileSync(f, 'utf-8');
            for (const [name, want] of truth) {
                // A DECLARATION, at the start of a line — so prose in a comment
                // that quotes `const NAME = ...` is not mistaken for one.
                const re = new RegExp(
                    `^[ \\t]*(?:export\\s+)?const\\s+${name}\\s*(?::\\s*\\w+\\s*)?=\\s*([^;\\n]+)`, 'gm');
                let m: RegExpExecArray | null;
                while ((m = re.exec(src))) {
                    const got = nanotonLiteral(m[1]);
                    if (got === null) continue;
                    examined++;
                    if (got !== want) {
                        stale.push(`${f}:${src.slice(0, m.index).split('\n').length}  `
                            + `${name} = ${got} but contracts/${MIRRORED[name]} says ${want}`);
                    }
                }
            }
        }
        expect(examined, 'no value mirrors found at all — has the matcher rotted?')
            .toBeGreaterThan(0);
        expect(stale, `${stale.length} STALE constant mirror(s):\n  ${stale.join('\n  ')}`)
            .toEqual([]);
    });
});

// ---------------------------------------------------------------------------
// 7. MIRRORED **CHAIN** CONSTANTS
// ---------------------------------------------------------------------------

/**
 * R23. R10-9 GUARDS MIRRORS OF *CONTRACT* CONSTANTS. NOTHING GUARDED MIRRORS OF
 * *CHAIN* CONSTANTS, AND THOSE ARE THE ONES THAT WENT STALE FOR FOUR MONTHS.
 *
 * R10-9's census above compares every literal copy of `ITEM_FULL_RENT`,
 * `MINT_HOP_GAS` and friends against the `.tolk` source that compiles them. It
 * cannot see the OTHER kind of mirror: a number this repo copied out of the
 * BLOCKCHAIN's config dictionary. Those are worse, for three reasons.
 *
 *   1. There is no local source of truth to differential against. A contract
 *      constant has a `.tolk` line; `gas_price` has a validator vote.
 *   2. They change WITHOUT A COMMIT. Basechain gas and forward fees were cut
 *      exactly 6x on 2026-04-29 and this repository did not have to do anything
 *      to become wrong — it just was, from that morning.
 *   3. They were copied by hand into eleven files, each announcing itself as "a
 *      verbatim copy of" the previous one, all under the name `mainnetFees()`.
 *      Eleven identical wrong answers read like corroboration.
 *
 * Measured cost of the gap: every audit round from R16 to R22 reported its
 * figures "at mainnet fees" on a schedule six times more expensive than the real
 * one. The direction was safe — over-funded, never under-funded — but four
 * months of "measured at mainnet" meant measured somewhere else.
 *
 * THREE THINGS ARE CHECKED HERE, AND THEY FAIL FOR DIFFERENT REASONS.
 *
 *   R10-10a  no chain-fee literal is re-typed anywhere in tests/ or audit/.
 *            Fails when somebody adds a twelfth copy.
 *   R10-10b  nobody but the module rewrites params 21/24/25. Fails when somebody
 *            adds a twelfth copy spelled differently (`400n * 65536n`), which
 *            10a's literal match would miss.
 *   R10-10c  the module's own numbers still equal the base64 recorded in
 *            docs/config-baseline.txt, the sandbox zerostate still equals the
 *            live row, and the legacy row is still exactly 6x. Fails when the
 *            CHAIN moved — which is the failure this whole section exists for.
 *
 * IF 10c GOES RED THE CHAIN IS THE TRUTH. Re-run
 * `node scripts/config-snapshot.mjs > docs/config-baseline.txt`, update
 * `MAINNET_LIVE`, and then re-derive every constant that was sized against it
 * before deciding the suite is fine. Do not relax the check.
 */
/**
 * The banned values are DERIVED FROM THE MODULE, not re-typed here — otherwise
 * this guard would be the thirteenth copy of the numbers it exists to forbid.
 * (Written the other way first, it failed on itself, which is the check working.)
 * Adding a schedule to tests/_chainfees.ts therefore extends the ban list for
 * free.
 *
 * Two deliberate omissions, both because the value is not distinctive enough to
 * ban without false positives, and both harmless because R10-10b catches the
 * only thing that could reintroduce them:
 *   - MASTERCHAIN_FWD.lump (10,000,000) — also 0.01 GRAM, which audit/round9-bid
 *     compares BID_REFUND_DUST against.
 *   - the whole MYLOCALTON_MEASURED row — its lump is 1,000,000 and its bit/cell
 *     are 2.5x the legacy row, none of them distinctive.
 */
/**
 * Blank out `//` and block comments, PRESERVING NEWLINES so reported line
 * numbers still point at the offending line. Not a parser: string literals
 * containing `//` would be over-stripped, which for this guard's purposes is a
 * false NEGATIVE on a URL, never a false positive on a fee mirror.
 */
function stripComments(src: string): string {
    return src
        .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
        .replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length));
}

const CHAIN_FEE_LITERALS = new Map<bigint, string>(
    [...[CF.MAINNET_LIVE, CF.MAINNET_LEGACY_6X].flatMap((s) => [
        [s.gas.flatGasPrice, `${s.name} flat_gas_price`] as const,
        [s.gas.gasPrice, `${s.name} gas_price (nanoton/gas << 16)`] as const,
        [s.fwd.lump, `${s.name} lump_price`] as const,
        [s.fwd.bit, `${s.name} bit_price (<< 16)`] as const,
        [s.fwd.cell, `${s.name} cell_price (<< 16)`] as const,
        // R23b: and the DERIVED one. `max_tx_gas_price` is gas_limit x gas_price,
        // so it is a chain constant twice over, and it is the one TEP-62 §1.3 is
        // written in terms of. T1 and W3 both carried it as a literal for the
        // pessimistic row while running on the live row — a 0.333 GRAM too
        // lenient conformance floor that no other check could see, because the
        // number never appears in ConfigParam 21 and so was not in this list.
        [CF.maxTxGasPrice(s), `${s.name} max_tx_gas_price (gas_limit x gas_price)`] as const,
    ]),
    [CF.MASTERCHAIN_FWD.bit, 'masterchain (param 24) bit_price'] as const,
    [CF.MASTERCHAIN_FWD.cell, 'masterchain (param 24) cell_price'] as const]);

/** The one file allowed to hold these numbers. */
const CHAIN_FEE_MODULE = 'tests/_chainfees.ts';

describe('R10-10 chain-config mirrors have exactly one home', () => {
    const files = gatedSources().filter((f) => f !== CHAIN_FEE_MODULE);

    it('the walker sees both gated trees', () => {
        expect(files.some((f) => f.startsWith('tests/'))).toBe(true);
        expect(files.some((f) => f.startsWith('audit/'))).toBe(true);
        expect(files.length).toBeGreaterThan(100);
    });

    it('R10-10a no chain-fee literal is re-typed outside tests/_chainfees.ts', () => {
        // BigInt literals only. `40000` and `400000` are ordinary numbers in
        // other contexts (a loop bound, a clock advance, a nanoton amount that
        // is not a fee); a `…n` suffix on one of these exact values in a test is
        // a fee mirror every time, and was in all 37 pre-R23 cases.
        const found: string[] = [];
        for (const f of files) {
            // R23b: COMMENTS ARE STRIPPED FIRST. A fee literal quoted in prose —
            // "this line used to read `400000000n`" — is documentation of a fixed
            // bug, not a live mirror, and banning it would make the history
            // unwriteable. Only code is scanned. (Stripping cannot hide a real
            // mirror: it removes comment text, never executable text.)
            const src = stripComments(readFileSync(f, 'utf-8'));
            const re = /(?:^|[^\w.$])(\d[\d_]*)n\b/g;
            let m: RegExpExecArray | null;
            while ((m = re.exec(src))) {
                const v = BigInt(m[1].replace(/_/g, ''));
                const what = CHAIN_FEE_LITERALS.get(v);
                if (!what) continue;
                found.push(`${f}:${src.slice(0, m.index).split('\n').length}  ${v}n — ${what}`);
            }
        }
        expect(found, `${found.length} re-typed chain-fee literal(s). These are ConfigParam values, `
            + `not ours: import them from ${CHAIN_FEE_MODULE} (MAINNET_LIVE / MAINNET_LEGACY_6X / `
            + `MASTERCHAIN_FWD) so the next config vote is a diff instead of an invisible assumption.`)
            .toEqual([]);
    });

    it('R10-10b only tests/_chainfees.ts rewrites ConfigParam 21 / 24 / 25', () => {
        // The literal census above cannot see `400n * 65536n`, and the eleven
        // copies it replaced were byte-identical FUNCTIONS, not just numbers. So
        // the structural half: the write itself has one home. Anything that needs
        // a schedule the module does not ship should ADD IT THERE, with its
        // provenance, rather than open-coding a twelfth patch.
        const offenders: string[] = [];
        for (const f of files) {
            const src = readFileSync(f, 'utf-8');
            const re = /^[^\n/]*\.set\(\s*(21|24|25)\s*,/gm;
            let m: RegExpExecArray | null;
            while ((m = re.exec(src))) {
                offenders.push(`${f}:${src.slice(0, m.index).split('\n').length}  writes ConfigParam ${m[1]}`);
            }
        }
        expect(offenders, `${offenders.length} local fee-schedule patch(es). Use `
            + `applyFeeSchedule/legacyFees/liveFees from ${CHAIN_FEE_MODULE}.`)
            .toEqual([]);
    });

    /**
     * R23b. THE THIRD SHAPE: nanoton-per-gas as a bare multiplier or divisor.
     *
     * 10a bans the ConfigParam values and 10b bans re-patching the config, but
     * neither could see the idiom that was actually most common — pricing gas by
     * hand at the call site:
     *
     *     g(BigInt(t.gasUsed) * 400n)              what this gas COST
     *     expect(gas).toBeLessThan(Number(v) / 400)  what a budget BUYS
     *
     * `400` is nanoton-per-gas, i.e. `gas_price >> 16`, so it is a chain constant
     * with the scaling divided out — and being a plain small integer it appears
     * in none of the ban lists. Thirteen sites carried it, spread over five
     * files, and two were live assertions: the second form above sets a test's
     * PASS boundary from a price that changed under it in April.
     *
     * Both are now `gasCost(row, gas)` / `gasBudget(row, value)` from the module,
     * which are exact against the literals on the legacy row (its flat tranche is
     * exactly 100 gas x 400 nanoton) — so nothing measured moved, only where the
     * price comes from.
     */
    it('R10-10e nanoton-per-gas is never spelled as a bare multiplier or divisor', () => {
        // MYLOCALTON_MEASURED is deliberately NOT in this list. Its price is
        // 1,000 nanoton/gas, and `* 1000` / `/ 1000` is the single most common
        // unit conversion in the suite (ms to s, mGRAM, basis points) — banning
        // it produced 14 false positives and zero true ones. The localnet row is
        // only ever installed through `localnetFees`, which R10-10b already
        // guards, so nothing is lost.
        const perGas = [CF.MAINNET_LIVE, CF.MAINNET_LEGACY_6X].map((s) => CF.nanotonPerGas(s));
        // 66.6667 is written to varying precision at call sites; match the
        // integer part plus any decimals rather than an exact float.
        const alt = perGas.map((v) => (Number.isInteger(v)
            ? `${v}(?![\\d.])` : `${Math.trunc(v)}\\.6+7?`)).join('|');
        const re = new RegExp(String.raw`[*/]\s*(?:${alt})n?\b`, 'g');
        const offenders: string[] = [];
        for (const f of files) {
            const src = stripComments(readFileSync(f, 'utf-8'));
            let m: RegExpExecArray | null;
            while ((m = re.exec(src))) {
                const line = src.slice(0, m.index).split('\n').length;
                offenders.push(`${f}:${line}  ${m[0].trim()}`);
            }
        }
        expect(offenders, `${offenders.length} hand-priced gas expression(s). `
            + `nanoton-per-gas is ConfigParam 21's gas_price >> 16, not a constant of this `
            + `project: use gasCost(row, gas) / gasBudget(row, value) from ${CHAIN_FEE_MODULE}.`)
            .toEqual([]);
    });

    it('R10-10c the module still agrees with the recorded mainnet baseline', () => {
        const drift = CF.baselineMismatches();
        console.log(`\n  docs/config-baseline.txt vs MAINNET_LIVE: `
            + `${drift.length === 0 ? 'IDENTICAL' : drift.map((d) => d.field).join(', ')}`);
        expect(drift, `docs/config-baseline.txt and MAINNET_LIVE disagree:\n  `
            + drift.map((d) => `${d.field}: baseline ${d.got}, module ${d.want}`).join('\n  ')
            + `\nTHE CHAIN IS THE TRUTH. If the baseline was just refreshed, update MAINNET_LIVE `
            + `and re-derive every constant sized against it (docs/WAITING_PERIOD_PLAN.md).`)
            .toEqual([]);
    });

    it('R10-10c the legacy row is still exactly 6x the live one', () => {
        // The 2026-04-29 cut was a clean division by six; TON rounded the stored
        // integers (400,000/6 = 66,666.67 -> 66,667), so the tolerance is one
        // unit of the stored value rather than a percentage. If a FUTURE cut is
        // not 6x, this is the line that says so out loud instead of leaving
        // "6x cheaper" in thirty comments that have quietly stopped being true.
        for (const { field, ratio } of CF.legacyOverLive()) {
            console.log(`  legacy/live ${field.padEnd(16)} ${ratio.toFixed(6)}x`);
            expect(Math.abs(ratio - 6), `${field} is ${ratio}x, not 6x`).toBeLessThan(0.001);
        }
    });
});

/**
 * R23. THE SANDBOX ZEROSTATE **IS** THE LIVE MAINNET ROW, AND THAT IS LOAD-BEARING.
 *
 * Params 21 and 25 out of a bare `Blockchain.create()` serialise to the same
 * base64 as the two BOCs fetched from mainnet on 2026-08-13. That is what makes
 * every unpatched spec in this repo a live-mainnet measurement — roughly 90% of
 * the suite — and it is the reason the four-month-old mislabelling cost nothing
 * but confusion. It is also an assumption about a DEPENDENCY: @ton/sandbox can
 * change its zerostate in a patch release, and if it does, "unpatched = live"
 * silently stops being true and every cost figure in the repo drifts.
 *
 * This is a sandbox test rather than a static one, so it lives at the end of the
 * file; it costs ~200 ms and is the only thing standing between a `npm update`
 * and the same class of finding a third time.
 */
describe('R10-10d the sandbox zerostate is the live mainnet fee schedule', () => {
    it('params 21 and 25 out of Blockchain.create() equal MAINNET_LIVE', async () => {
        const { Blockchain } = await import('@ton/sandbox');
        const bc = await Blockchain.create();
        const drift = CF.scheduleMismatches(bc, CF.MAINNET_LIVE);
        const gas = CF.readGasPrices(bc, 21), fwd = CF.readFwdPrices(bc, 25);
        console.log(`\n  @ton/sandbox zerostate: gas_price ${gas.gasPrice} `
            + `(${(Number(gas.gasPrice) / 65536).toFixed(4)} nanoton/gas), `
            + `lump ${fwd.lump}, bit ${fwd.bit}, cell ${fwd.cell}`);
        console.log(`  mainnet 2026-08-13    : gas_price ${CF.MAINNET_LIVE.gas.gasPrice}, `
            + `lump ${CF.MAINNET_LIVE.fwd.lump}, bit ${CF.MAINNET_LIVE.fwd.bit}, `
            + `cell ${CF.MAINNET_LIVE.fwd.cell}`);
        expect(drift, `@ton/sandbox no longer ships the live mainnet fee row:\n  `
            + drift.map((d) => `${d.field}: sandbox ${d.got}, mainnet ${d.want}`).join('\n  ')
            + `\nEVERY UNPATCHED SPEC IN THIS REPO JUST STOPPED BEING A MAINNET MEASUREMENT. `
            + `Either pin the dependency or make the affected specs call liveFees() explicitly.`)
            .toEqual([]);
    });

    // R23b: MASTERCHAIN_FWD (param 24) claimed to be "the sandbox default and
    // mainnet, so applyMasterchainFwd is a no-op that exists to say so out loud".
    // Nothing checked it. An unchecked claim about a chain constant is the exact
    // shape of the four-month finding, so it is checked now — and it matters
    // because `applyMasterchainFwd` WRITES these values: if they ever stopped
    // matching, the helper would silently corrupt param 24 instead of no-opping.
    it('MASTERCHAIN_FWD equals ConfigParam 24 — applyMasterchainFwd really is a no-op', async () => {
        const { Blockchain } = await import('@ton/sandbox');
        const bc = await Blockchain.create();
        const before = CF.readFwdPrices(bc, 24);
        expect(before).toEqual(CF.MASTERCHAIN_FWD);
        CF.applyMasterchainFwd(bc);
        expect(CF.readFwdPrices(bc, 24), 'applyMasterchainFwd changed param 24, so it is not '
            + 'the no-op tests/_chainfees.ts says it is').toEqual(before);
        console.log(`\n  param 24 lump ${before.lump} bit ${before.bit} cell ${before.cell} `
            + `— unchanged by the 2026-04-29 basechain cut, as documented`);
    });

    // R23: and the two installers do what they say. A patch that silently failed
    // (a config shape change, a swallowed throw) would leave every "at the
    // pessimistic row" claim in audit/ measured at the live row instead — which
    // is precisely the failure this whole section is about, in the other
    // direction and even harder to see.
    it('legacyFees() and liveFees() install exactly what they name', async () => {
        const { Blockchain } = await import('@ton/sandbox');
        const bc = await Blockchain.create();
        CF.legacyFees(bc);
        expect(CF.scheduleMismatches(bc, CF.MAINNET_LEGACY_6X)).toEqual([]);
        CF.liveFees(bc);
        expect(CF.scheduleMismatches(bc, CF.MAINNET_LIVE)).toEqual([]);
        // and the limits are carried through untouched — this changes what things
        // COST, never what is allowed (gas_limit, block_gas_limit, freeze_due).
        const p21 = CF.configDict(bc).get(21)!.beginParse();
        p21.loadUint(8); p21.loadUintBig(64); p21.loadUintBig(64); p21.loadUint(8); p21.loadUintBig(64);
        const [gasLimit, , , blockGasLimit, freezeDue, deleteDue] =
            [p21.loadUintBig(64), p21.loadUintBig(64), p21.loadUintBig(64),
             p21.loadUintBig(64), p21.loadUintBig(64), p21.loadUintBig(64)];
        console.log(`  limits after two patches: gas_limit ${gasLimit} block_gas_limit ${blockGasLimit} `
            + `freeze_due ${freezeDue} delete_due ${deleteDue}`);
        expect(gasLimit).toBe(1000000n);
        expect(blockGasLimit).toBe(10000000n);
        expect(freezeDue).toBe(100000000n);
        expect(deleteDue).toBe(1000000000n);
    });
});
