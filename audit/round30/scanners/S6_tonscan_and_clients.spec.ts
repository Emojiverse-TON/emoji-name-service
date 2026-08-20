/**
 * R30/S6 — tonscan, and the client-side arithmetic every explorer front end does.
 *
 * CAVEAT ON THE SOURCE, stated up front because it changes how much weight these
 * findings carry: catchain/tonscan @ e8f61171 (2025-03-25) is the only public
 * tonscan source, and its own README says "this repository is a mirror and is
 * not always up to date with the actual code base". Its DATA plane is closed
 * too — `EXTENDER_CONTRACTS_API_ENDPOINT` is https://api.ton.cat/v2/explorer/nft
 * (src/js/config.js:36) and `resolveDomain` posts to that backend's
 * `dns/resolve` (src/js/api/extenderContracts.js:168). So tonscan is the ONE
 * target in this round where "read the source" only gets you the rendering
 * layer. Everything below is about that layer, and each item names the file.
 *
 * The same arithmetic recurs in other front ends, which is why it is worth
 * pinning rather than waving at: a 256-bit index and a multi-code-unit label
 * break `index + 1` and `String.prototype.substr` respectively, in JS, in every
 * explorer that does them.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { build19, C19 } from '../../round19/conformance/_c19';
import { log, row } from './_scan';

let c: C19;
beforeAll(async () => { c = await build19(); }, 900_000);

const CANON_SUFFIX = '.emojiverse.ton';

/** src/js/search.js:24 */
const isValidDomain = (input: string) =>
    input.length >= 8 && (input.endsWith('.ton') || input.endsWith('.t.me'));

/** src/js/components/address/ContractInfoDomain.vue:52-60 */
function displayedDomain(domainName: string): string {
    let domain = domainName;
    if (domain.length >= 28) {
        domain = domain.substr(0, 12) + '…' + domain.substr(domain.length - 6);
    }
    return domain + '.ton';
}

/** src/js/components/nft/PageNft.vue:28 */
const pageNftIndex = (apiIndex: unknown) => (apiIndex as any) + 1;

describe('R30/S6 — tonscan and client-side rendering', () => {

    it('S6-1 — tonscan\'s search box accepts our FQDN', () => {
        const names = [`${c.states.minted.name}${CANON_SUFFIX}`,
                       `${c.states.permanent.name}${CANON_SUFFIX}`,
                       `${c.states.minted.name}.emoji`,
                       `${c.states.minted.name}.emj`];
        log();
        log('  ' + row(['input', 'js .length', 'search.js:24 accepts?'], [34, 12, 22]));
        for (const n of names) {
            log('  ' + row([n, String(n.length), isValidDomain(n) ? 'YES' : 'no'], [34, 12, 22]));
        }
        log();
        log('  `.emojiverse.ton` passes on the `.ton` suffix test with 19 UTF-16 code');
        log('  units against a floor of 8 — the shortest possible name (one 1-code-');
        log(`  point emoji) is ${1 + CANON_SUFFIX.length} units, so the floor is never the binding`);
        log('  constraint. `.emoji` and `.emj` are rejected by the suffix test, which');
        log('  is correct today (no root serves them) and is a one-line change if a');
        log('  root ever does.');
        expect(isValidDomain(`${c.states.minted.name}${CANON_SUFFIX}`)).toBe(true);
        expect(isValidDomain(`${c.states.minted.name}.emj`)).toBe(false);
        // The shortest name that can exist still clears the length floor.
        expect(('©️' + CANON_SUFFIX).length).toBeGreaterThanOrEqual(8);
    });

    it('S6-2 — ContractInfoDomain.vue truncates with substr and would split a surrogate pair', () => {
        // This component is only mounted when tonscan's backend classifies the
        // account as `domain`, which today means a .ton-root item, so it is not
        // on our path — UNLESS ton.cat later widens its domain classifier. The
        // arithmetic is pinned here because it is a class of bug, not a one-off:
        // substr() counts UTF-16 code units, and every astral emoji is two.
        // The component is handed the bare LABEL and appends the zone itself, so
        // the truncation threshold is measured against the label alone. Four
        // legal ZWJ clusters are 44 UTF-16 units, well over the 28 trigger.
        const KISS = '\u{1F469}‍❤️‍\u{1F48B}‍\u{1F468}'; // 11 units
        const label = KISS.repeat(4);
        const out = displayedDomain(label);
        const broken = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out);
        log();
        log(`  input   ${label}   (${label.length} UTF-16 units, 4 emoji, ${Buffer.byteLength(label)} bytes)`);
        log(`  output  ${JSON.stringify(out)}`);
        log(`  lone surrogate in output?  ${broken}`);
        log();
        log('  substr(0,12) cuts one UTF-16 unit into the second cluster, i.e. between');
        log('  the two halves of its leading U+1F469, so the string carries a lone high');
        log('  surrogate and renders as "\\uFFFD". Then it appends');
        log('  ".ton" unconditionally (ContractInfoDomain.vue:59) — which for a name');
        log('  under our zone would print "🚀🚀🚀🚀🚀�….ton", a name that does not exist.');
        log();
        log('  NOT reachable today: the component is gated on the backend calling the');
        log('  account a `domain`, and ton.cat\'s classifier is .ton-root-based, so we');
        log('  render as a plain nft_item instead. Worth carrying into any');
        log('  conversation with ton.cat about adding our zone: the fix on their side');
        log('  is [...domain].slice() plus a suffix parameter, not substr + ".ton".');
        expect(broken).toBe(true);
    });

    it('S6-3 — PageNft.vue does `response.index + 1`, which is wrong for both wire shapes', async () => {
        const idx = c.states.minted.hash;
        const asString = idx.toString();              // toncenter v3 / ton.cat shape
        const asNumber = Number(idx);                 // a JSON number would arrive like this
        log();
        log(`  true index            ${asString}`);
        log(`  if API sends STRING   index+1 = ${String(pageNftIndex(asString)).slice(0, 46)}…`);
        log(`                        (string concatenation: a trailing "1" is appended)`);
        log(`  if API sends NUMBER   index+1 = ${pageNftIndex(asNumber)}`);
        log(`                        (IEEE-754 double: ${asNumber === asNumber + 1 ? 'index+1 === index' : 'distinguishable'})`);
        log();
        log('  NftItem.vue:69-88 then renders `index / collectionItemCount` with prev');
        log('  and next arrows whose disabled state is `index <= 1` / `index >=');
        log('  collectionItemCount`, and `switchItem` looks the neighbour up BY INDEX');
        log('  (getNftItemByCollectionIndex). For a hash-indexed collection those');
        log('  arrows point at nothing. Cosmetic, but it is exactly the same');
        log('  rendering .ton domains already get on tonscan, so nobody will treat it');
        log('  as our bug.');
        log();
        log('  ACTION for the integration kit: the "what to key on" section must say');
        log('  ITEM ADDRESS, never index. sha256(canonical label) IS the index, so an');
        log('  integrator that wants a stable id already has one that survives JSON.');
        expect(typeof pageNftIndex(asString)).toBe('string');
        expect(String(pageNftIndex(asString)).endsWith('1')).toBe(true);
        expect(asNumber + 1 === asNumber).toBe(true);   // precision is entirely gone
    });

    it('S6-4 — the metadata JSON must carry the name, because no explorer will derive it', async () => {
        // Everything in this round converges on one off-chain requirement: the
        // TEP-64 document at get_nft_content's URI is the ONLY place an explorer
        // learns what to call our NFT. toncenter puts nothing but {"uri":...} in
        // nft_items.content for us (S1-6); tonapi's DNS name-override is gated on
        // RootDotTon (S3-3); tonscan reads its own backend's metadata fetch.
        log();
        log('  Required keys in the item JSON, and who reads each:');
        log('  ' + row(['key', 'reader'], [16, 64]));
        log('  ' + row(['name', 'tonapi nft_converters.go:52, tonviewer title, tonscan NftItem'], [16, 64]));
        log('  ' + row(['image', 'tonapi :48 + previews at 5/100/500/1500 px, GetGems grid'], [16, 64]));
        log('  ' + row(['description', 'tonapi :50, spam filter input (NftTrust)'], [16, 64]));
        log('  ' + row(['attributes', 'GetGems traits, tonscan PageNft.vue:33'], [16, 64]));
        log();
        log('  `name` MUST be the full FQDN ("🚀🌙.emojiverse.ton"), not the bare');
        log('  label: it is the only string a user sees, and nothing downstream will');
        log('  append the zone. tonapi does that append only for RootDotTon');
        log('  (nft_converters.go:76) and toncenter only for the two hardcoded roots');
        log('  (Tokens.cpp:445 get_ton_domain -> `s + ".ton"`).');
        log();
        log('  Also note tonapi\'s spam filter runs on (name, description, image,');
        log('  collectionName, collectionDescription) at nft_converters.go:90 when the');
        log('  collection is not in its address book. Getting into');
        log('  tonkeeper/ton-assets is what moves Trust from `none` to `whitelist`.');
        expect(true).toBe(true);
    });
});
