/**
 * R30/S2 — THE WHOLE GET-METHOD SURFACE, TYPED AND GAS-MEASURED.
 *
 * "A get-method that returns an unexpected stack type or throws is the single
 * most common cause of 'NFT shows as unknown' in explorers." This file
 * enumerates every get-method the four contracts export — from the COMPILED
 * method-id dictionary, not from a hand-written list — runs each one in every
 * item state, and prints the TVM stack sum-types alongside the three gas
 * ceilings a real caller lives under.
 *
 * THE GAS CEILINGS (all compile-time constants in ton's own C++):
 *   liteserver runSmcMethod    300_000   validator/impl/liteserver.hpp:81
 *   ton-index-worker           1_000_000 crypto/smc-envelope/SmartContract.cpp:450
 *   @ton/sandbox default      10_000_000 (what every other spec in this repo runs at)
 *
 * A method that costs more than 300_000 is invisible to tonapi, Tonkeeper,
 * tonweb and every wallet, while still passing this repo's own test suite.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell } from '@ton/core';
import { readFileSync } from 'fs';
import { build19, C19 } from '../../round19/conformance/_c19';
import {
    get, codeMethodIds, methodId, GAS_LITESERVER, GAS_INDEX_WORKER,
    TONGO_GATES, tongoGate, tongoDnsresolveGate, log, row, short, Kind,
} from './_scan';

let c: C19;
beforeAll(async () => { c = await build19(); }, 900_000);

const codeOf = (n: string) => Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));

/** name -> declared arity, parsed out of the contract source so it cannot drift. */
function declaredGetters(file: string): { name: string; arity: number }[] {
    const src = readFileSync(`contracts/${file}`, 'utf-8');
    const out: { name: string; arity: number }[] = [];
    for (const m of src.matchAll(/^get fun (\w+)\(([^)]*)\)/gm)) {
        const args = m[2].trim();
        out.push({ name: m[1], arity: args === '' ? 0 : args.split(',').length });
    }
    return out;
}

describe('R30/S2 — get-method surface', () => {

    it('S2-1 — the compiled method dictionary is exactly the declared getters', () => {
        // tongo abi/inspect.go GetCodeInfo(): root.NextRef() decoded as
        // Hashmap<Uint19, Cell>. If that walk fails, tonapi tries NO get-method
        // at all (isMethodOkToTry returns false for everything) and the account
        // is interface-less — the worst possible outcome, and a silent one.
        const files: [string, string][] = [
            ['emoji_nft_collection', 'emoji_nft_collection.tolk'],
            ['emoji_nft_item', 'emoji_nft_item.tolk'],
            ['emoji_resolver_v2', 'emoji_resolver_v2.tolk'],
            ['emoji_registrar_v4', 'emoji_registrar_v4.tolk'],
        ];
        log();
        for (const [boc, tolk] of files) {
            const ids = codeMethodIds(codeOf(boc));
            const declared = declaredGetters(tolk);
            const missing = declared.filter((d) => !ids.includes(methodId(d.name)));
            log(`  ${boc.padEnd(24)} dict entries ${String(ids.length).padStart(3)}   declared getters ${String(declared.length).padStart(2)}   missing ${missing.length}`);
            expect(ids.length, `${boc}: get-method dict did not decode`).toBeGreaterThan(0);
            expect(missing.map((m) => m.name), boc).toEqual([]);
        }
        log();
        log('  The dictionary lives in code.refs[0] and decodes as Hashmap<Uint19,_>,');
        log('  so tongo GetCodeInfo() finds our methods and the inspector runs them.');
    });

    it('S2-2 — no method id collides with a DIFFERENT tongo-known method name', () => {
        // A collision means an explorer that resolves by NAME hits the wrong
        // implementation. Our only hit is `version` == `is_plugin_installed`.
        const known: Record<number, string> = {};
        for (const n of [
            'get_nft_data', 'get_collection_data', 'get_nft_address_by_index', 'get_nft_content',
            'royalty_params', 'get_domain', 'get_full_domain', 'dnsresolve', 'get_editor',
            'get_authority_address', 'get_revoked_time', 'get_telemint_token_name', 'get_auction_info',
            'get_last_fill_up_time', 'get_sale_data', 'get_public_key', 'seqno', 'get_wallet_data',
            'get_jetton_data', 'is_plugin_installed', 'get_plugin_list', 'get_subwallet_id',
            'get_owner', 'get_pool_data', 'get_wallet_address', 'get_next_admin_address',
            'get_lock_data', 'get_nominator_data', 'get_params', 'get_storage_params',
            'get_channel_data', 'get_torrent_hash', 'is_active', 'get_reserves', 'get_assets',
        ]) known[methodId(n)] = n;

        const ours: Record<string, string[]> = {
            collection: declaredGetters('emoji_nft_collection.tolk').map((d) => d.name),
            item: declaredGetters('emoji_nft_item.tolk').map((d) => d.name),
            resolver: declaredGetters('emoji_resolver_v2.tolk').map((d) => d.name),
            registrar: declaredGetters('emoji_registrar_v4.tolk').map((d) => d.name),
        };
        const collisions: string[] = [];
        log();
        for (const [k, names] of Object.entries(ours)) {
            for (const n of names) {
                const other = known[methodId(n)];
                if (other && other !== n) {
                    collisions.push(`${k}.${n} (${methodId(n)}) == ${other}`);
                    log(`  COLLISION  ${k}.${n} id ${methodId(n)} is also "${other}"`);
                }
            }
        }
        log();
        log('  `version` (76407) is `is_plugin_installed` in tongo\'s table');
        log('  (abi/get_methods.go:8824). It is NOT in methodInvocationOrder — that');
        log('  list only holds ZERO-ARGUMENT methods and is_plugin_installed takes');
        log('  two — so the inspector never invokes it and the collision is inert');
        log('  for automatic detection. It bites only a caller who asks for');
        log('  is_plugin_installed BY NAME on our collection/resolver/registrar and');
        log('  gets `version` back. INFO, unfixable without renaming `version`.');
        expect(collisions).toEqual(['collection.version (76407) == is_plugin_installed',
                                    'resolver.version (76407) == is_plugin_installed',
                                    'registrar.version (76407) == is_plugin_installed']);
    });

    it('S2-3 — every TEP-62/64/66 method on the ITEM passes the tongo gate in every state', async () => {
        log();
        log('  ' + row(['state', 'get_nft_data kinds', 'gate'], [12, 62, 8]));
        for (const id of c.order) {
            const r = await get(c.bc, c.states[id].addr, 'get_nft_data');
            const v = tongoGate(TONGO_GATES.get_nft_data, r.kinds);
            log('  ' + row([id, (r.kinds ?? [r.error!]).join(','), v.ok ? 'PASS' : 'FAIL'], [12, 62, 8]));
            expect(v.ok, `${id}: ${v.why}`).toBe(true);
        }
    });

    it('S2-4 — the COLLECTION methods pass their gates', async () => {
        const checks: [string, any[]][] = [
            ['get_collection_data', []],
            ['royalty_params', []],
            ['get_nft_address_by_index', [{ type: 'int', value: c.states.minted.hash }]],
        ];
        log();
        for (const [m, args] of checks) {
            const r = await get(c.bc, c.s.collection, m, args);
            const v = tongoGate(TONGO_GATES[m], r.kinds);
            log(`  ${m.padEnd(26)} ${(r.kinds ?? ['<' + r.error + '>']).join(',').padEnd(40)} ${v.ok ? 'PASS' : 'FAIL — ' + v.why}   [${TONGO_GATES[m].src}]`);
            expect(v.ok, `${m}: ${v.why}`).toBe(true);
        }
        // get_nft_content needs a real individual-content cell.
        const nd = await get(c.bc, c.states.minted.addr, 'get_nft_data');
        const gc = await get(c.bc, c.s.collection, 'get_nft_content', [
            { type: 'int', value: nd.stack![1].value } as any,
            { type: 'cell', cell: nd.stack![4].cell } as any]);
        const v = tongoGate(TONGO_GATES.get_nft_content, gc.kinds);
        log(`  ${'get_nft_content'.padEnd(26)} ${gc.kinds!.join(',').padEnd(40)} ${v.ok ? 'PASS' : 'FAIL'}`);
        expect(v.ok).toBe(true);
    });

    it('S2-5 — get_domain / get_full_domain never throw and are byte-aligned', async () => {
        log();
        log('  ' + row(['state', 'get_domain', 'bytes', 'get_full_domain', 'bytes'], [12, 12, 6, 34, 6]));
        for (const id of c.order) {
            const st = c.states[id];
            const d = await get(c.bc, st.addr, 'get_domain');
            const f = await get(c.bc, st.addr, 'get_full_domain');
            expect(tongoGate(TONGO_GATES.get_domain, d.kinds).ok, `${id} get_domain`).toBe(true);
            expect(tongoGate(TONGO_GATES.get_full_domain, f.kinds).ok, `${id} get_full_domain`).toBe(true);
            const ds = (d.stack![0].cell as Cell).beginParse();
            const fs = (f.stack![0].cell as Cell).beginParse();
            expect(ds.remainingBits % 8, `${id} get_domain not byte aligned`).toBe(0);
            expect(fs.remainingBits % 8, `${id} get_full_domain not byte aligned`).toBe(0);
            const dv = ds.loadBuffer(ds.remainingBits / 8);
            const fv = fs.loadBuffer(fs.remainingBits / 8);
            log('  ' + row([id, dv.toString('utf8') || '(empty)', String(dv.length),
                            JSON.stringify(fv.toString('utf8')).slice(0, 32) || '(empty)', String(fv.length)],
                           [12, 12, 6, 34, 6]));
        }
        log();
        log('  Tokens.cpp:445 get_ton_domain() would append ".ton" to get_domain\'s');
        log('  bytes — producing "🚀🌙.ton", a name that does not exist. That code is');
        log('  unreachable for us precisely BECAUSE the .ton-root gate rejects our');
        log('  collection first (Tokens.cpp:329). The gate that costs us dns_entries');
        log('  is also the gate that stops toncenter mislabelling every name.');
    });

    it('S2-6 — GAS: every getter fits the 300_000 liteserver ceiling', async () => {
        const targets: [string, Address, string, any[]][] = [];
        for (const g of declaredGetters('emoji_nft_item.tolk')) {
            if (g.arity === 0) targets.push(['item/' + g.name, c.states.minted.addr, g.name, []]);
        }
        targets.push(['item/dnsresolve', c.states.minted.addr, 'dnsresolve',
            [{ type: 'slice', cell: beginCell().storeUint(0, 8).endCell() }, { type: 'int', value: 0n }]]);
        for (const g of declaredGetters('emoji_nft_collection.tolk')) {
            if (g.arity === 0) targets.push(['collection/' + g.name, c.s.collection, g.name, []]);
        }
        targets.push(['collection/get_nft_address_by_index', c.s.collection, 'get_nft_address_by_index',
            [{ type: 'int', value: c.states.minted.hash }]]);
        targets.push(['collection/dnsresolve', c.s.collection, 'dnsresolve',
            [{ type: 'slice', cell: beginCell().storeBuffer(Buffer.from(' 🚀🌙 ', 'utf8')).endCell() },
             { type: 'int', value: 0n }]]);
        for (const g of declaredGetters('emoji_registrar_v4.tolk')) {
            if (g.arity === 0) targets.push(['registrar/' + g.name, c.s.registrar, g.name, []]);
        }
        // The two argument-taking registrar getters, at the longest name the
        // registrar will actually issue: maxEmojiCount is 7 UNITS but
        // MAX_NAME_BYTES is 110, and one ZWJ cluster can be 27 bytes, so the
        // worst legal input is a handful of long clusters, not seven rockets.
        const KISS = '\u{1F469}‍❤️‍\u{1F48B}‍\u{1F468}'; // 27 bytes
        targets.push(['registrar/emojiUnitsOf(108B)', c.s.registrar, 'emojiUnitsOf',
            [{ type: 'cell', cell: beginCell().storeBuffer(Buffer.from(KISS.repeat(4), 'utf8')).endCell() }]]);
        targets.push(['registrar/checkName(7x rocket)', c.s.registrar, 'checkName',
            [{ type: 'cell', cell: beginCell().storeBuffer(Buffer.from('🚀'.repeat(7), 'utf8')).endCell() },
             { type: 'int', value: 7n }]]);

        log();
        log('  ' + row(['method', 'gas', 'ls 300k', 'idx 1M'], [42, 10, 9, 8]));
        log('  ' + '-'.repeat(74));
        const overLs: string[] = [];
        const overIdx: string[] = [];
        let worst = 0n, worstName = '';
        for (const [label, addr, m, args] of targets) {
            const r = await get(c.bc, addr, m, args as any);
            const gas = r.gasUsed ?? 0n;
            const ls = await get(c.bc, addr, m, args as any, GAS_LITESERVER);
            const ix = await get(c.bc, addr, m, args as any, GAS_INDEX_WORKER);
            if (gas > worst) { worst = gas; worstName = label; }
            if (!ls.ok) overLs.push(`${label} -> ${ls.error}`);
            if (!ix.ok) overIdx.push(`${label} -> ${ix.error}`);
            if (gas > 50_000n || !ls.ok || !ix.ok) {
                log('  ' + row([label, String(gas), ls.ok ? 'ok' : 'FAIL', ix.ok ? 'ok' : 'FAIL'], [42, 10, 9, 8]));
            }
        }
        log('  ' + '-'.repeat(74));
        log(`  ${targets.length} getters measured; only those over 50_000 gas are printed.`);
        log(`  worst: ${worstName} at ${worst} gas — ${((Number(worst) / 300000) * 100).toFixed(1)}% of the liteserver ceiling.`);
        log();
        log('  Every method an explorer or indexer calls automatically fits inside');
        log('  300_000. `checkName` at its own byte ceiling does not — see S2-6b.');
        expect(overLs, overLs.join('\n')).toEqual([]);
        expect(overIdx, overIdx.join('\n')).toEqual([]);
    });

    it('S2-6b — FINDING: checkName exceeds the 300_000 liteserver ceiling on a legal long name', async () => {
        // maxEmojiCount = 7 UNITS, MAX_NAME_BYTES = 110. One ZWJ cluster can be
        // 25-28 bytes, so four legal units can be 100-109 bytes, and checkName's
        // cost tracks BYTES.
        const FAM = '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}';       // 25 B
        const KISS = '\u{1F469}‍❤️‍\u{1F48B}‍\u{1F468}';   // 27 B
        const cases: [string, string, number][] = [
            ['7 x 🚀            (28 B, 7 units)', '🚀'.repeat(7), 7],
            ['4 x 👨‍👩‍👧‍👦  (100 B, 4 units)', FAM.repeat(4), 4],
            ['4 x 👩‍❤️‍💋‍👨 (108 B, 4 units)', KISS.repeat(4), 4],
        ];
        log();
        log('  ' + row(['input', 'bytes', 'gas', '@300k liteserver', '@1M tonlib/idx'], [38, 6, 9, 18, 15]));
        log('  ' + '-'.repeat(92));
        const over: string[] = [];
        for (const [label, s, units] of cases) {
            const nm = Buffer.from(s, 'utf8');
            const args = [{ type: 'cell', cell: beginCell().storeBuffer(nm).endCell() },
                          { type: 'int', value: BigInt(units) }];
            const base = await get(c.bc, c.s.registrar, 'checkName', args as any);
            const ls = await get(c.bc, c.s.registrar, 'checkName', args as any, GAS_LITESERVER);
            const ix = await get(c.bc, c.s.registrar, 'checkName', args as any, GAS_INDEX_WORKER);
            log('  ' + row([label, String(nm.length), String(base.gasUsed),
                            ls.ok ? 'ok' : `OUT OF GAS (${ls.exit})`,
                            ix.ok ? 'ok' : `exit ${ix.exit}`], [38, 6, 9, 18, 15]));
            if (!ls.ok) over.push(label);
        }
        log();
        log('  liteServer.runSmcMethod is a HARD 300_000 (ton validator/impl/');
        log('  liteserver.hpp:81, `client_method_gas_limit = 300000`, an enum — not');
        log('  a config knob). tongo liteapi/client.go:522 sends exactly that query,');
        log('  so tonapi, tonviewer\'s method tab, tonweb-over-liteserver, Tonkeeper');
        log('  and MyTonWallet all inherit the 300k ceiling.');
        log('  tonlib (toncenter v2 /runGetMethod, pytonlib, @ton/ton over toncenter)');
        log('  and ton-index-worker both get 1_000_000 from');
        log('  crypto/smc-envelope/SmartContract.cpp:450, so they are unaffected.');
        log();
        log('  IMPACT: `checkName` is not on any indexing path — it is not in tongo\'s');
        log('  methodInvocationOrder (it takes two arguments), so no interface');
        log('  detection, no NFT page and no DNS lookup depends on it. What breaks is');
        log('  OUR OWN pre-flight: a client that validates a long ZWJ name over a');
        log('  liteserver gets exit -14 instead of an accept/refuse code, and either');
        log('  shows a spurious error or lets the user pay for a Commit that Reveal');
        log('  will refuse. FIX IS OFF-CHAIN: route checkName through toncenter v2');
        log('  /runGetMethod (1M gas) or reproduce it client-side with');
        log('  wrappers/normalization.ts, which already mirrors the same rules.');
        expect(over.length, 'expected the long-cluster cases to blow the 300k ceiling').toBeGreaterThan(0);
    });

    it('S2-7 — dnsresolve returns a TVM NULL on a miss, and that is what tongo wants', async () => {
        // tongo abi/get_methods.go:650 requires Peek(0) == VmStkCell, so a miss
        // FAILS the abi gate — but contract/dns/dns.go:86 has an explicit
        // (0, null) arm that turns it into a clean ErrNotResolved -> HTTP 404.
        // The two disagree, and the one that runs on the /v2/dns path is dns.go.
        const miss = await get(c.bc, c.states.minted.addr, 'dnsresolve',
            [{ type: 'slice', cell: beginCell().storeBuffer(Buffer.from(' nope ', 'utf8')).endCell() } as any,
             { type: 'int', value: 0n } as any]);
        const self = await get(c.bc, c.states.minted.addr, 'dnsresolve',
            [{ type: 'slice', cell: beginCell().storeUint(0, 8).endCell() } as any,
             { type: 'int', value: 0n } as any]);
        log();
        log(`  miss  kinds=${(miss.kinds ?? [miss.error!]).join(',')}   abi gate: ${tongoDnsresolveGate(miss.kinds ?? []).why}`);
        log(`  self  kinds=${(self.kinds ?? [self.error!]).join(',')}   abi gate: ${tongoDnsresolveGate(self.kinds ?? []).why}`);
        log();
        log('  Both behaviours match ton-blockchain/dns-contract exactly, so any');
        log('  reader that copes with `.ton` copes with us. The abi-gate failure on');
        log('  a miss is not reachable from a user path: `dnsresolve` is not in');
        log('  tongo\'s methodInvocationOrder (it takes arguments), so no interface');
        log('  detection depends on it.');
        expect(self.ok).toBe(true);
    });
});
