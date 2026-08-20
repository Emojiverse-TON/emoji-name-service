/**
 * R17 / name→hash→index→resolution — THE LAST HOP: hash -> DISPLAYED NAME.
 *
 * The registry stores only `nameHash`; the raw bytes are proven, used, and
 * discarded. The only on-chain artifact that says what the name IS, to a human,
 * is the item's `individualContent` — the URI suffix the collection concatenates
 * in `get_nft_content`, which is what every marketplace and wallet renders.
 *
 * `checkUriSuffix` (emoji_registrar_v4.tolk:1334) checks printable ASCII, one
 * cell, non-empty. It does NOT check that the suffix is `encodeUriSuffix(rawName)`
 * — so the proven bytes and the displayed bytes are two independent inputs that
 * happen to be signed by the same key.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    deployStack, Stack, GRAM, ITEM_CODE, nameCell, attest, ATT_PURPOSE, sigUntil,
    uriSuffixCell, exitOf,
} from '../../../tests/_fixture';
import { adminMintBody, setNftCollectionBody, encodeUriSuffix } from '../../../wrappers/EmojiRegistrarV4';
import { itemAddress , announceMinterBody } from '../../../wrappers/EmojiNft';
import { sha, hex } from './_corpus';

let s: Stack & { admin: any };
beforeAll(async () => {
    s = await deployStack({ fund: '400' });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
}, 300000);

describe('I. the displayed name is not derived from the hashed name', () => {
    it('a name mints carrying ANOTHER name\'s URI suffix, and get_nft_content serves it', async () => {
        const owner = await s.bc.treasury('o1');
        const real = '\u{1F680}\u{1F319}';        // 🚀🌙 — the bytes that are proven and hashed
        const shown = '\u{2764}\u{FE0F}\u{1F680}'; // ❤️🚀 — the bytes a marketplace will render

        const h = sha(real);
        const content = uriSuffixCell(shown);      // <- a DIFFERENT name's suffix
        const su = sigUntil(s.bc);
        const sig = attest(h, 2, content, s.signer.secretKey, su, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint);
        const r = await s.admin.send({
            to: s.registrar, value: GRAM('4'), sendMode: 1,
            body: adminMintBody({ nameHash: h, emojiCount: 2, numYears: 1, sigValidUntil: su,
                                  owner: owner.address, rawName: nameCell(real), content, signature: sig }),
        });
        expect(exitOf(r, s.registrar)).toBe(0);

        const item = itemAddress(ITEM_CODE(), h, s.collection);
        const nd = await s.bc.runGetMethod(item, 'get_nft_data');
        const rd = nd.stackReader; rd.readNumber();
        const idx = rd.readBigNumber(); rd.readAddress(); rd.readAddress();
        const ind = rd.readCell();
        const full = await s.bc.runGetMethod(s.collection, 'get_nft_content',
            [{ type: 'int', value: idx } as any, { type: 'cell', cell: ind } as any]);
        const uriCell = full.stackReader.readCell();
        const sl = uriCell.beginParse(); sl.loadUint(8);
        const prefix = sl.loadBuffer(sl.remainingBits / 8).toString('utf-8');
        const suffix = sl.loadRef().beginParse();
        const suffixStr = suffix.loadBuffer(suffix.remainingBits / 8).toString('utf-8');

        console.log(`\n  index (proven bytes) .... ${hex(real)}  sha256 ${idx.toString(16).slice(0, 16)}…`);
        console.log(`  metadata URI ............ ${prefix}${suffixStr}`);
        console.log(`  decoded suffix .......... "${decodeURIComponent(suffixStr)}"  [${hex(decodeURIComponent(suffixStr))}]`);
        console.log(`  encodeUriSuffix(real) ... "${encodeUriSuffix(real).toString('utf-8')}"`);
        expect(suffixStr).toBe(encodeUriSuffix(shown).toString('utf-8'));
        expect(suffixStr).not.toBe(encodeUriSuffix(real).toString('utf-8'));
        console.log(`  => the NFT resolves as 🚀🌙 and every marketplace renders it as ❤️🚀.`);
        console.log(`     The chain never compares content to rawName; both are signer inputs.`);
    }, 300000);

    it('two different names can carry the SAME suffix — one metadata document, two NFTs', async () => {
        const owner = await s.bc.treasury('o2');
        const shown = 'shared';
        const mk = async (nm: string) => {
            const h = sha(nm);
            const content = uriSuffixCell(shown);
            const su = sigUntil(s.bc);
            const sig = attest(h, 2, content, s.signer.secretKey, su, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint);
            const r = await s.admin.send({
                to: s.registrar, value: GRAM('4'), sendMode: 1,
                body: adminMintBody({ nameHash: h, emojiCount: 2, numYears: 1, sigValidUntil: su,
                                      owner: owner.address, rawName: nameCell(nm), content, signature: sig }),
            });
            return exitOf(r, s.registrar);
        };
        const a = await mk('\u{1F680}\u{1F308}');
        const b = await mk('\u{1F319}\u{1F308}');
        console.log(`\n  🚀🌈 mint exit=${a} · 🌙🌈 mint exit=${b} · both individualContent = "shared"`);
        expect(a).toBe(0);
        expect(b).toBe(0);
    }, 300000);
});
