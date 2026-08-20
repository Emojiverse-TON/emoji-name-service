// D — negative controls against PATCHED builds compiled OUTSIDE the repo tree.
//
//   /tmp/r17patch/build-patched.mjs   (copies contracts/ to /tmp, patches, compiles)
//   run it once before this file:  node /tmp/r17patch/build-patched.mjs
//
// ###########################################################################
// R21-I3 · THIS FILE IS NOW EXPLICITLY SKIPPED, WITH A PRINTED REASON.
//
// It read four BOCs out of /tmp/r17patch/build, a round-17 scratch tree. On a
// fresh runner that directory does not exist and `beforeAll` threw
// "run `node /tmp/r17patch/build-patched.mjs` first" — nine tests red for a
// reason that has nothing to do with the contracts. Nothing in CI ran audit/**,
// so that was never seen.
//
// Unlike the round-17 bounce probes (whose sources were tiny and are now vendored
// under audit/round17/bounce/helpers/), this one CANNOT be made self-sufficient:
// the patched tree is built by textual anchor replacement against contracts/, and
// TWO OF THE THREE ANCHORS NO LONGER EXIST on the R21 tree —
//   * `reserveGramsOnBalance(ITEM_MIN_STORAGE, RESERVE_MODE_AT_MOST)` followed by
//     `val excess = createMessage({` : gone
//   * the registrar's "abort refund must be affordable in full" clamp : replaced
//     by R17-13's `assert(spareS >= auc.highBid) throw ERR_ABORT_REFUND_SHORT`
// so the negative control is against a build the current source cannot produce.
// Regenerating it would mean re-deriving both patches for R21 semantics, which is
// new negative-control work, not a repair.
//
// What survives unconditionally is the SHIPPED half of each control — asserted in
// the first describe below on every run, present scratch tree or not. The same
// pattern audit/round19/conformance/T3b_change_dns_record_prototype.spec.ts uses.
// ###########################################################################
//
// Patch 1 (item)      reserve becomes RESERVE_MODE_EXACT_AMOUNT and moves FIRST,
//                     ahead of both PAY_FEES_SEPARATELY sends in AskTransfer.
// Patch 2 (registrar) the policy-abort refund asserts it can pay in full (471)
//                     instead of silently paying part of the bid.
//
// Repo contracts are untouched; the patched item/registrar hashes differ, the
// collection and resolver hashes are byte-identical, which is the proof the
// patches are surgical.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell, contractAddress, toNano } from '@ton/core';
import { Blockchain, internal } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import { existsSync, readFileSync } from 'fs';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    setAttestationClock, signAttestationV2, commitBody, commitmentHash, revealBody,
    setNftCollectionBody, startAuctionBody, placeBidBody, settleAuctionBody,
    setNormalizationPolicyBody, ATT_PURPOSE,
} from '../../../wrappers/EmojiRegistrarV4';
import { collectionStorageCell, itemAddress, offchainContentCell, uriPrefixCell,
         transferBody , announceMinterBody } from '../../../wrappers/EmojiNft';
import { resolverStorageCell } from '../../../wrappers/EmojiResolverV2';
import { regNameHash, uriSuffixCell, sigUntil, attest, registerOps, exitOrRefusal } from '../../../tests/_fixture';
import { legacyFees, phases, received, bal, setBal, getInt, g } from './_sm';

const P = process.env.R17PATCH_BUILD || '/tmp/r17patch/build';
const pcode = (n: string) => Cell.fromBase64(readFileSync(`${P}/${n}.boc.b64`, 'utf-8'));
// R21-I3: OPT-IN, not merely present. A leftover round-17 tree on the machine is
// worse than none: measured on this one, the patched registrar predates
// `registerOpsBudget` entirely, so tests/_fixture's registerOps() dies with
// exit 9 in beforeAll. The A/B rows only run when someone deliberately points
// R17PATCH_BUILD at a tree they have just rebuilt for THIS source.
const PATCHED_PRESENT = !!process.env.R17PATCH_BUILD
    && ['emoji_nft_item', 'emoji_registrar_v4', 'emoji_nft_collection',
        'emoji_resolver_v2'].every((n) => existsSync(`${P}/${n}.boc.b64`));

const ITEM_MIN_STORAGE = toNano('0.05');

function payload(cells: number): Cell {
    let c = beginCell().storeUint(0xdeadbeef, 32).endCell();
    for (let i = 1; i < cells; i++) {
        const b = beginCell();
        for (let k = 0; k < 15; k++) b.storeUint(0xffffffffffffffffn, 64);
        b.storeUint(0x7fffffffffffffn, 55);
        b.storeRef(c);
        c = b.endCell();
    }
    return c;
}

async function patchedStack() {
    const bc = await Blockchain.create();
    bc.now = 1800000000;
    setAttestationClock(bc);
    const admin = await bc.treasury('admin');
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));
    const REG = pcode('emoji_registrar_v4'), COL = pcode('emoji_nft_collection'),
          ITEM = pcode('emoji_nft_item'), RES = pcode('emoji_resolver_v2');
    const regStorage0 = registrarV2StorageCell({
        admin: admin.address,
        config: { feeDestination: admin.address, signerPublicKey: signer.publicKey,
                  nftCollection: null, prices: DEFAULT_PRICES,
                  commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
                  referralBps: 500, partners: [] },
        resolvers: [],
    });
    const registrar = contractAddress(0, { code: REG, data: regStorage0 });
    const colStorage = collectionStorageCell({
        admin: admin.address, minter: registrar, itemCode: ITEM,
        collectionContent: offchainContentCell('https://emojiverse.example/collection.json'),
        commonContent: uriPrefixCell('https://emojiverse.example/item/'),
        royalty: { numerator: 5, denominator: 100, destination: admin.address },
    });
    const collection = contractAddress(0, { code: COL, data: colStorage });
    const resStorage = resolverStorageCell({ admin: admin.address, registrar });
    const resolver = contractAddress(0, { code: RES, data: resStorage });
    await bc.sendMessage(internal({ from: admin.address, to: registrar, value: toNano('50'),
        body: beginCell().endCell(), stateInit: { code: REG, data: regStorage0 } }));
    await bc.sendMessage(internal({ from: admin.address, to: collection, value: toNano('5'),
        body: beginCell().endCell(), stateInit: { code: COL, data: colStorage } }));
    await bc.sendMessage(internal({ from: admin.address, to: resolver, value: toNano('5'),
        body: beginCell().endCell(), stateInit: { code: RES, data: resStorage } }));
    legacyFees(bc);
    await admin.send({ to: registrar, value: toNano('0.2'), body: setNftCollectionBody(collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await admin.send({ to: collection, value: toNano('0.2'), body: announceMinterBody() });
    return { bc, admin, signer, registrar, collection, resolver,
             itemAddr: (h: bigint) => itemAddress(ITEM, h, collection) };
}

let S: any, SNAP: any, ITEM: Address, OWNER: any;
const NAME = '\u{1F680}\u{1F319}';
const NH = regNameHash(NAME);

// R21-I3: the half of D that needs no scratch tree. This runs on every runner and
// pins the SHIPPED behaviour the patched builds were the negative control for, so
// the file is never silently absent from the gate.
describe('D · what the patched negative controls were contrasting with (always runs)', () => {
    it('D.skip-reason — the patched tree, and whether it is present', () => {
        const item = readFileSync(new URL('../../../contracts/emoji_nft_item.tolk', import.meta.url), 'utf-8');
        const reg = readFileSync(new URL('../../../contracts/emoji_registrar_v4.tolk', import.meta.url), 'utf-8');
        // eslint-disable-next-line no-console
        console.log(`\n  patched build tree: ${PATCHED_PRESENT ? `OPTED IN at ${P}` : 'not opted in (R17PATCH_BUILD unset)'}`);
        if (!PATCHED_PRESENT) {
            // eslint-disable-next-line no-console
            console.log('  the A/B rows below are SKIPPED, deliberately. They cannot be regenerated');
            console.log('  on this tree: 2 of the 3 patch anchors in build-patched.mjs no longer');
            console.log('  exist (the item AT_MOST reserve block, and the registrar clamp R17-13');
            console.log('  replaced), and a leftover pre-R18 patched build fails in beforeAll on a');
            console.log('  get-method the fixture needs. Set R17PATCH_BUILD to a freshly rebuilt tree.');
        }
        // BOTH PATCHES HAVE SINCE BEEN ADOPTED, which is the real reason the A/B
        // tree is obsolete — and is worth pinning, because it is the outcome the
        // negative controls were arguing about.
        //
        // Patch 1 proposed making the item's reserve EXACT instead of AT_MOST.
        // The shipped item now reserves EXACT (with BOUNCE_ON_ACTION_FAIL), from
        // one and only one call site.
        const reserves = [...item.matchAll(/reserveGramsOnBalance\(/g)].length;
        // eslint-disable-next-line no-console
        console.log(`  item reserve sites: ${reserves}; mode: `
            + `${/RESERVE_MODE_EXACT_AMOUNT \| RESERVE_MODE_BOUNCE_ON_ACTION_FAIL/.test(item)
                ? 'EXACT|BOUNCE_ON_ACTION_FAIL (patch 1 adopted)' : 'OTHER'}`);
        expect(reserves, 'the item reserves in exactly one place').toBe(1);
        expect(item).toMatch(/reserveGramsOnBalance\(keep as coins,\s*RESERVE_MODE_EXACT_AMOUNT \| RESERVE_MODE_BOUNCE_ON_ACTION_FAIL\)/);

        // Patch 2 proposed asserting the abort refund is affordable in full (471).
        // R17-13 shipped exactly that, as 469.
        expect(reg).toContain('ERR_ABORT_REFUND_SHORT');
        expect(reg).toContain('assert(spareS >= (auc.highBid as int)) throw ERR_ABORT_REFUND_SHORT;');
        expect(reg).not.toContain('RESERVE_MODE_EXACT_AMOUNT | RESERVE_MODE_BOUNCE_ON_ACTION_FAIL, 0');
    });
});

beforeAll(async () => {
    if (!PATCHED_PRESENT) return;
    const s = await patchedStack();
    const buyer = await s.bc.treasury('buyer', { balance: toNano('5000000') });
    const ct = uriSuffixCell(NAME);
    await buyer.send({ to: s.registrar, value: toNano('0.05'),
        body: commitBody(commitmentHash(NH, 1n, buyer.address)) });
    s.bc.now! += 120;
    const ops = await registerOps(s.bc, s.registrar, NAME);
    const r = await buyer.send({ to: s.registrar, value: DEFAULT_PRICES.p2 + ops,
        body: revealBody({ nameHash: NH, salt: 1n, emojiCount: 2, numYears: 1,
            newOwner: buyer.address, name: NAME, content: ct,
            signature: attest(NH, 2, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) });
    expect(exitOrRefusal(r, s.registrar), 'patched registration still works').toBe(0);
    ITEM = s.itemAddr(NH); OWNER = buyer; S = s; SNAP = s.bc.snapshot();
}, 600000);

describe.runIf(PATCHED_PRESENT)('D · negative controls on patched builds', () => {
    it('D.0 the patch is surgical — collection and resolver hashes unchanged', () => {
        const repo = (n: string) => Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8')).hash().toString('hex');
        const pat = (n: string) => pcode(n).hash().toString('hex');
        for (const n of ['emoji_nft_collection', 'emoji_resolver_v2']) {
            console.log(`  ${n.padEnd(24)} repo ${repo(n).slice(0, 16)}  patched ${pat(n).slice(0, 16)}`);
            expect(pat(n)).toBe(repo(n));
        }
        for (const n of ['emoji_nft_item', 'emoji_registrar_v4']) {
            console.log(`  ${n.padEnd(24)} repo ${repo(n).slice(0, 16)}  patched ${pat(n).slice(0, 16)}  (CHANGED)`);
            expect(pat(n)).not.toBe(repo(n));
        }
    });

    it('D.1 R16-4 fix: EXACT + FIRST holds the floor at every payload size', async () => {
        console.log(`\n[D.1] patched item, transfer value pinned at 0.211 (the contract's own minimum)`);
        for (const n of [1, 64, 128, 150, 170, 200, 240, 255]) {
            await S.bc.loadFrom(SNAP);
            const dest = await S.bc.treasury('dest', { balance: toNano('1000') });
            const r = await OWNER.send({ to: ITEM, value: toNano('0.211'),
                body: transferBody({ newOwner: dest.address, responseDestination: OWNER.address,
                    forwardTonAmount: 1n, forwardPayload: payload(n) }) });
            const ph = phases(r, ITEM);
            const after = await bal(S.bc, ITEM);
            const nd = await S.bc.runGetMethod(ITEM, 'get_nft_data');
            const sr = nd.stackReader; sr.readBigNumber(); sr.readBigNumber(); sr.readCell();
            const moved = sr.readAddressOpt()?.toString() === dest.address.toString();
            console.log(`  ${String(n).padStart(4)} cells | item end ${g(after)} | excesses ${g(received(r, OWNER.address))}`
                + ` | exit=${ph.exit} aborted=${ph.aborted} actOk=${ph.actionSuccess} actCode=${ph.actionCode}`
                + ` total=${ph.totalActions} skipped=${ph.skipped} | moved: ${moved ? 'YES' : 'no'}`);
            // the invariant the repo claims and the shipped build breaks
            if (moved) expect(after).toBeGreaterThanOrEqual(ITEM_MIN_STORAGE);
        }
    });

    it('D.2 R17-1 fix: the policy-abort refund refuses to under-pay', async () => {
        await S.bc.loadFrom(SNAP);
        const LOT = '\u{1F383}'; const LH = regNameHash(LOT);
        await S.admin.send({ to: S.registrar, value: toNano('0.3'), body: startAuctionBody({
            nameHash: LH, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: 86400,
            name: LOT, content: uriSuffixCell(LOT),
            signature: signAttestationV2(LH, 1, uriSuffixCell(LOT), S.signer.secretKey,
                sigUntil(S.bc), S.registrar, S.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        const w = await S.bc.treasury('winner2', { balance: toNano('500000') });
        await w.send({ to: S.registrar, value: toNano('150'), body: placeBidBody(LH) });
        S.bc.now! += 86410;
        const snapL = S.bc.snapshot();
        console.log(`\n[D.2] patched registrar, 150 GRAM bid, policy rolled, balance forced down`);
        for (const inject of [null, toNano('150.05'), toNano('100'), toNano('10'), toNano('1')]) {
            await S.bc.loadFrom(snapL);
            await S.admin.send({ to: S.registrar, value: toNano('0.05'),
                body: setNormalizationPolicyBody(0xC0FFEEn) });
            if (inject !== null) await setBal(S.bc, S.registrar, inject);
            const settler = await S.bc.treasury('settler2', { balance: toNano('100') });
            const r = await settler.send({ to: S.registrar, value: toNano('0.05'),
                body: settleAuctionBody(LH), bounce: true });
            const ph = phases(r, S.registrar);
            const back = received(r, w.address);
            const still = await getInt(S.bc, S.registrar, 'hasAuction', [LH]);
            console.log(`  balance=${inject === null ? 'natural' : g(inject)} | exit=${ph.exit}`
                + ` aborted=${ph.aborted} actOk=${ph.actionSuccess} total=${ph.totalActions} skipped=${ph.skipped}`
                + ` | winner got ${g(back)} | lot survives=${still === -1n}`
                + ` | escrow ${g(await getInt(S.bc, S.registrar, 'totalEscrowedBids'))}`);
            // either paid in full, or refused with the lot (and the escrow) intact
            expect(back === toNano('150') || (back === 0n && still === -1n)).toBe(true);
        }
    });

    it('D.3 over-fix control: the patched build still settles and still registers normally', async () => {
        await S.bc.loadFrom(SNAP);
        const LOT = '\u{1F31F}'; const LH = regNameHash(LOT);
        await S.admin.send({ to: S.registrar, value: toNano('0.3'), body: startAuctionBody({
            nameHash: LH, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: 86400,
            name: LOT, content: uriSuffixCell(LOT),
            signature: signAttestationV2(LH, 1, uriSuffixCell(LOT), S.signer.secretKey,
                sigUntil(S.bc), S.registrar, S.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        const w = await S.bc.treasury('w3', { balance: toNano('500000') });
        await w.send({ to: S.registrar, value: toNano('150'), body: placeBidBody(LH) });
        S.bc.now! += 86410;
        const settler = await S.bc.treasury('s3', { balance: toNano('100') });
        const r = await settler.send({ to: S.registrar, value: toNano('0.05'), body: settleAuctionBody(LH) });
        const ph = phases(r, S.registrar);
        console.log(`\n[D.3] healthy settle on the patched build: exit=${ph.exit} aborted=${ph.aborted}`
            + ` issued=${(await getInt(S.bc, S.registrar, 'isRegistered', [LH])) === -1n}`);
        expect(ph.exit).toBe(0);
        expect(await getInt(S.bc, S.registrar, 'isRegistered', [LH])).toBe(-1n);

        // and a plain generous transfer still pays excesses on the patched item
        await S.bc.loadFrom(SNAP);
        const dest = await S.bc.treasury('dest2', { balance: toNano('1000') });
        const t = await OWNER.send({ to: ITEM, value: toNano('1'),
            body: transferBody({ newOwner: dest.address, responseDestination: OWNER.address,
                forwardTonAmount: toNano('0.05'), forwardPayload: payload(1) }) });
        console.log(`      generous transfer on patched item: item end ${g(await bal(S.bc, ITEM))}`
            + ` excesses ${g(received(t, OWNER.address))} exit=${phases(t, ITEM).exit}`);
        expect(await bal(S.bc, ITEM)).toBe(ITEM_MIN_STORAGE);
    });
});
