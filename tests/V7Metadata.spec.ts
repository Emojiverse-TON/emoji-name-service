// V7Metadata.spec.ts — V7-31.
//
// THE FINDING
// -----------
// Two different exported functions were both called `snakeCell`:
//
//   wrappers/EmojiRegistrarV4.ts   0x00 tag + bytes   (TEP-64 ContentData value)
//   wrappers/EmojiNft.ts           bytes              (raw)
//
// Every issuance path passed the FIRST one as the item's individual content, and
// `get_nft_content` concatenates that straight onto the base URI. So every name
// ever minted through the registrar carried a metadata URI with a raw NUL byte
// in the middle of its path — unfetchable by any marketplace, and written into
// the item at mint time where nothing can edit it.
//
// It survived because the one test that covered `get_nft_content`
// (tests/EmojiNft.spec.ts) built BOTH halves with the NFT-layer builder and
// never went through the registrar. This file closes that gap: it asserts on the
// URI a marketplace would actually receive, after a real registration.
//
// Separately, `collectionContent` is returned VERBATIM by `get_collection_data`
// and nothing ever gave it the TEP-64 offchain tag — the fixture produced 0x00
// (the ONCHAIN dictionary tag, so a conformant parser tries to read a Hashmap
// out of ASCII) and the deploy script produced 0x68, which is no tag at all.
import { describe, it, expect } from 'vitest';
import { Cell, beginCell } from '@ton/core';
import { deployStack, GRAM, exitOf, exitOrRefusal, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, tep64ValueCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, setNftCollectionBody, encodeUriSuffix, decodeUriSuffix,
} from '../wrappers/EmojiRegistrarV4';
import { offchainContentCell, uriPrefixCell , announceMinterBody } from '../wrappers/EmojiNft';

const ERR_BAD_CONTENT = 460;
/** R17-4: the metadata URI must encode the name being issued. */
const ERR_CONTENT_NOT_BOUND = 472;

let s: Stack;

async function register(name: string, salt: bigint, content?: Cell) {
    const h = regNameHash(name);
    const c = content ?? uriSuffixCell(name);
    const buyer = await s.bc.treasury('b' + salt);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
    s.bc.now! += 120;
    const r = await buyer.send({
        to: s.registrar, value: GRAM('60'),
        body: revealBody({
            nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address,
            name, content: c,
            signature: signAttestationV2(h, 2, c, s.signer.secretKey, sigUntil(), s.registrar, buyer.address),
        }),
    });
    // R14B1-5: the name/URI floor REPORTS the code now and `Reveal` REFUNDS on it,
    // because it ran before the funding check and a bounce-stripped buyer therefore
    // lost the full price (measured: 30.10 of 30.10 GRAM) on a name the SIGNER had
    // signed. The refusal moved from the compute exit into the RejectedRefund body;
    // `exitOrRefusal` reads whichever channel was used, so every code below is still
    // pinned exactly.
    return { h, exit: exitOrRefusal(r, s.registrar) };
}

/** decode the snake chain `get_nft_content` returns, tag included */
function decodeContent(cell: Cell): { tag: number; text: string; bytes: Buffer } {
    let cur = cell.beginParse();
    const tag = cur.loadUint(8);
    let bytes = Buffer.alloc(0);
    for (;;) {
        bytes = Buffer.concat([bytes, cur.loadBuffer(Math.floor(cur.remainingBits / 8))]);
        if (cur.remainingRefs === 0) break;
        cur = cur.loadRef().beginParse();
    }
    return { tag, text: bytes.toString('utf8'), bytes };
}

describe('V7-31  a minted name produces a URI a marketplace can actually fetch', () => {
    it('THE BUG: no NUL byte anywhere in the URI a real registration mints', async () => {
        s = await deployStack({ fund: '200' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const name = '\u{1F680}\u{1F319}';
        expect((await register(name, 1n)).exit).toBe(0);

        const idata = await s.bc.runGetMethod(s.itemAddr(regNameHash(name)), 'get_nft_data');
        idata.stackReader.readBigNumber(); idata.stackReader.readBigNumber();
        idata.stackReader.readAddress(); idata.stackReader.readAddress();
        const individual = idata.stackReader.readCell();

        const nc = await s.bc.runGetMethod(s.collection, 'get_nft_content',
            [{ type: 'int', value: 0n }, { type: 'cell', cell: individual } as any]);
        const { tag, text, bytes } = decodeContent(nc.stackReader.readCell());

        expect(tag).toBe(0x01);                                   // TEP-64 offchain uri
        // the whole failure in one assertion — this was `"\0https://…/item/\0🚀🌙"`
        expect(bytes.includes(0x00)).toBe(false);
        for (const b of bytes) expect(b, `byte 0x${b.toString(16)}`).toBeGreaterThanOrEqual(0x21);
        // R20-6: the suffix is percent-encoded ASCII on chain, so the composed
        // text carries the escapes. The two properties this test is about — no
        // NUL, every byte >= 0x21 — are asserted above and are STRONGER now: the
        // byte range is 0x21..0x7e rather than 0x21..0xff.
        expect(text).toBe('https://emojiverse.example/item/' + encodeUriSuffix(name).toString('ascii'));
        expect(decodeUriSuffix(text.slice('https://emojiverse.example/item/'.length))).toBe(name);
        for (const b of bytes) expect(b, `byte 0x${b.toString(16)}`).toBeLessThan(0x80);
        // and it survives being turned into a real URL
        expect(() => new URL(text)).not.toThrow();
        expect(encodeURI(text)).toContain('emojiverse.example/item/');
    });

    it('the collection itself is TEP-64 tagged as offchain, not as an onchain dictionary', async () => {
        s = await deployStack({ fund: '100' });
        const col = await s.bc.runGetMethod(s.collection, 'get_collection_data');
        col.stackReader.readBigNumber();
        const { tag, text } = decodeContent(col.stackReader.readCell());
        expect(tag).toBe(0x01);                                   // was 0x00 = onchain#00
        expect(text).toBe('https://emojiverse.example/collection.json');
    });

    it('the two builders really are different, which is how this happened', () => {
        const name = '\u{1F680}';
        expect(tep64ValueCell(name).bits.toString().startsWith('00')).toBe(true);   // TEP-64 value
        expect(uriSuffixCell(name).bits.toString().startsWith('00')).toBe(false); // uri fragment
        expect(offchainContentCell('x').bits.toString().startsWith('01')).toBe(true);
        expect(uriPrefixCell('x').bits.toString().startsWith('01')).toBe(false);
    });
});

describe('V7-31  the chain refuses content it could not turn into a URI', () => {
    it('the exact bug is unmintable, by the public path and the admin path alike', async () => {
        s = await deployStack({ fund: '200' });
        const name = '\u{1F525}\u{1F40D}';
        // the 0x00-tagged builder = the wrong one here = a leading NUL. This is what shipped.
        //
        // R20-6b: 460 -> 472. The bound paths run SHAPE + BINDING and the
        // per-byte filter is implied by the binding (see the note on
        // `checkUriShape` in emoji_registrar_v4.tolk, and the 262,000-gas
        // measurement that forced the split). A leading NUL is still
        // unmintable — it is simply reported as "this is not the encoding of
        // this name", which it also is.
        expect((await register(name, 2n, tep64ValueCell(name))).exit).toBe(ERR_CONTENT_NOT_BOUND);
    });

    it('every control byte, space and DEL is refused; the SHAPE codes stay 460', async () => {
        s = await deployStack({ fund: '300' });
        let salt = 100n;
        // R20-6b: a BYTE that is wrong for this name is 472 (it is not the
        // encoding of the name), a SHAPE that is wrong is still 460. Both are
        // refusals with a full refund; the split is what let the byte filter come
        // off the paid path, which is what kept a 111-byte name under basechain's
        // 1,000,000 gas limit.
        for (const bad of [[0x00], [0x0a], [0x20], [0x7f], [0x1f], [0x68, 0x00, 0x69]]) {
            const c = beginCell().storeBuffer(Buffer.from(bad)).endCell();
            expect((await register('\u{1F680}\u{1F319}', salt++, c)).exit,
                   bad.map((b) => b.toString(16)).join(' ')).toBe(ERR_CONTENT_NOT_BOUND);
        }
        // empty is refused by the SHAPE check — an item with no suffix resolves
        // to the base URI, which is the collection's own page
        expect((await register('\u{1F680}\u{1F319}', salt++, beginCell().endCell())).exit).toBe(ERR_BAD_CONTENT);
        // a chain whose first cell is not FULL is refused by the SHAPE check too:
        // the same bytes in a non-canonical shape are a different cell hash on an
        // immutable field, so one name would have several "canonical" URIs
        expect((await register('\u{1F680}\u{1F319}', salt++,
            beginCell().storeBuffer(Buffer.from('ok')).storeRef(beginCell().storeBuffer(Buffer.from([0])).endCell()).endCell()
        )).exit).toBe(ERR_BAD_CONTENT);

        // R17-4 / R18-E3. THE URI FLOOR WAS NEVER THE WHOLE RULE.
        //
        // `rocket-moon.json` is a perfectly legal URI suffix, and this line used
        // to prove the guard let it through — which is exactly the finding: the
        // content was checked for SHAPE and never for CONTENT. Two names could be
        // issued with one suffix, so a marketplace rendered one card for both, and
        // the buyer of 🚀🌙 could be shown the artwork and traits of 💎💎.
        //
        // `checkContentBindsName` now recomputes `encodeUriSuffix(rawName)` byte
        // by byte and demands equality, with nothing allowed to trail. Same probe,
        // inverted: an arbitrary-but-legal suffix is 472, and the suffix that IS
        // the name still mints.
        expect((await register('\u{1F680}\u{1F319}', salt++,
            beginCell().storeBuffer(Buffer.from('rocket-moon.json')).endCell())).exit)
            .toBe(ERR_CONTENT_NOT_BOUND);
        // a suffix bound to a DIFFERENT name is refused too — the two-names-one-card shape
        expect((await register('\u{1F680}\u{1F319}', salt++, uriSuffixCell('\u{1F48E}\u{1F48E}'))).exit)
            .toBe(ERR_CONTENT_NOT_BOUND);
        // and a trailing byte on the right suffix is refused ('🚀🌙x' is a different URI)
        expect((await register('\u{1F680}\u{1F319}', salt++,
            beginCell().storeBuffer(Buffer.concat([
                Buffer.from('\u{1F680}\u{1F319}', 'utf8'), Buffer.from('x')])).endCell())).exit)
            .toBe(ERR_CONTENT_NOT_BOUND);

        // and the good shape — the suffix that encodes THIS name — still mints
        expect((await register('\u{1F680}\u{1F319}', salt++,
            uriSuffixCell('\u{1F680}\u{1F319}'))).exit).toBe(0);
    });
});
