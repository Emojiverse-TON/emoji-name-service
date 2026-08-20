/**
 * R30/S1 — toncenter's ton-index-worker, replayed against our real contracts.
 *
 * Source of truth: toncenter/ton-indexer @ eb9fbfa3 (2026-07-17), which VENDORS
 * the production ton-index-worker. (The standalone toncenter/ton-index-worker
 * repo's `main` is 17 months stale at 2f45efa4 — do not audit against it. The
 * two files that matter, Tokens.cpp and parse_token_data.cpp, are byte-different
 * between the two copies.)
 *
 * toncenter is the backbone: `/api/v3/nft/items`, `/api/v3/dns_records`, the
 * address-book `domain` label, and every wallet or dapp that reads toncenter
 * rather than tonapi. Four gates decide whether an account ever reaches the
 * `nft_items` table:
 *
 *   1  get_nft_data must return EXACTLY {t_int,t_int,t_slice,t_slice,t_cell}
 *      (Tokens.cpp:190-191, execute-smc.h:12-21 — depth AND per-slot type)
 *   2  collection.get_nft_address_by_index(index) must equal the item address
 *      (Tokens.cpp:303-318) — else "NFT Item doesn't belong to the referred
 *      collection" and the item is DROPPED, not stored with a warning
 *   3  collection.get_nft_content(index, individual) must be parseable by
 *      parse_token_data (byte-aligned snake, valid UTF-8)
 *   4  a fifth, softer gate decides `dns_entries`: the collection address must
 *      be one of TWO hardcoded constants (Tokens.cpp:259-261, gate at :329)
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell } from '@ton/core';
import { build19, C19 } from '../../round19/conformance/_c19';
import {
    workerNftItem, workerNftCollection, workerDnsEntry, parseTokenData,
    DOT_TON_ROOT_MAINNET, DOT_T_ME_ROOT_MAINNET, get, log, row, short,
} from './_scan';

let c: C19;
beforeAll(async () => { c = await build19(); }, 900_000);

describe('R30/S1 — ton-index-worker NftItemDetectorR', () => {

    it('S1-1 — every one of the nine item states passes all three hard gates', async () => {
        log();
        log('  Tokens.cpp:183 start_up -> :303 verify_with_collection -> :320 get_content');
        log('  ' + row(['state', 'indexed', 'init', 'owner', 'content keys', 'stage that failed'],
                       [12, 8, 6, 14, 22, 30]));
        log('  ' + '-'.repeat(100));
        const bad: string[] = [];
        for (const id of c.order) {
            const st = c.states[id];
            const r = await workerNftItem(c.bc, st.addr);
            log('  ' + row([
                id,
                r.detected ? 'YES' : 'NO',
                String(r.init ?? '-'),
                short(r.owner_address),
                r.content ? Object.keys(r.content).join(',') : '-',
                r.detected ? '' : `${r.stage}: ${r.error}`,
            ], [12, 8, 6, 14, 22, 30]));
            if (!r.detected) bad.push(`${id}: ${r.stage}: ${r.error}`);
        }
        log();
        log('  A "NO" here means the account is absent from toncenter\'s nft_items');
        log('  table entirely — not shown as unknown, ABSENT. /api/v3/nft/items');
        log('  returns nothing for it and every downstream reader sees a bare wallet.');
        expect(bad, bad.join('\n')).toEqual([]);
    });

    it('S1-2 — the index is a 256-bit hash and survives the whole path', async () => {
        const st = c.states.minted;
        const r = await workerNftItem(c.bc, st.addr);
        expect(r.detected).toBe(true);
        log();
        log(`  name        ${st.name}`);
        log(`  index       ${r.index}`);
        log(`  bit length  ${r.index!.toString(2).length}`);
        log(`  == sha256   ${r.index === st.hash}`);
        log();
        log('  Storage width: ton-index-postgres/src/migrate.cpp:326 `index numeric`');
        log('  and :313 `next_item_index numeric` — arbitrary precision, no truncation.');
        log('  Wire width:    ton-index-go index/models/nft.go:32 `Index string`.');
        log('  toncenter therefore round-trips the full 256 bits. VERIFIED LIVE on a');
        log('  .ton domain (same index scheme) at');
        log('  toncenter.com/api/v3/nft/items?collection_address=0:b774…6ccf :');
        log('    "index": "243888483260932203507286670066710751810584302796194698527687689304245627"');
        expect(r.index).toBe(st.hash);
        expect(r.index!.toString(2).length).toBeGreaterThan(200);
    });

    it('S1-3 — verify_with_collection: the derived address matches for all nine', async () => {
        // Tokens.cpp:303. This is the gate that silently deletes a whole
        // collection when a project's get_nft_address_by_index disagrees with
        // how its items were actually deployed.
        log();
        for (const id of c.order) {
            const st = c.states[id];
            const nd = await get(c.bc, st.addr, 'get_nft_data');
            const idx = nd.stack![1].value as bigint;
            const ai = await get(c.bc, c.s.collection, 'get_nft_address_by_index',
                [{ type: 'int', value: idx } as any]);
            const derived = (ai.stack![0].cell as Cell).beginParse().loadAddress();
            log(`  ${id.padEnd(12)} ${derived.equals(st.addr) ? 'MATCH' : 'MISMATCH'}  ${short(st.addr)}`);
            expect(derived.equals(st.addr), id).toBe(true);
        }
    });

    it('S1-4 — get_nft_address_by_index REFUSES the collection\'s own advertised next_item_index', async () => {
        // get_collection_data returns -1 (the ".ton" non-sequential convention).
        // An indexer that reads that field and probes it gets exit 479 from us,
        // exit 5 from the ton-blockchain reference. Neither is catalogued.
        const cd = await workerNftCollection(c.bc, c.s.collection);
        expect(cd.detected).toBe(true);
        expect(cd.next_item_index).toBe(-1n);
        const probes: [string, bigint][] = [['-1 (next_item_index)', -1n], ['-2', -2n], ['0', 0n]];
        log();
        for (const [label, v] of probes) {
            const r = await get(c.bc, c.s.collection, 'get_nft_address_by_index', [{ type: 'int', value: v } as any]);
            log(`  index ${label.padEnd(22)} -> ${r.ok ? 'ok' : `exit ${r.exit}`}`);
        }
        log();
        log('  toncenter never calls it with a negative index (Tokens.cpp:304 passes');
        log('  the index it just read from get_nft_data, always >= 0), so this cannot');
        log('  break indexing. It is a hazard only for a crawler that enumerates.');
        const neg = await get(c.bc, c.s.collection, 'get_nft_address_by_index', [{ type: 'int', value: -1n } as any]);
        expect(neg.ok).toBe(false);
    });

    it('S1-5 — get_nft_content survives parse_token_data byte-alignment and UTF-8', async () => {
        log();
        log('  parse_token_data.cpp:91 t_FullContent.check_tag -> offchain(0x01)');
        log('  :97 parse_snake_data  -> :27 "Not byte aligned" is a HARD reject');
        log('  :102 td::check_utf8   -> :103 "Invalid uri" is a HARD reject');
        log();
        log('  ' + row(['state', 'layout', 'uri'], [12, 10, 62]));
        for (const id of c.order) {
            const st = c.states[id];
            const nd = await get(c.bc, st.addr, 'get_nft_data');
            const idx = nd.stack![1].value as bigint;
            const ind = nd.stack![4].cell as Cell;
            const gc = await get(c.bc, c.s.collection, 'get_nft_content',
                [{ type: 'int', value: idx } as any, { type: 'cell', cell: ind } as any]);
            const parsed = parseTokenData(gc.stack![0].cell as Cell);
            expect(parsed.ok, `${id}: ${(parsed as any).err}`).toBe(true);
            if (parsed.ok) {
                log('  ' + row([id, parsed.layout, parsed.map.uri ?? '(no uri)'], [12, 10, 62]));
                expect(parsed.layout).toBe('offchain');
                expect(typeof parsed.map.uri).toBe('string');
            }
        }
    });

    it('S1-6 — BLOCKER-CLASS BY DESIGN: no dns_entries row, ever', async () => {
        // Tokens.cpp:328 process_domain_and_dns_data:
        //   if (!item_data.collection_address.has_value()
        //       || !(item_data.collection_address.value() == root_address)) return;
        // where root_address is one of exactly two compile-time constants.
        expect(c.s.collection.equals(DOT_TON_ROOT_MAINNET)).toBe(false);
        expect(c.s.collection.equals(DOT_T_ME_ROOT_MAINNET)).toBe(false);

        const r = await workerNftItem(c.bc, c.states.minted.addr);
        expect(r.detected).toBe(true);
        expect(r.dns_entry).toBeUndefined();
        expect(r.content!['domain']).toBeUndefined();

        // …and yet the get-method the gate would have called works perfectly.
        const raw = await workerDnsEntry(c.bc, c.states.minted.addr);
        log();
        log(`  our collection                ${short(c.s.collection)}`);
        log(`  Tokens.cpp:259 .ton root      ${short(DOT_TON_ROOT_MAINNET)}`);
        log(`  Tokens.cpp:261 .t.me root     ${short(DOT_T_ME_ROOT_MAINNET)}`);
        log(`  gate passes?                  NO`);
        log();
        log(`  content["domain"]             ${r.content!['domain'] ?? '(absent)'}`);
        log(`  dns_entries row               ${r.dns_entry ? 'written' : 'NOT WRITTEN'}`);
        log();
        log('  BUT the getter the gate guards answers correctly when called directly:');
        log(`    dnsresolve("\\0", 0) -> resolved_bits 8, records ${raw ? 'parsed' : 'null'}`);
        log(`    wallet record                ${raw?.wallet ? short(raw.wallet) : '(none set on this item)'}`);
        log();
        log('  CONSEQUENCE, exactly:');
        log('   * /api/v3/dns_records?domain=… returns [] for every emoji name');
        log('     (crud_dns.go:25 `FROM dns_entries` — there is no fallback path)');
        log('   * the toncenter address book\'s `domain` field stays null for every');
        log('     wallet that owns one (crud.go:297 selects from dns_entries)');
        log('   * /api/v3/nft/items returns our items with content {"uri":…} where a');
        log('     .ton domain returns content {"domain":"alice.ton"} — VERIFIED LIVE');
        log('   * NOT FIXABLE by any contract change. The gate is an address equality');
        log('     against a compile-time constant. The only fix is a PR to');
        log('     toncenter adding our collection to a list, and the list does not');
        log('     exist yet — it is two `const auto` at Tokens.cpp:259/261, so the PR');
        log('     has to introduce the list as well.');
    });

    it('S1-7 — the collection itself indexes cleanly, including next_item_index = -1', async () => {
        const r = await workerNftCollection(c.bc, c.s.collection);
        log();
        log(`  detected           ${r.detected}`);
        log(`  next_item_index    ${r.next_item_index}`);
        log(`  owner_address      ${short(r.owner_address)}`);
        log(`  collection_content ${JSON.stringify(r.collection_content)}`);
        expect(r.detected).toBe(true);
        expect(r.next_item_index).toBe(-1n);
        expect(r.collection_content!.uri).toContain('http');
    });

    it('S1-8 — an unminted shell inherits the collection base URI verbatim', async () => {
        // Anyone can deploy the derived address with the zero ItemInitState and
        // pay 0.06 GRAM for it. toncenter then indexes it as a real item of our
        // collection, with content = get_nft_content(index, <empty cell>).
        const r = await workerNftItem(c.bc, c.states.shell.addr);
        expect(r.detected).toBe(true);
        const minted = await workerNftItem(c.bc, c.states.minted.addr);
        log();
        log(`  minted uri  ${minted.content!.uri}`);
        log(`  shell  uri  ${r.content!.uri}`);
        log(`  init flag   minted=${minted.init}  shell=${r.init}`);
        log(`  owner       minted=${short(minted.owner_address)}  shell=${short(r.owner_address)}`);
        log();
        log('  The shell resolves to the BARE collection prefix (no name suffix).');
        log('  That URL must 404 or serve a deliberate "unissued" document — if it');
        log('  serves the collection JSON, every squatter shell renders with the');
        log('  collection\'s name and image in every explorer. Off-chain fix.');
        expect(r.init).toBe(false);
        expect(r.owner_address).toBeNull();
        expect(r.content!.uri.endsWith('/')).toBe(true);
    });
});
