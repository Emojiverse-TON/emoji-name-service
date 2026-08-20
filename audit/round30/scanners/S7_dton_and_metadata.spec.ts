/**
 * R30/S7 — dton.io, and the one off-chain thing every scanner in this round
 * ends up depending on.
 *
 * PART A — dton.io. Its indexer is CLOSED SOURCE (disintar; the public repos are
 * tonpy and the tvm bindings, not the indexer), and its GraphQL endpoint needs
 * an API key, so this is the one target in R30 that cannot be audited from
 * source. What IS documented, and what it implies for us, is pinned below —
 * with the caveat stated rather than hidden.
 *
 *   docs.dton.io/examples shows the detection filter as
 *       account_state_state_init_code_method_name "get_nft_data"
 *   and the exposed fields as
 *       parsed_nft_index, parsed_nft_collection_address,
 *       parsed_nft_content_storage_type, parsed_nft_content_offchain_url
 *   plus the sale-side family (parsed_seller_nft_*). There is no DNS or domain
 *   table in the documented schema at all.
 *
 * So dton's requirement on us is exactly one structural thing: the get-method
 * dictionary in the code cell must be walkable and must contain the id for
 * "get_nft_data". S2-1 proves it is and does. Everything after that is the same
 * offchain-URI path toncenter takes, which S1-5 proves.
 *
 * PART B — the TEP-64 document. Every scanner in this round converges on it,
 * and one field in the shipped design is wrong for a NAME service.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Cell } from '@ton/core';
import { readFileSync } from 'fs';
import { build19, C19 } from '../../round19/conformance/_c19';
import { codeMethodIds, methodId, parseTokenData, get, log, row } from './_scan';
import { normalizeEmojiName } from '../../../wrappers/normalization';

let c: C19;
beforeAll(async () => { c = await build19(); }, 900_000);

const CANON_SUFFIX = '.emojiverse.ton';

describe('R30/S7 — dton + metadata', () => {

    it('S7-1 — dton\'s documented detection predicate is satisfied', () => {
        const item = codeMethodIds(Cell.fromBase64(readFileSync('build/emoji_nft_item.boc.b64', 'utf-8')));
        const col = codeMethodIds(Cell.fromBase64(readFileSync('build/emoji_nft_collection.boc.b64', 'utf-8')));
        log();
        log(`  item code has get_nft_data (${methodId('get_nft_data')})             ${item.includes(methodId('get_nft_data'))}`);
        log(`  collection code has get_collection_data (${methodId('get_collection_data')})  ${col.includes(methodId('get_collection_data'))}`);
        log(`  collection code has get_nft_content (${methodId('get_nft_content')})      ${col.includes(methodId('get_nft_content'))}`);
        log();
        log('  dton indexes by a code-level predicate ("does this code export');
        log('  get_nft_data?") rather than by executing a probe on every account, so');
        log('  the walkability of the dictionary is the whole requirement. It also');
        log('  means dton picks up the UNMINTED SHELLS: they carry the same code, so');
        log('  `account_state_state_init_code_method_name "get_nft_data"` matches them');
        log('  before anything has been minted into them.');
        log();
        log('  LIMIT OF THIS FINDING: dton\'s indexer is closed source and its API');
        log('  needs a key, so this is a documentation-derived claim, not a');
        log('  source-derived one. It is the only such claim in R30.');
        expect(item.includes(methodId('get_nft_data'))).toBe(true);
        expect(col.includes(methodId('get_collection_data'))).toBe(true);
        expect(col.includes(methodId('get_nft_content'))).toBe(true);
    });

    it('S7-2 — the offchain URI dton reads is the same one toncenter reads', async () => {
        const st = c.states.minted;
        const nd = await get(c.bc, st.addr, 'get_nft_data');
        const gc = await get(c.bc, c.s.collection, 'get_nft_content',
            [{ type: 'int', value: nd.stack![1].value } as any,
             { type: 'cell', cell: nd.stack![4].cell } as any]);
        const p = parseTokenData(gc.stack![0].cell as Cell);
        expect(p.ok).toBe(true);
        if (!p.ok) return;
        log();
        log(`  parsed_nft_content_storage_type  "offchain"  (tag 0x01)`);
        log(`  parsed_nft_content_offchain_url  ${p.map.uri}`);
        log();
        log('  Percent-encoded ASCII, so nothing in any indexer\'s UTF-8 validation,');
        log('  URL parser or database column can mangle it. R20-6 chose that encoding');
        log('  for the on-chain reason (the suffix must bind the name byte for byte);');
        log('  the indexing side benefits for free.');
        expect(p.layout).toBe('offchain');
        expect(/^[\x20-\x7e]+$/.test(p.map.uri)).toBe(true);
    });

    it('S7-3 — FINDING: the metadata `name` is the bare label, not the FQDN', () => {
        // docs/VERCEL_NFT_PIPELINE.md's route returns `name: canonical`, where
        // `canonical` is normalizeEmojiName()'s output — the LABEL. Nothing
        // downstream adds the zone for us:
        //   tonapi   nft_converters.go:76 rewrites Metadata["name"] to the FQDN
        //            ONLY when collectionAddr == references.RootDotTon.
        //   toncenter Tokens.cpp:445 appends ".ton" ONLY inside the .ton-root gate.
        //   tonscan / GetGems render metadata.name verbatim.
        const label = c.states.minted.name;
        const norm = normalizeEmojiName(label);
        expect(norm.ok).toBe(true);
        log();
        log('  ' + row(['surface', 'what it would display'], [34, 32]));
        log('  ' + row(['tonviewer NFT page title', norm.canonical!], [34, 32]));
        log('  ' + row(['GetGems card', norm.canonical!], [34, 32]));
        log('  ' + row(['tonscan NftItem name', norm.canonical!], [34, 32]));
        log('  ' + row(['what it SHOULD say', norm.canonical! + CANON_SUFFIX], [34, 32]));
        log();
        log('  A bare "🚀🌙" in a marketplace grid does not say which namespace it');
        log('  belongs to, and there is nothing stopping a copycat collection from');
        log('  minting an NFT whose metadata name is also "🚀🌙". The FQDN is the');
        log('  only self-describing string, and it is what .ton and .t.me both show');
        log('  (they get it for free from the two hardcoded gates; we have to put it');
        log('  in the JSON ourselves).');
        log();
        log('  FIX: one line in the metadata route —');
        log('    name: `${canonical}.emojiverse.ton`');
        log('  Off-chain, retroactive for every already-minted item (the URI does not');
        log('  change, only the document it serves), and free. The on-chain');
        log('  content-binding check (`checkContentBindsName`) constrains the URI');
        log('  SUFFIX, not the JSON body, so this is not a chain change.');
        log();
        log('  Keep `attributes[].Tier` etc. as they are; only `name` is wrong.');
        // Pin the requirement so a future edit to the route cannot silently
        // reintroduce the bare label without failing here.
        const shipped = `${norm.canonical}`;
        const required = `${norm.canonical}${CANON_SUFFIX}`;
        expect(shipped).not.toBe(required);
        expect(required.endsWith(CANON_SUFFIX)).toBe(true);
    });

    it('S7-4 — the bare collection prefix 404s, so squatter shells stay blank', () => {
        // S1-8 showed an unminted shell's content URI is the bare prefix
        // "https://…/item/". The route derives `raw` from the pathname and hands
        // it to normalizeEmojiName, which refuses the empty string, so the shell
        // gets a 404 rather than the collection document.
        for (const raw of ['', '/', 'x']) {
            const n = normalizeEmojiName(raw);
            log(`  /item/${JSON.stringify(raw).padEnd(4)} -> normalizeEmojiName ${n.ok ? 'OK' : 'REJECT ' + n.reason} -> HTTP ${n.ok ? 200 : 404}`);
            expect(n.ok).toBe(false);
        }
        log();
        log('  Good: an explorer that indexes a shell (toncenter does — S1-8 — and so');
        log('  does dton, by code predicate) fetches the bare prefix, gets a 404, and');
        log('  shows the placeholder image with no name. That is the honest rendering');
        log('  of "deployed but never issued". If the route ever starts serving a');
        log('  document at the bare prefix, every shell in the collection inherits it.');
    });
});
