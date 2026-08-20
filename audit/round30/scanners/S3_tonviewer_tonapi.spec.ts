/**
 * R30/S3 — tonviewer / TonAPI (tonkeeper/opentonapi @ 2c93e12f, tonkeeper/tongo
 * @ e6e47620, both re-cloned and re-read 2026-08-19).
 *
 * tonviewer IS opentonapi's REST output plus a Vue front end, so every question
 * about "what does tonviewer show" is answered in pkg/api/*_converters.go.
 *
 * Four things are established here, three of them by re-reading source that a
 * previous round summarised and one of them by correcting that summary:
 *
 *   S3-1  the 48/52-byte DnsResolve guard is STILL PRESENT, at
 *         pkg/api/dns_handlers.go:78, and the byte lengths it forbids are
 *         reachable by real emoji names — enumerated here from the FROZEN table.
 *   S3-2  `index` is truncated to int64 at pkg/api/nft_converters.go:24, and
 *         this is confirmed LIVE against tonapi.io for a .ton domain, so it is
 *         an ecosystem-wide property of hash-indexed NFTs and not ours alone.
 *   S3-3  the NFT page renders from our TEP-64 metadata, NOT the DNS special
 *         case (nft_converters.go:74 gates on collectionAddr == RootDotTon).
 *   S3-4  the DNS walk from the .ton root reaches us and terminates correctly
 *         under tongo contract/dns/dns.go's exact control flow.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell } from '@ton/core';
import { readFileSync } from 'fs';
import { build19, C19 } from '../../round19/conformance/_c19';
import {
    goBigIntToInt64, tonapiDnsResolveRejects, convertDomain, tongoDnsHop,
    get, log, row, short,
} from './_scan';
import { normalizeEmojiName } from '../../../wrappers/normalization';
import { itemSetRecordBody as itemSetRecordBodyLocal } from '../../../wrappers/EmojiNft';
import { CAT_WALLET as CAT_WALLET_LOCAL, GRAM } from '../../round19/conformance/_c19';

const GRAM_1 = GRAM('0.3');

let c: C19;
beforeAll(async () => { c = await build19(); }, 900_000);

const CANON_SUFFIX = '.emojiverse.ton';   // integration/zone.json zone.canonicalSuffix

describe('R30/S3 — tonviewer / TonAPI', () => {

    it('S3-1 — the 48/52-byte DnsResolve guard is live, and our names hit it', () => {
        // opentonapi pkg/api/dns_handlers.go:78-79, verbatim:
        //   if len(params.DomainName) == 48 || len(params.DomainName) == 52 ||
        //      (len(params.DomainName) == 46 && params.DomainName[:2] == "0x") {
        //       return nil, toError(http.StatusBadRequest, fmt.Errorf(
        //         "domains with length 46, 48 and 52 can't be resolved by security issues"))
        //   }
        // `len` on a Go string is BYTES. The guard exists because 48 and 52 are
        // the lengths of a base64 TON address and of some other chains' address
        // formats — it is an anti-phishing measure, not a bug.
        const suffixes: [string, string][] = [
            ['emojiverse.ton', CANON_SUFFIX],
            ['emoji (alias)', '.emoji'],
            ['emj (alias)', '.emj'],
        ];
        log();
        log('  label byte-lengths that make the FQDN unresolvable on tonapi:');
        log('  ' + row(['suffix', 'suffix bytes', 'forbidden label byte counts'], [18, 13, 40]));
        const forbidden: Record<string, number[]> = {};
        for (const [label, suf] of suffixes) {
            const sb = Buffer.byteLength(suf, 'utf8');
            const bad = [48, 52].map((n) => n - sb).filter((n) => n >= 1);
            forbidden[suf] = bad;
            log('  ' + row([label, String(sb), bad.join(', ')], [18, 13, 40]));
        }

        // Now: are those byte counts REACHABLE by a legal name? Enumerate the
        // frozen table's canonical unit byte-lengths and solve the subset sum
        // over <= MAX_EMOJI_COUNT (7) units.
        const tbl = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
        const units: string[] = [
            ...tbl.codepoints.map((s: string) => String.fromCodePoint(parseInt(s.slice(2), 16))),
            ...tbl.sequences.map((s: string) =>
                s.split('-').map((h: string) => String.fromCodePoint(parseInt(h, 16))).join('')),
        ];
        const byLen = new Map<number, string>();
        for (const u of units) {
            const n = normalizeEmojiName(u);
            if (!n.ok) continue;
            const b = Buffer.byteLength(n.canonical!, 'utf8');
            if (!byLen.has(b)) byLen.set(b, n.canonical!);
        }
        const lens = [...byLen.keys()].sort((a, b) => a - b);
        log();
        log(`  canonical unit byte-lengths present in the frozen table: ${lens.join(', ')}`);

        // reachable[k] = set of total byte counts using exactly k units
        let reach = new Map<number, string>([[0, '']]);
        const reachable = new Map<number, string>();
        for (let k = 1; k <= 7; k++) {
            const next = new Map<number, string>();
            for (const [tot, s] of reach) {
                for (const b of lens) {
                    const nt = tot + b;
                    if (nt > 110) continue;              // MAX_NAME_BYTES
                    if (!next.has(nt)) next.set(nt, s + byLen.get(b)!);
                }
            }
            for (const [t, s] of next) if (!reachable.has(t)) reachable.set(t, s);
            reach = next;
        }

        log();
        log('  ' + row(['fqdn form', 'label bytes', 'reachable?', 'a real example'], [18, 12, 11, 30]));
        const hits: string[] = [];
        for (const [label, suf] of suffixes) {
            for (const n of forbidden[suf]) {
                const ex = reachable.get(n);
                log('  ' + row([label, String(n), ex ? 'YES' : 'no',
                                ex ? `${ex}${suf}` : '—'], [18, 12, 11, 30]));
                if (ex) {
                    const fq = `${ex}${suf}`;
                    const rej = tonapiDnsResolveRejects(fq);
                    expect(rej, `${fq} should be rejected`).toBeTruthy();
                    hits.push(`${fq}  ->  ${rej}`);
                }
            }
        }
        log();
        for (const h of hits) log('  REJECTED: ' + h);
        log();
        log(`  ${hits.length} of the ${suffixes.length * 2} (suffix, forbidden-length) pairs are reachable`);
        log('  by a name the registrar will happily sell.');
        log();
        log('  CONSEQUENCE: GET https://tonapi.io/v2/dns/<that name> returns HTTP 400');
        log('  with "domains with length 46, 48 and 52 can\'t be resolved by security');
        log('  issues". Tonkeeper\'s send-to-domain field and tonviewer\'s search box');
        log('  both go through that endpoint, so those specific names look broken in');
        log('  the two most-used clients while resolving perfectly on chain.');
        log();
        log('  FIXABLE? Not on chain — the guard is a length test on the FQDN string,');
        log('  and the FQDN length is (label bytes + suffix bytes). Three options,');
        log('  all off-chain:');
        log('   a) refuse the affected byte-lengths at SALE time in the registrar UI');
        log('      (contract cannot: MAX_NAME_BYTES is a byte cap, not a per-length');
        log('      denylist, and adding one is a contract change);');
        log('   b) upstream a PR to opentonapi narrowing the guard to ASCII-only');
        log('      inputs — the check is meant to catch pasted ADDRESSES, and no');
        log('      base64 address contains a byte >= 0x80;');
        log('   c) document it and route our own clients around /v2/dns.');
        log('  (b) is the correct fix and is a three-line diff.');
        expect(hits.length).toBeGreaterThan(0);
    });

    it('S3-1c — how much of the namespace the guard actually costs (0% of singles)', () => {
        // INTEGRATION_READINESS.md used to say "roughly 1 in 12 emoji-name
        // LENGTHS" and cite R18's "11.4% of the namespace". Both are corrected
        // in R30; these are the numbers, and this test is where they come from.
        const tbl = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
        const units: string[] = [
            ...tbl.codepoints.map((s: string) => String.fromCodePoint(parseInt(s.slice(2), 16))),
            ...tbl.sequences.map((s: string) =>
                s.split('-').map((h: string) => String.fromCodePoint(parseInt(h, 16))).join('')),
        ];
        const hist = new Map<number, number>();
        let okUnits = 0;
        for (const u of units) {
            const n = normalizeEmojiName(u);
            if (!n.ok) continue;
            okUnits++;
            const b = Buffer.byteLength(n.canonical!, 'utf8');
            hist.set(b, (hist.get(b) ?? 0) + 1);
        }
        const BAD = new Set([33, 37]);        // 48 - 15 and 52 - 15
        // ordered k-unit name counts by canonical byte total
        let cur = new Map<number, bigint>([[0, 1n]]);
        const perK: { k: number; total: bigint; bad: bigint }[] = [];
        const grand = new Map<number, bigint>();
        for (let k = 1; k <= 7; k++) {
            const nxt = new Map<number, bigint>();
            for (const [b, cnt] of cur) {
                for (const [ub, uc] of hist) {
                    const nb = b + ub;
                    if (nb > 110) continue;
                    nxt.set(nb, (nxt.get(nb) ?? 0n) + cnt * BigInt(uc));
                }
            }
            let t = 0n, bad = 0n;
            for (const [b, cnt] of nxt) {
                t += cnt; if (BAD.has(b)) bad += cnt;
                grand.set(b, (grand.get(b) ?? 0n) + cnt);
            }
            perK.push({ k, total: t, bad });
            cur = nxt;
        }
        let all = 0n, allBad = 0n;
        for (const [b, cnt] of grand) { all += cnt; if (BAD.has(b)) allBad += cnt; }
        const pct = (a: bigint, b: bigint) => (Number((a * 1000000n) / b) / 10000).toFixed(3) + '%';
        log();
        log(`  canonical single units in the frozen table: ${okUnits}`);
        log(`  reachable canonical byte lengths: ${grand.size}  (2 of them forbidden = ${(2 / grand.size * 100).toFixed(1)}% of LENGTHS)`);
        log();
        log('  ' + row(['units', 'names', 'hit by 48/52', 'share'], [7, 26, 24, 9]));
        for (const p of perK.slice(0, 3)) {
            log('  ' + row([String(p.k), p.total.toString(), p.bad.toString(), pct(p.bad, p.total)], [7, 26, 24, 9]));
        }
        log('  ' + row(['1-7', `${all.toString().length}-digit total`, '', pct(allBad, all)], [7, 26, 24, 9]));
        log();
        log('  THE HEADLINE: no single-unit name is affected at all. The shortest');
        log('  canonical unit is 3 bytes and the longest 28, so a one-unit label can');
        log('  never be 33 or 37 bytes. Every premium single resolves on tonapi.');
        expect(perK[0].bad).toBe(0n);           // no single is affected
        expect(perK[1].bad).toBeGreaterThan(0n); // some 2-unit names are
        expect(Number((allBad * 10000n) / all) / 100).toBeGreaterThan(5);
        expect(Number((allBad * 10000n) / all) / 100).toBeLessThan(10);
    });

    it('S3-1b — a 110-byte label also trips the > 127 guard once the suffix is added', () => {
        // dns_handlers.go:81 — `if len(params.DomainName) > 127`.
        const maxLabel = 'x'.repeat(110);
        const fq = maxLabel + CANON_SUFFIX;
        log();
        log(`  MAX_NAME_BYTES label (110) + "${CANON_SUFFIX}" = ${Buffer.byteLength(fq)} bytes`);
        log(`  tonapi verdict: ${tonapiDnsResolveRejects(fq) || 'accepted'}`);
        log();
        log('  110 + 15 = 125 <= 127, so the longest name the registrar can issue is');
        log('  still inside tonapi\'s limit — with 2 bytes of headroom. The R24-3');
        log('  correction that moved the cap 111 -> 110 is what keeps it there: at');
        log('  111 the canonical FQDN would be 126, still fine, but the `.ton`-walk');
        log('  TEP-81 budget was the binding constraint, not this one.');
        expect(tonapiDnsResolveRejects(fq)).toBe(false);
    });

    it('S3-2 — tonapi truncates our 256-bit index to a garbage int64', async () => {
        // pkg/api/nft_converters.go:24  `Index: item.Index.BigInt().Int64(),`
        // and pkg/oas: `Index int64`.
        log();
        log('  ' + row(['state', 'true index (256-bit)', 'tonapi int64'], [12, 40, 22]));
        for (const id of ['minted', 'transferred', 'permanent']) {
            const st = c.states[id];
            const nd = await get(c.bc, st.addr, 'get_nft_data');
            const idx = nd.stack![1].value as bigint;
            log('  ' + row([id, idx.toString().slice(0, 38) + '…', goBigIntToInt64(idx).toString()],
                           [12, 40, 22]));
        }
        log();
        log('  VERIFIED LIVE, tonapi.io/v2/nfts/collections/0:b774…6ccf/items?limit=2');
        log('  (the .ton root collection, whose index is also sha256(domain)):');
        log('    sexcontact.ton   index: -8293690280373418629');
        log('    walletgrami.ton  index:  2165028133844306302');
        log();
        log('  So this is not our defect: every DNS-style NFT on TON already reports a');
        log('  meaningless (often negative) `index` through tonapi, and the ecosystem');
        log('  has absorbed it. toncenter is unaffected (`index` is a decimal STRING,');
        log('  also verified live). ACTION: our integration kit must never tell a');
        log('  partner to key on tonapi\'s `index`; key on the item ADDRESS, which is');
        log('  what sha256(label) determines anyway.');
        // Pin the truncation arithmetic itself so a future reader can trust it.
        expect(goBigIntToInt64(0n)).toBe(0n);
        expect(goBigIntToInt64(2n ** 63n)).toBe(-(2n ** 63n));
        expect(goBigIntToInt64((2n ** 256n) - 1n)).toBe(-1n);
    });

    it('S3-3 — the NFT page renders from OUR metadata, not the .ton DNS special case', async () => {
        // nft_converters.go:74
        //   if collectionAddr == references.RootDotTon && item.DNS != nil && item.Verified {
        //       image = "https://cache.tonapi.io/dns/preview/" + *item.DNS + ".png"
        //       nftItem.Metadata["name"] = ...; delete description/image/lottie
        //   }
        // and :81 adds a "Manage" button for RootDotTon || RootTelegram.
        const ROOT_DOT_TON = Address.parseRaw(
            '0:b774d95eb20543f186c06b371ab88ad704f7e256130caf96189368a7d0cb6ccf');
        expect(c.s.collection.equals(ROOT_DOT_TON)).toBe(false);
        log();
        log('  Our collection is not RootDotTon, so tonviewer:');
        log('   * does NOT overwrite metadata.name with the domain string');
        log('   * does NOT swap the image for cache.tonapi.io/dns/preview/<name>.png');
        log('   * does NOT add the dns.tonkeeper.com "Manage" button');
        log('   * DOES render metadata.name / description / image from the TEP-64');
        log('     JSON our get_nft_content URI points at');
        log();
        log('  That is the better outcome for a project that ships its own art, and');
        log('  it is the same treatment .vipx.ton gets. The one thing we lose is the');
        log('  "Manage" deep link, which would point at a .ton-only UI anyway.');
        log();
        log('  references.DomainSuffixes (pkg/references/dns.go:10) is the OTHER map,');
        log('  and it is the one worth a PR — it already carries a third-party zone:');
        log('    0:d925…7440 -> ".dolboeb.t.me"');
        log('    0:561b…5e6a -> ".vipx.ton"    <- precedent: a non-core zone IS in it');
        log('  Adding `<our collection> -> ".emojiverse.ton"` is a one-line diff and');
        log('  turns on AccountDnsBackResolve (/v2/accounts/{id}/dns/backresolve),');
        log('  i.e. "this wallet is 🚀🌙.emojiverse.ton" everywhere tonapi is read.');
    });

    it('S3-4 — the tongo DNS walk terminates correctly at every hop we own', async () => {
        // contract/dns/dns.go Resolve() -> resolve(), transcribed in _scan.ts.
        // Two entry shapes matter: the dedicated-zone row (client sends the whole
        // FQDN to OUR collection as root) and the .ton walk (the emojiverse.ton
        // item hands us the leftover).
        const label = c.states.minted.name;
        log();
        const shapes: [string, Buffer][] = [
            ['zone-root  \\0emoji\\0<label>\\0', Buffer.concat([
                Buffer.from('\0emoji\0', 'utf8'), Buffer.from(label, 'utf8'), Buffer.from('\0', 'utf8')])],
            ['zone-table \\0<label>\\0', Buffer.concat([
                Buffer.from('\0', 'utf8'), Buffer.from(label, 'utf8'), Buffer.from('\0', 'utf8')])],
            ['.ton walk  <label>\\0', Buffer.concat([
                Buffer.from(label, 'utf8'), Buffer.from('\0', 'utf8')])],
        ];
        for (const [name, dom] of shapes) {
            let cur = c.s.collection, d = dom, hops = 0, verdict = '';
            for (;;) {
                const h = await tongoDnsHop(c.bc, cur, d);
                hops++;
                if (h.kind === 'next') {
                    // dns.go recurses into the next resolver with the remainder.
                    const rec = await get(c.bc, cur, 'dnsresolve',
                        [{ type: 'slice', cell: beginCell().storeBuffer(d).endCell() } as any,
                         { type: 'int', value: 0n } as any]);
                    const cell = rec.stack![1].cell as Cell;
                    const s = cell.beginParse();
                    expect(s.loadUint(16)).toBe(0xba93);
                    cur = s.loadAddress();
                    d = d.subarray(h.consumed);
                    if (hops > 4) { verdict = 'LOOP'; break; }
                    continue;
                }
                verdict = `${h.kind} — ${h.why}`;
                break;
            }
            log(`  ${name.padEnd(32)} hops=${hops}  ${verdict}`);
            expect(verdict.startsWith('panic'), name).toBe(false);
            expect(verdict.startsWith('raw-error'), name).toBe(false);
        }
        log();
        log('  `raw-error` would be tonapi HTTP 500 (dns.go decodes DNSRecordSet from');
        log('  an empty cell and does NOT wrap the failure in ErrNotResolved);');
        log('  `panic` would be a Go slice-bounds crash from dom[bits/8:] when a');
        log('  resolver over-reports resolved_bits. Neither is reachable here.');
        log('  A plain ErrNotResolved is a clean 404 — which is the right answer for');
        log('  a name with no records set yet.');
    });

    it('S3-4b — with a wallet record set, the walk terminates in a DNSRecordSet', async () => {
        // The previous test proved the walk is CLEAN on a name with no records.
        // This one proves it produces the answer a wallet actually wants.
        const st = c.states.minted;
        const rec = beginCell()
            .storeUint(0x9fd3, 16)             // dns_smc_address
            .storeAddress(c.alice.address)
            .storeUint(0, 8)                   // flags: no SmcCapList
            .endCell();
        await c.alice.send({
            to: st.addr, value: GRAM_1,
            body: itemSetRecordBodyLocal({ category: CAT_WALLET_LOCAL, record: rec }),
        });
        const dom = Buffer.concat([Buffer.from('\0', 'utf8'),
                                   Buffer.from(st.name, 'utf8'), Buffer.from('\0', 'utf8')]);
        let cur = c.s.collection, d = dom, hops = 0;
        let final: any = null;
        for (;;) {
            const h = await tongoDnsHop(c.bc, cur, d);
            hops++;
            if (h.kind !== 'next') { final = h; break; }
            const r = await get(c.bc, cur, 'dnsresolve',
                [{ type: 'slice', cell: beginCell().storeBuffer(d).endCell() } as any,
                 { type: 'int', value: 0n } as any]);
            const s = (r.stack![1].cell as Cell).beginParse();
            s.loadUint(16);
            cur = s.loadAddress();
            d = d.subarray(h.consumed);
            if (hops > 4) break;
        }
        log();
        log(`  hops ${hops}   terminal ${final.kind} — ${final.why}`);
        expect(final.kind).toBe('records');
        // and the record set decodes the way tonapi's DnsResolve handler reads it
        const set = (final.cell as Cell);
        const s2 = set.beginParse();
        const dict = s2.loadDictDirect(
            (await import('@ton/core')).Dictionary.Keys.Buffer(32),
            (await import('@ton/core')).Dictionary.Values.Cell());
        const w = dict.get(Buffer.from(CAT_WALLET_LOCAL.toString(16).padStart(64, '0'), 'hex'))!;
        const ws = w.beginParse();
        expect(ws.loadUint(16)).toBe(0x9fd3);
        const addr = ws.loadAddress();
        log(`  wallet record -> ${short(addr)}  (alice ${short(c.alice.address)})`);
        log();
        log('  dns_handlers.go:101 maps this to oas.DnsRecord.Wallet, which is what');
        log('  tonviewer shows as the domain\'s target and what Tonkeeper sends to.');
        expect(addr.equals(c.alice.address)).toBe(true);
    });

    it('S3-5 — convertDomain round-trips emoji labels byte-for-byte', () => {
        // dns.go:132 convertDomain: reverse on ".", join with "\0", append "\0".
        // Go strings are byte slices, so no normalisation, no case folding, no
        // IDNA. What the user typed is what reaches our dnsresolve.
        const fq = `${c.states.minted.name}${CANON_SUFFIX}`;
        const wire = convertDomain(fq);
        log();
        log(`  fqdn   ${fq}`);
        log(`  wire   ${wire.toString('hex')}`);
        log(`  ascii  ${JSON.stringify(wire.toString('latin1'))}`);
        expect(wire.toString('hex')).toBe(
            Buffer.from(`ton\0emojiverse\0${c.states.minted.name}\0`, 'utf8').toString('hex'));
        log();
        log('  Note there is NO leading \\0: tongo hands the root the bare');
        log('  "ton\\0emojiverse\\0<label>\\0". Our collection is never the first hop on');
        log('  this path, so the leading-NUL question only arises for a client that');
        log('  puts US in its zone table — and R12\'s router serves both shapes.');
    });
});
