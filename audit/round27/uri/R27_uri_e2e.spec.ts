/**
 * R27/URI — WILL THE NAME RENDER? The composed metadata URI, measured on chain.
 *
 * Registers real names on the R26 build, reads `get_nft_content`, decodes the
 * TEP-64 snake chain the way a marketplace does, and prints the exact URI.
 *
 * Three item classes, because they compose three different URIs:
 *   A  an ordinary registration           (Reveal -> MintFwd, bound content)
 *   B  an `AdoptItem`-repaired orphan     (content null by design)
 *   C  a collection-admin `reserved` seed (content admin-supplied, label zeroed)
 *
 * Read-only measurement. Prints; the expects pin what was measured.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell, Slice } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';

import {
    deployStack, wireCollection, registerOps, attest, sigUntil, exitOf, exitOrRefusal,
    regNameHash, uriSuffixCell, GRAM, YEAR, Stack, ITEM_CODE,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, adoptItemBody, ADOPT_ITEM_MIN_VALUE,
    setNftCollectionBody, encodeUriSuffix, decodeUriSuffix, uriSuffixBytes,
} from '../../../wrappers/EmojiRegistrarV4';
import {
    announceMinterBody, setResolverBody, mintBody, setContentBody,
    offchainContentCell, uriPrefixCell, collectionStorageCell,
} from '../../../wrappers/EmojiNft';
import { PROBE_LABEL } from '../../../scripts/preflightCore';
import { DEFAULT_COMMON_URI } from '../../../scripts/deployPlan';

const PROD_COLLECTION = 'https://api.emojiverse.xyz/collection.json';
const PROD_BASE = 'https://api.emojiverse.xyz/item/';
const log = (s: string) => console.log('  ' + s);

const NAME = '\u{1F680}\u{1F319}';              // 🚀🌙
const ORPHAN = '\u{1F41B}\u{1F41C}';            // 🐛🐜 — the pre-wire registration
const RESERVED = '\u{1F984}';                   // 🦄 — a foundation single
const ENG = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
const SCT = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}';
const TWOCELL = ENG + SCT;                      // 168 encoded bytes -> 2 cells

/** What a TEP-64 offchain reader does: 0x01 tag, then the snake chain. */
function readOffchainUri(content: Cell): { tag: number; uri: string; cells: number; bytes: number } {
    const s = content.beginParse();
    const tag = s.loadUint(8);
    const parts: Buffer[] = [];
    let cur: Slice | null = s;
    let cell: Cell | null = content;
    let cells = 0;
    while (cur) {
        cells++;
        parts.push(cur.loadBuffer(cur.remainingBits / 8));
        if (cur.remainingRefs > 0) { cell = cur.loadRef(); cur = cell.beginParse(); }
        else cur = null;
    }
    const buf = Buffer.concat(parts);
    return { tag, uri: buf.toString('utf8'), cells, bytes: buf.length };
}

/** @ton/core's own snake reader, which is what tonweb/tonapi-shaped clients use. */
function readViaStringTail(content: Cell): string {
    const s = content.beginParse();
    s.loadUint(8);
    return s.loadStringTail();
}

interface Rig extends Stack { buyer: SandboxContract<TreasuryContract>; }

async function rig(o: { wire?: boolean } = {}): Promise<Rig> {
    const s = await deployStack({ withResolver: false, fund: '50' });
    if (o.wire !== false) {
        await wireCollection(s);
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(s.collection) });
    }
    // Put the PRODUCTION base on chain so every printed URI is the real one.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'),
        body: setContentBody(offchainContentCell(PROD_COLLECTION), uriPrefixCell(PROD_BASE)) });
    return { ...s, buyer: await s.bc.treasury('r27-buyer') };
}

async function getInt(bc: Blockchain, at: Address, m: string, a: bigint[] = []) {
    const r = await bc.runGetMethod(at, m, a.map(v => ({ type: 'int', value: v } as any)));
    return r.stackReader.readBigNumber();
}

async function register(r: Rig, name: string, units: number) {
    const nameHash = regNameHash(name);
    const salt = 0xd0f1n;
    const content = uriSuffixCell(name);
    const price = await getInt(r.bc, r.registrar, 'priceRegister', [BigInt(units), 1n]);
    const ops = await registerOps(r.bc, r.registrar, name);
    await r.buyer.send({ to: r.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, r.buyer.address)) });
    r.bc.now! += 120;
    const reveal = await r.buyer.send({ to: r.registrar, value: price + ops,
        body: revealBody({
            nameHash, salt, emojiCount: units, numYears: 1, newOwner: r.buyer.address,
            name, content, sigValidUntil: sigUntil(r.bc),
            signature: attest(nameHash, units, content, r.signer.secretKey, sigUntil(r.bc),
                              r.registrar, r.buyer.address, 0n),
        }) });
    return { nameHash, item: r.itemAddr(nameHash), reveal, content };
}

/** The composed URI for an item, read the way a marketplace reads it. */
async function composedUri(r: Rig, item: Address, index: bigint) {
    const nd = await r.bc.runGetMethod(item, 'get_nft_data');
    const st = nd.stackReader;
    st.readBoolean(); st.readBigNumber(); st.readAddress(); st.readAddressOpt();
    const individual = st.readCell();
    const cc = await r.bc.runGetMethod(r.collection, 'get_nft_content',
        [{ type: 'int', value: index } as any, { type: 'cell', cell: individual } as any]);
    const composed = cc.stackReader.readCell();
    const parsed = readOffchainUri(composed);
    return { individual, composed, ...parsed, viaStringTail: readViaStringTail(composed) };
}

async function getDomain(r: Rig, item: Address): Promise<string> {
    const d = await r.bc.runGetMethod(item, 'get_domain');
    const s = d.stackReader.readCell().beginParse();
    return s.loadBuffer(s.remainingBits / 8).toString('utf8');
}

// ###########################################################################
describe('R27/URI · A — an ordinary registration', () => {
    let R: Rig; let A: Awaited<ReturnType<typeof register>>;
    beforeAll(async () => { R = await rig(); A = await register(R, NAME, 2); }, 300_000);

    it('A1 · the composed URI is the production base + the percent-encoded name', async () => {
        expect(exitOrRefusal(A.reveal, R.registrar)).toBe(0);
        const u = await composedUri(R, A.item, A.nameHash);
        log(`name           ${NAME}`);
        log(`individual     ${u.individual.bits.length} bits, ${u.individual.refs.length} refs`);
        log(`TEP-64 tag     0x${u.tag.toString(16).padStart(2, '0')}`);
        log(`snake cells    ${u.cells}   uri bytes ${u.bytes}`);
        log(`URI            ${u.uri}`);
        log(`loadStringTail ${u.viaStringTail}`);
        const url = new URL(u.uri);
        log(`pathname       ${url.pathname}`);
        log(`hash/search    ${JSON.stringify(url.hash)} / ${JSON.stringify(url.search)}`);
        log(`decoded back   ${decodeUriSuffix(url.pathname.replace('/item/', ''))}`);
        log(`get_domain     ${JSON.stringify(await getDomain(R, A.item))}`);

        expect(u.tag).toBe(0x01);
        expect(u.uri).toBe(PROD_BASE + encodeUriSuffix(NAME).toString('utf8'));
        expect(u.uri).toBe('https://api.emojiverse.xyz/item/%F0%9F%9A%80%F0%9F%8C%99');
        expect(u.viaStringTail).toBe(u.uri);
        expect(url.pathname).toBe('/item/%F0%9F%9A%80%F0%9F%8C%99');
        expect(url.hash).toBe(''); expect(url.search).toBe('');
        expect(decodeUriSuffix(url.pathname.replace('/item/', ''))).toBe(NAME);
        expect(await getDomain(R, A.item)).toBe(NAME);
    }, 300_000);

    it('A2 · a two-cell name composes across the snake chain', async () => {
        const r2 = await rig();
        const b = await register(r2, TWOCELL, 2);
        expect(exitOrRefusal(b.reveal, r2.registrar)).toBe(0);
        const u = await composedUri(r2, b.item, b.nameHash);
        log(`name        ${TWOCELL}`);
        log(`cells       ${u.cells} (root + ${u.cells - 1})   uri bytes ${u.bytes}`);
        log(`URI         ${u.uri}`);
        log(`stringTail  ${u.viaStringTail === u.uri ? 'identical' : 'DIFFERS'}`);
        expect(u.uri).toBe(PROD_BASE + encodeUriSuffix(TWOCELL).toString('utf8'));
        expect(u.viaStringTail).toBe(u.uri);
        expect(new URL(u.uri).pathname).toBe('/item/' + encodeUriSuffix(TWOCELL).toString('utf8'));
    }, 300_000);
});

// ###########################################################################
describe('R27/URI · B — the AdoptItem-repaired orphan', () => {
    let R: Rig; let h: bigint; let item: Address;

    beforeAll(async () => {
        // The launch-window state: the registrar is deployed and funded, the
        // collection pointer is STAGED but not yet confirmed, and somebody
        // registers. The mint never lands, so the item is never deployed.
        R = await rig({ wire: false });
        await R.admin.send({ to: R.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(R.collection) });
        const reg = await register(R, ORPHAN, 2);
        h = reg.nameHash; item = reg.item;
        expect(exitOrRefusal(reg.reveal, R.registrar)).toBe(0);
        const shell = await R.bc.getContract(item);
        log(`after the pre-wire registration: registry totalNames=`
            + `${await getInt(R.bc, R.registrar, 'totalNames')}, item account=`
            + `${shell.accountState?.type ?? 'none'}`);
        // finish wiring, then heal
        await R.admin.send({ to: R.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await R.admin.send({ to: R.collection, value: GRAM('0.2'),
            body: setContentBody(offchainContentCell(PROD_COLLECTION), uriPrefixCell(PROD_BASE)) });
    }, 300_000);

    it('B1 · AdoptItem deploys the item and it carries NO individual content', async () => {
        const healer = await R.bc.treasury('r27-healer');
        const res = await healer.send({ to: R.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.2'),
            body: adoptItemBody(h) });
        log(`AdoptItem: registrar exit ${exitOf(res, R.registrar)}, item exit ${exitOf(res, item)}`);
        expect(exitOf(res, R.registrar)).toBe(0);
        const acct = await R.bc.getContract(item);
        expect(acct.accountState?.type).toBe('active');

        const u = await composedUri(R, item, h);
        log(`individual content   ${u.individual.bits.length} bits, ${u.individual.refs.length} refs`);
        log(`composed URI         ${JSON.stringify(u.uri)}`);
        log(`loadStringTail       ${JSON.stringify(u.viaStringTail)}`);
        log(`get_domain           ${JSON.stringify(await getDomain(R, item))}`);
        const url = new URL(u.uri);
        log(`pathname             ${url.pathname}`);

        // THE FINDING: the URI is the collection prefix, verbatim.
        expect(u.individual.bits.length).toBe(0);
        expect(u.individual.refs.length).toBe(0);
        expect(u.uri).toBe(PROD_BASE);
        expect(url.pathname).toBe('/item/');
        expect(await getDomain(R, item)).toBe('');
    }, 300_000);

    it('B2 · every repaired orphan composes the SAME URI — they are indistinguishable', async () => {
        // second orphan on its own chain, same recipe
        const r2 = await rig({ wire: false });
        await r2.admin.send({ to: r2.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(r2.collection) });
        const reg = await register(r2, '\u{1F41F}\u{1F420}', 2);      // 🐟🐠
        await r2.admin.send({ to: r2.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await r2.admin.send({ to: r2.collection, value: GRAM('0.2'),
            body: setContentBody(offchainContentCell(PROD_COLLECTION), uriPrefixCell(PROD_BASE)) });
        const healer = await r2.bc.treasury('r27-healer2');
        await healer.send({ to: r2.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.2'),
            body: adoptItemBody(reg.nameHash) });
        const u2 = await composedUri(r2, reg.item, reg.nameHash);
        const u1 = await composedUri(R, item, h);
        log(`orphan 🐛🐜  ${JSON.stringify(u1.uri)}`);
        log(`orphan 🐟🐠  ${JSON.stringify(u2.uri)}`);
        log(`identical: ${u1.uri === u2.uri}`);
        expect(u2.uri).toBe(u1.uri);
    }, 600_000);

    it('B3 · can the collection admin Mint the suffix in afterwards? (the documented remedy)', async () => {
        const before = await composedUri(R, item, h);
        const res = await R.admin.send({ to: R.collection, value: GRAM('0.6'),
            body: mintBody({ nameHash: h, owner: R.buyer.address, expiresAt: R.bc.now! + YEAR,
                             isReserved: false, emojiCount: 2, syncNonce: 0,
                             individualContent: uriSuffixCell(ORPHAN) }) });
        const colExit = exitOf(res, R.collection);
        const itemExit = exitOf(res, item);
        const after = await composedUri(R, item, h);
        log(`admin Mint over the adopted orphan: collection exit ${colExit}, item exit ${itemExit}`);
        log(`URI before  ${JSON.stringify(before.uri)}`);
        log(`URI after   ${JSON.stringify(after.uri)}`);
        log(`repaired: ${after.uri !== before.uri}`);
        // Recorded, whichever way it lands.
        expect(typeof itemExit === 'number' || itemExit === undefined).toBe(true);
    }, 300_000);
});

// ###########################################################################
describe('R27/URI · C — the collection-admin reserved seed', () => {
    it('C1 · the URI is whatever the admin sent; only `label` is zeroed', async () => {
        const R = await rig();
        const h = regNameHash(RESERVED);
        const item = R.itemAddr(h);
        const res = await R.admin.send({ to: R.collection, value: GRAM('0.6'),
            body: mintBody({ nameHash: h, owner: R.admin.address, expiresAt: 0, isReserved: true,
                             emojiCount: 1, syncNonce: 0,
                             individualContent: uriSuffixCell(RESERVED),
                             label: beginCell().storeBuffer(Buffer.from(RESERVED, 'utf8')).endCell() }) });
        log(`admin Mint: collection exit ${exitOf(res, R.collection)}, item exit ${exitOf(res, item)}`);
        const u = await composedUri(R, item, h);
        log(`URI          ${u.uri}`);
        log(`pathname     ${new URL(u.uri).pathname}`);
        log(`get_domain   ${JSON.stringify(await getDomain(R, item))}   <- label zeroed by the collection`);
        const nr = await R.bc.runGetMethod(item, 'get_name_record');
        const st = nr.stackReader; st.readNumber();
        log(`isReserved   ${st.readBoolean()}`);
        expect(u.uri).toBe(PROD_BASE + encodeUriSuffix(RESERVED).toString('utf8'));
        expect(new URL(u.uri).hash).toBe('');
        expect(await getDomain(R, item)).toBe('');
    }, 300_000);

    it('C2 · an admin seed with a NOTE instead of a name (what VERCEL_NFT_PIPELINE §3 still describes)', async () => {
        const R = await rig();
        const h = 0x1234n;
        const item = R.itemAddr(h);
        const note = beginCell().storeBuffer(Buffer.from('reserved-lot-7', 'ascii')).endCell();
        const res = await R.admin.send({ to: R.collection, value: GRAM('0.6'),
            body: mintBody({ nameHash: h, owner: R.admin.address, expiresAt: 0, isReserved: true,
                             emojiCount: 1, syncNonce: 0, individualContent: note }) });
        log(`collection exit ${exitOf(res, R.collection)} (460/468 = the URI floor refused it)`);
        if (exitOf(res, R.collection) === 0) {
            const u = await composedUri(R, item, h);
            log(`URI  ${u.uri}`);
            log(`pathname ${new URL(u.uri).pathname}`);
        }
    }, 300_000);
});

// ###########################################################################
describe('R27/URI · D — commonContent, the collection-wide, retroactive half', () => {
    it('D1 · SetContent refuses: no trailing slash, ragged, > 900 bits, any ref', async () => {
        const R = await rig();
        const cases: [string, Cell][] = [
            ['no trailing slash', uriPrefixCell('https://api.emojiverse.xyz/item')],
            ['ragged (4 bits)', beginCell().storeUint(0xa, 4).endCell()],
            ['empty', beginCell().endCell()],
            ['901 bits', beginCell().storeBuffer(Buffer.alloc(112, 0x61)).storeUint(0x2f, 8).endCell()],
            ['carries a ref', beginCell().storeStringTail('https://x/i/').storeRef(beginCell().endCell()).endCell()],
            ['908 bits (over 900)', beginCell().storeBuffer(
                Buffer.concat([Buffer.alloc(112, 0x61), Buffer.from('/')])).endCell()],
        ];
        for (const [label, cc] of cases) {
            const res = await R.admin.send({ to: R.collection, value: GRAM('0.2'),
                body: setContentBody(offchainContentCell(PROD_COLLECTION), cc) });
            log(`${label.padEnd(22)} -> collection exit ${exitOf(res, R.collection)}`);
        }
        // the good one still lands
        const good = await R.admin.send({ to: R.collection, value: GRAM('0.2'),
            body: setContentBody(offchainContentCell(PROD_COLLECTION), uriPrefixCell(PROD_BASE)) });
        log(`good base              -> collection exit ${exitOf(good, R.collection)}`);
        expect(exitOf(good, R.collection)).toBe(0);
    }, 300_000);

    it('D2 · the genesis door: the wrapper refuses the same shapes', () => {
        const a1 = new Address(0, Buffer.alloc(32, 1));
        const a2 = new Address(0, Buffer.alloc(32, 2));
        const base = {
            admin: a1, minter: a2, itemCode: ITEM_CODE(),
            collectionContent: offchainContentCell(PROD_COLLECTION),
            royalty: { numerator: 5, denominator: 100, destination: a1 },
        };
        for (const [label, cc] of [
            ['no trailing slash', uriPrefixCell('https://api.emojiverse.xyz/item')],
            ['carries a ref', beginCell().storeStringTail('https://x/i/').storeRef(beginCell().endCell()).endCell()],
            ['ragged', beginCell().storeUint(0xa, 4).endCell()],
            ['empty', beginCell().endCell()],
        ] as [string, Cell][]) {
            let msg = 'ACCEPTED (!)';
            try { collectionStorageCell({ ...base, commonContent: cc } as any); }
            catch (e: any) { msg = 'refused: ' + e.message.slice(0, 60); }
            log(`${label.padEnd(22)} -> ${msg}`);
            expect(msg).not.toBe('ACCEPTED (!)');
        }
        // the placeholder passes every shape rule
        let ok = 'refused';
        try {
            collectionStorageCell({ ...base,
                commonContent: uriPrefixCell('https://emojiverse.example/item/') } as any);
            ok = 'ACCEPTED';
        } catch { /**/ }
        log(`RFC 2606 placeholder   -> ${ok}   <- no shape rule sees it`);
        expect(ok).toBe('ACCEPTED');
    });

    it('D3 · a base URI carrying # or ? passes every on-chain rule and eats the suffix', async () => {
        const R = await rig();
        for (const bad of ['https://api.emojiverse.xyz/item#/', 'https://api.emojiverse.xyz/item?n=/']) {
            const res = await R.admin.send({ to: R.collection, value: GRAM('0.2'),
                body: setContentBody(offchainContentCell(PROD_COLLECTION), uriPrefixCell(bad)) });
            const exit = exitOf(res, R.collection);
            const composed = bad + encodeUriSuffix(NAME).toString('utf8');
            const url = new URL(composed);
            log(`base ${JSON.stringify(bad)} -> SetContent exit ${exit}`);
            log(`    composed  ${composed}`);
            log(`    origin sees pathname ${JSON.stringify(url.pathname)}  `
                + `search ${JSON.stringify(url.search)}  hash ${JSON.stringify(url.hash)}`);
        }
        // put it back
        await R.admin.send({ to: R.collection, value: GRAM('0.2'),
            body: setContentBody(offchainContentCell(PROD_COLLECTION), uriPrefixCell(PROD_BASE)) });
    }, 300_000);

    it('D4 · get_collection_data returns a TEP-64 offchain cell with its own 0x01 tag', async () => {
        const R = await rig();
        const r = await R.bc.runGetMethod(R.collection, 'get_collection_data');
        const st = r.stackReader;
        const next = st.readBigNumber();
        const content = st.readCell();
        const admin = st.readAddress();
        const s = content.beginParse();
        const tag = s.loadUint(8);
        log(`next_item_index  ${next}`);
        log(`content tag      0x${tag.toString(16).padStart(2, '0')}`);
        log(`content uri      ${s.loadStringTail()}`);
        log(`owner            ${admin.toString()}`);
        expect(next).toBe(-1n);
        expect(tag).toBe(0x01);
    }, 300_000);
});

// ###########################################################################
describe('R27/URI · E — the placeholder, and what stops it', () => {
    it('E1 · preflight I-2 PASSES on a collection carrying the RFC 2606 placeholder', async () => {
        // A stack whose commonContent is the deployPlan default (never SetContent'd).
        const s = await deployStack({ withResolver: false, fund: '50' });
        const probeHash = regNameHash(PROBE_LABEL);
        const suffix = beginCell().storeBuffer(Buffer.from(PROBE_LABEL, 'utf8')).endCell();
        const r = await s.bc.runGetMethod(s.collection, 'get_nft_content',
            [{ type: 'int', value: probeHash } as any, { type: 'cell', cell: suffix } as any]);
        const c = r.stackReader.readCell();
        const sl = c.beginParse();
        sl.loadUint(8);
        const head = sl.loadBuffer(sl.remainingBits / 8).toString('utf8');
        const t = c.refs[0].beginParse();
        const tail = t.loadBuffer(t.remainingBits / 8).toString('utf8');
        const composedUriStr = head + tail;

        // I-2's exact predicate (scripts/preflightCore.ts):
        const planCommonUri = DEFAULT_COMMON_URI;              // what deploy-localnet.ts defaults to
        const i2ok = composedUriStr === planCommonUri + PROBE_LABEL;

        log(`chain composed   ${composedUriStr}`);
        log(`plan.commonUri   ${planCommonUri}`);
        log(`I-2 ok           ${i2ok}   <- FAIL-severity check, and it is GREEN`);
        log(`RFC 2606?        ${/emojiverse\.example|example\.(com|net|org)/i.test(composedUriStr)}`);
        expect(i2ok).toBe(true);
        expect(composedUriStr.startsWith('https://emojiverse.example/')).toBe(true);
    }, 300_000);

    it('E2 · verify-metadata.ts DOES catch it — but nothing in the launch sequence runs it', () => {
        const prefix = DEFAULT_COMMON_URI;
        const caught = /example|PLACEHOLDER|localhost/i.test(prefix);
        log(`verify-metadata.ts predicate on "${prefix}" -> ${caught ? 'CAUGHT' : 'missed'}`);
        log(`mine-vanity-address.ts assertProductionConfig -> refuses (COMMON_URI unset)`);
        log(`deploy-localnet.ts                            -> silently defaults to it`);
        log(`preflight-check.ts (31 checks, MAINNET=1)     -> green (E1)`);
        expect(caught).toBe(true);
    });

    it('E3 · SetContent repairs it retroactively — instantly before LockHandover, 48h after', async () => {
        const R = await rig();          // rig() already SetContent'd to production
        const A = await register(R, NAME, 2);
        const before = await composedUri(R, A.item, A.nameHash);
        // repoint the whole collection
        const alt = 'https://cdn.example-two.test/i/';
        await R.admin.send({ to: R.collection, value: GRAM('0.2'),
            body: setContentBody(offchainContentCell(PROD_COLLECTION), uriPrefixCell(alt)) });
        const after = await composedUri(R, A.item, A.nameHash);
        log(`before  ${before.uri}`);
        log(`after   ${after.uri}    <- retroactive, one message, no timelock pre-lock`);
        expect(after.uri).toBe(alt + encodeUriSuffix(NAME).toString('utf8'));
    }, 300_000);
});

// ###########################################################################
describe('R27/URI · F — the worst registrable name, and the orphan\'s only exit', () => {
    it('F1 · a 7-unit, 312-byte, THREE-cell suffix registers and composes', async () => {
        const R = await rig();
        const WORST = '\u{1F468}‍\u{1F9AF}‍➡️'      // 👨‍🦯‍➡️
                    + '\u{1F1E6}\u{1F1FD}'                              // 🇦🇽
                    + '\u{1F469}‍\u{1F9BD}‍➡️'      // 👩‍🦽‍➡️
                    + '\u{1FAB9}'                                        // 🪹
                    + '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}'  // 🏴󠁧󠁢󠁷󠁬󠁳󠁿
                    + '\u{1F3CB}️‍♂️'               // 🏋️‍♂️
                    + '\u{1F1F5}\u{1F1F8}';                             // 🇵🇸
        const enc = encodeUriSuffix(WORST);
        log(`name        ${WORST}`);
        log(`raw bytes   ${Buffer.byteLength(WORST, 'utf8')}  encoded ${enc.length}  `
            + `cells ${Math.ceil(enc.length / 127)}`);
        const b = await register(R, WORST, 7);
        log(`reveal exit ${exitOrRefusal(b.reveal, R.registrar)}`);
        expect(exitOrRefusal(b.reveal, R.registrar)).toBe(0);
        const u = await composedUri(R, b.item, b.nameHash);
        log(`snake cells ${u.cells}   uri bytes ${u.bytes}`);
        log(`URI         ${u.uri.slice(0, 100)}…`);
        log(`stringTail  ${u.viaStringTail === u.uri ? 'identical' : 'DIFFERS'}`);
        log(`pathname ok ${new URL(u.uri).pathname === '/item/' + enc.toString('utf8')}`);
        log(`round trip  ${decodeUriSuffix(enc.toString('utf8')) === WORST}`);
        expect(u.uri).toBe(PROD_BASE + enc.toString('utf8'));
        expect(u.viaStringTail).toBe(u.uri);
        expect(new URL(u.uri).pathname).toBe('/item/' + enc.toString('utf8'));
    }, 300_000);

    it('F2 · the orphan\'s ONLY exit is lapse + grace, i.e. up to 10y + 90d', async () => {
        // build an orphan, adopt it, then walk the clock
        const R = await rig({ wire: false });
        await R.admin.send({ to: R.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(R.collection) });
        const reg = await register(R, '\u{1F41D}\u{1F41E}', 2);       // 🐝🐞
        await R.admin.send({ to: R.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await R.admin.send({ to: R.collection, value: GRAM('0.2'),
            body: setContentBody(offchainContentCell(PROD_COLLECTION), uriPrefixCell(PROD_BASE)) });
        const healer = await R.bc.treasury('r27-healer3');
        await healer.send({ to: R.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.2'),
            body: adoptItemBody(reg.nameHash) });
        log(`adopted URI          ${JSON.stringify((await composedUri(R, reg.item, reg.nameHash)).uri)}`);

        // 1. the holder renews — does the metadata come back?
        const { renewV2Body } = await import('../../../wrappers/EmojiRegistrarV4');
        const cost = await getInt(R.bc, R.registrar, 'priceRenew', [2n, 1n]);
        await R.buyer.send({ to: R.registrar, value: cost + GRAM('0.6'),
            body: renewV2Body({ nameHash: reg.nameHash, numYears: 1 }) });
        log(`after RENEW          ${JSON.stringify((await composedUri(R, reg.item, reg.nameHash)).uri)}`);

        // 2. the term lapses and somebody re-registers
        R.bc.now! += 3 * YEAR;
        const buyer2 = await R.bc.treasury('r27-buyer2');
        const name2 = '\u{1F41D}\u{1F41E}';
        const content = uriSuffixCell(name2);
        const price = await getInt(R.bc, R.registrar, 'priceRegister', [2n, 1n]);
        const ops = await registerOps(R.bc, R.registrar, name2);
        await buyer2.send({ to: R.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(reg.nameHash, 0x99n, buyer2.address)) });
        R.bc.now! += 120;
        const rr = await buyer2.send({ to: R.registrar, value: price + ops,
            body: revealBody({
                nameHash: reg.nameHash, salt: 0x99n, emojiCount: 2, numYears: 1,
                newOwner: buyer2.address, name: name2, content, sigValidUntil: sigUntil(R.bc),
                signature: attest(reg.nameHash, 2, content, R.signer.secretKey, sigUntil(R.bc),
                                  R.registrar, buyer2.address, 0n),
            }) });
        log(`re-register exit     ${exitOrRefusal(rr, R.registrar)}`);
        const after = await composedUri(R, reg.item, reg.nameHash);
        log(`after RE-REGISTER    ${JSON.stringify(after.uri)}`);
        log(`get_domain           ${JSON.stringify(await getDomain(R, reg.item))}`);
        expect(after.uri).toBe(PROD_BASE + encodeUriSuffix(name2).toString('utf8'));
    }, 600_000);
});
