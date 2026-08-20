// R18-C2 — R17-30. The collection's admin `Mint` now composes the same URI space
// as the registrar's.
//
// R17-30 has two halves and they are NOT equally fixable:
//
//   the URI half      — `individualContent` was taken verbatim, so every composed-URI
//                       hazard R9-3 / R9-4 / V7-31 closed on the registrar was
//                       reachable through this door. CLOSED here: `assertUriSuffix`
//                       is byte-for-byte the registrar's `checkUriSuffix` predicate.
//
//   the namespace half — `nameHash` arrives as an opaque 256-bit index with no
//                       preimage on the wire. Canonical form, the 2,077-codepoint
//                       table, the confusable list and tier equality all need
//                       `rawName`. UNFIXABLE HERE and deliberately left open; B10
//                       pins the residue so it stays known and cannot silently
//                       widen, and the handler comment states it.
//
// B1-B6 are the URI-half fixes. B7-B9 are the over-fix controls: the seeding path
// the runbook and 14 spec files use still works, and the MINTER arm is untouched
// (the registrar already ran this exact check, and re-running it on every
// registration would be a second bill for one answer).
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    deployStack, GRAM, YEAR, E, N, Stack,
    exitOf, itemData, accType, sendFrom, raggedCell, uriSuffixCell, regNameHash,
} from './_r18';

const NAME = '\u{1F680}\u{1F319}';           // 🚀🌙

/** Raw bytes, no TEP-64 tag — what a URI suffix cell must look like. */
const bytes = (s: string): Cell => beginCell().storeBuffer(Buffer.from(s, 'utf-8')).endCell();

describe('R18-C2 — R17-30: the admin Mint door now enforces the URI floor', () => {
    let s: Stack & { admin: any };
    let alice: any;

    beforeEach(async () => {
        s = await deployStack();
        alice = await s.bc.treasury('alice');
    });

    async function adminMint(tag: string, content: Cell) {
        const h = regNameHash(NAME + tag);
        const r = await s.admin.send({
            to: s.collection, value: GRAM('0.3'),
            body: N.mintBody({ nameHash: h, owner: alice.address, expiresAt: s.bc.now! + YEAR,
                isReserved: false, emojiCount: 2, individualContent: content }),
        });
        return { h, r, exit: exitOf(r, s.collection), item: s.itemAddr(h) };
    }

    async function minterMint(tag: string, content: Cell) {
        const h = regNameHash(NAME + tag);
        const r = await sendFrom(s.bc, s.registrar, s.collection, GRAM('0.3'),
            N.mintBody({ nameHash: h, owner: alice.address, expiresAt: s.bc.now! + YEAR,
                isReserved: false, emojiCount: 2, individualContent: content }));
        return { h, r, exit: exitOf(r, s.collection), item: s.itemAddr(h) };
    }

    it('B1 — a NUL-tagged (TEP-64 onchain/offchain-tagged) payload is refused 460', async () => {
        // `offchainContentCell` prefixes 0x01; the registrar's own fixture bug was a
        // 0x00 prefix. Both are < 0x21 and both alias the URI at the first byte.
        for (const [label, c] of [
            ['0x01 offchain tag', N.offchainContentCell('rocket.json')],
            ['0x00 onchain tag',  beginCell().storeUint(0x00, 8).storeStringTail('rocket.json').endCell()],
        ] as const) {
            const { exit, item } = await adminMint(label, c);
            console.log(`[B1] admin Mint(${label}): collection exit ${exit} (R17-30 measured 0), ` +
                `item account ${await accType(s.bc, item)}`);
            expect(exit).toBe(E.BAD_URI_SUFFIX);
            expect(await accType(s.bc, item)).not.toBe('active');
        }
    });

    it('B2 — the dot-segment escape `../../evil` is refused 460 (R9-4)', async () => {
        for (const p of ['../../evil', '..\\..\\evil', 'a/b']) {
            const { exit } = await adminMint(p, bytes(p));
            console.log(`[B2] admin Mint("${p}"): exit ${exit}`);
            expect(exit).toBe(E.BAD_URI_SUFFIX);
        }
    });

    it('B3 — raw `#` and `?` truncation is refused 460 (R9-3, the metadata COLLISION)', async () => {
        // The measured collision: content "🚀#️⃣" composes to …/item/🚀#️⃣, and the
        // origin receives /item/🚀 — ANOTHER REAL NAME's metadata route.
        for (const p of ['\u{1F680}#️⃣', 'x?y', '#']) {
            const { exit } = await adminMint(p, bytes(p));
            console.log(`[B3] admin Mint(${JSON.stringify(p)}): exit ${exit}`);
            expect(exit).toBe(E.BAD_URI_SUFFIX);
        }
        // the same name via the registrar's own builder is fine: `#` -> `%23`
        const ok = await adminMint('encoded', uriSuffixCell('\u{1F680}#️⃣'));
        console.log(`[B3] admin Mint(uriSuffixCell("🚀#️⃣") = percent-encoded): exit ${ok.exit}`);
        expect(ok.exit).toBe(0);
    });

    it('B4 — a ref-carrying payload is refused 460 (get_nft_content already holds one ref)', async () => {
        const leaf = beginCell().storeStringTail('evil').endCell();
        const withRef = beginCell().storeStringTail('ok').storeRef(leaf).endCell();
        const { exit } = await adminMint('ref', withRef);
        console.log(`[B4] admin Mint(content with 1 ref): exit ${exit}`);
        expect(exit).toBe(E.BAD_URI_SUFFIX);
    });

    it('B5 — an empty content cell is refused 460', async () => {
        const { exit } = await adminMint('empty', beginCell().endCell());
        console.log(`[B5] admin Mint(empty cell): exit ${exit}`);
        expect(exit).toBe(E.BAD_URI_SUFFIX);
    });

    it('B6 — a ragged (non-byte-aligned) payload is refused 460', async () => {
        // Byte alignment is load-bearing beyond the URI: get_nft_content returns the
        // base prefix with this cell as its ref and a snake decoder reads the two as
        // one string, so a ragged suffix is "text data is not multiple of 8 bits" in
        // tongo/tonapi — for this item, on every reader.
        for (const bits of [4, 12, 100]) {
            const { exit } = await adminMint(`ragged${bits}`, raggedCell(bits));
            console.log(`[B6] admin Mint(${bits} bits): exit ${exit}`);
            expect(exit).toBe(E.BAD_URI_SUFFIX);
        }
    });

    it('B7 [control] — the reserved-singles seeding path still mints, end to end', async () => {
        // The exact content tests/R8NftLayer.spec.ts seeds the foundation lot with.
        const { exit, item, h } = await adminMint('reserved', uriSuffixCell('reserved-for-the-emojiverse'));
        const d = await itemData(s.bc, item);
        console.log(`[B7] admin Mint("reserved-for-the-emojiverse"): exit ${exit}, ` +
            `item ${await accType(s.bc, item)}, owner ${d.owner?.toString().slice(0, 10)}…`);
        expect(exit).toBe(0);
        expect(d.owner!.toString()).toBe(alice.address.toString());
        expect(d.index).toBe(h);
        // and every emoji name goes through untouched: UTF-8 lead/continuation bytes
        // are all >= 0x80, so the floor never sees them.
        for (const nm of ['\u{1F680}', '\u{1F600}\u{1F601}\u{1F602}', '❤️\u{1F680}', '0️⃣']) {
            const r = await adminMint('nm' + nm, uriSuffixCell(nm));
            expect(r.exit, `admin Mint(${JSON.stringify(nm)})`).toBe(0);
        }
        // and ordinary ASCII suffixes the registrar's own V7-31 test mints
        for (const p of ['rocket-moon.json', 'x', 'a.b.c', '%23%3F']) {
            const r = await adminMint('ascii' + p, bytes(p));
            expect(r.exit, `admin Mint("${p}")`).toBe(0);
        }
    });

    it('B8 [control] — the MINTER arm is untouched: the registrar\'s own content still passes', async () => {
        // A space is < 0x21, so the reserved-lot note tests/Hardening.spec.ts H3 mints
        // ("reserved for a great game and app, coming soon!") would be refused if the
        // check ran on the minter arm. It does not: the registrar owns issuance policy
        // and has already ruled, and re-deriving it here would be a second bill for
        // one answer (R15-3's measured mint budget).
        const note = beginCell().storeStringTail('reserved for a great game and app, coming soon!').endCell();
        const { exit, item } = await minterMint('note', note);
        console.log(`[B8] MINTER Mint(content with spaces): exit ${exit} — unchanged`);
        expect(exit).toBe(0);
        expect((await itemData(s.bc, item)).content!.equals(note)).toBe(true);

        // every shape the admin arm now refuses still passes from the minter
        for (const [label, c] of [
            ['0x01 tag', N.offchainContentCell('u')],
            ['dot segment', bytes('../../evil')],
            ['raw #', bytes('#')],
            ['empty', beginCell().endCell()],
        ] as const) {
            const r = await minterMint('m' + label, c);
            console.log(`[B8] MINTER Mint(${label}): exit ${r.exit}`);
            expect(r.exit, label).toBe(0);
        }
    });

    it('B9 [control] — a stranger is still refused at the door, before any content check', async () => {
        const mallory = await s.bc.treasury('mallory');
        const r = await mallory.send({
            to: s.collection, value: GRAM('0.3'),
            body: N.mintBody({ nameHash: 1n, owner: mallory.address, expiresAt: s.bc.now! + YEAR,
                isReserved: false, emojiCount: 2, individualContent: uriSuffixCell('x') }),
        });
        expect(exitOf(r, s.collection)).toBe(E.NOT_MINTER);
    });

    it('B10 — RESIDUE PIN: the namespace floor is still not enforced at this door', async () => {
        // Stated in the handler comment and pinned here so it cannot silently widen.
        // `nameHash` is opaque: these four are the registrar's 440 / 450 / 462 / 462
        // and they all mint through the collection admin door. That is a DISCLOSURE,
        // not a gate: `deployPlan.ts` gives registrar and collection the same admin,
        // and LAUNCH_READINESS step 7 hands both to the same multisig, so the same
        // key already holds strictly larger levers (AdminMint, which does run
        // assertCanonicalName, and SetFirstYearPrice).
        for (const [label, nm] of [
            ['skin tone (registrar 440)', '\u{1F44D}\u{1F3FD}'],
            ['blocked confusable (450)', '\u{1F1E6}\u{1F1E8}'],
            ['ASCII paypal (462)', 'paypal'],
            ['Cyrillic аррӏе (462)', 'аррӏе'],
        ] as const) {
            const h = regNameHash(nm);
            const r = await s.admin.send({
                to: s.collection, value: GRAM('0.3'),
                body: N.mintBody({ nameHash: h, owner: alice.address, expiresAt: s.bc.now! + YEAR,
                    isReserved: false, emojiCount: 2, individualContent: uriSuffixCell(nm) }),
            });
            const d = await itemData(s.bc, s.itemAddr(h));
            console.log(`[B10] admin Mint(${label}): exit ${exitOf(r, s.collection)}, ` +
                `item ${await accType(s.bc, s.itemAddr(h))}, owner set = ${d.owner !== null}`);
            expect(exitOf(r, s.collection)).toBe(0);   // KNOWN AND ACCEPTED
        }
    });
});
