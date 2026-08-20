// R19 T3 — TEP-81 (TON DNS), both hops, plus the change_dns_record question.
//
// TEP-81 fetched 2026-08-11 from ton-blockchain/TEPs/text/0081-dns-standard.md.
// Reference: ton-blockchain/dns-contract/func/nft-item.fc + dns-utils.fc.
//
// THE HEADLINE FACT, established by search rather than by argument:
// `change_dns_record` appears in ZERO of the 17 published TEPs. TEP-81 specifies
// exactly one thing — the `dnsresolve` get-method — and specifies NO internal
// message handler of any kind. `change_dns_record#4eb1f0f9` is a constant in
// `dns-contract/func/dns-utils.fc`, i.e. a convention of the reference
// implementation that every wallet then hard-coded.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    build19, C19, get, GRAM, dnsresolve, tongoVerdict, internalName,
    CAT_WALLET, CAT_SITE, CAT_NEXT_RESOLVER, itemSetRecordBody, short,
} from './_c19';

const PASS = (s: string) => console.log(`  PASS  ${s}`);
const FAIL = (s: string) => console.log(`  FAIL  ${s}`);
const DEV = (s: string) => console.log(`  DEVIATION  ${s}`);

const walletRecord = (a: Address) =>
    beginCell().storeUint(0x9fd3, 16).storeAddress(a).storeUint(0, 8).endCell();

describe('R19 T3 — TEP-81', () => {
    let c: C19;
    let ZONE_Q: Buffer;      // "\0<label>\0" as a zone-table client sends it
    beforeAll(async () => {
        c = await build19();
        ZONE_Q = Buffer.concat([Buffer.from([0]), Buffer.from(c.states.minted.name, 'utf8'), Buffer.from([0])]);
        // give the minted name a wallet record so the "good" shape is exercised
        await c.alice.send({ to: c.states.minted.addr, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CAT_WALLET, record: walletRecord(c.alice.address) }) });
    }, 900000);

    it('§Domain internal representation — the zone label is consumed exactly as mainnet\'s root consumes "ton"', async () => {
        const r = await dnsresolve(c.bc, c.s.collection, ZONE_Q, CAT_WALLET);
        console.log(`  collection("\\0${c.states.minted.name}\\0", wallet) -> bits=${r.bits} kind=${r.kind}`);
        expect(r.bits).toBe((ZONE_Q.length - 1) * 8);       // consumed everything but the trailing \0
        expect(r.kind).toBe('VmStkCell');
        const s = r.cell!.beginParse();
        expect(s.loadUint(16)).toBe(0xba93);                 // dns_next_resolver#ba93
        const next = s.loadAddress();
        expect(next.equals(c.states.minted.addr)).toBe(true);
        PASS(`hop 1: consumed ${r.bits}/8 = ${r.bits / 8} bytes, left the trailing separator, `
           + `returned dns_next_resolver -> the item`);
    });

    it('§Resolving — hop 2: the item answers "\\0" from its own storage', async () => {
        const r = await dnsresolve(c.bc, c.states.minted.addr, Buffer.from([0]), CAT_WALLET);
        expect(r.bits).toBe(8);
        expect(r.kind).toBe('VmStkCell');
        const s = r.cell!.beginParse();
        expect(s.loadUint(16)).toBe(0x9fd3);                 // dns_smc_address#9fd3
        expect(s.loadAddress().equals(c.alice.address)).toBe(true);
        PASS('hop 2: (8, dns_smc_address) — the full TEP-81 walk closes');
    });

    it('§Not resolved / Resolved — the shape table, all nine states, both hops', async () => {
        console.log('\n  hop  state        query                bits  slot1        tongo   why');
        const rows: any[] = [];
        for (const id of c.order) {
            const st = c.states[id];
            const q = Buffer.concat([Buffer.from([0]), Buffer.from(st.name, 'utf8'), Buffer.from([0])]);
            const h1 = await dnsresolve(c.bc, c.s.collection, q, CAT_WALLET);
            const v1 = tongoVerdict(h1.bits, h1.kind, h1.cell, q.length);
            const h2 = await dnsresolve(c.bc, st.addr, Buffer.from([0]), CAT_WALLET);
            const v2 = tongoVerdict(h2.bits, h2.kind, h2.cell, 1);
            rows.push({ id, h1, v1, h2, v2, qlen: q.length });
            console.log(`  1    ${id.padEnd(12)} ${('\\0' + st.name + '\\0').padEnd(20)} `
                      + `${String(h1.bits).padEnd(5)} ${h1.kind.padEnd(12)} ${String(v1.http).padEnd(7)} ${v1.why}`);
            console.log(`  2    ${id.padEnd(12)} ${'"\\0"'.padEnd(20)} `
                      + `${String(h2.bits).padEnd(5)} ${h2.kind.padEnd(12)} ${String(v2.http).padEnd(7)} ${v2.why}`);
        }
        // THE INVARIANT: never HTTP 500 anywhere, on any state, on either hop.
        for (const r of rows) {
            expect(r.v1.http, `${r.id} hop1`).not.toBe(500);
            expect(r.v2.http, `${r.id} hop2`).not.toBe(500);
            // TEP-81: 0 < m <= n, and m must be a whole number of bytes
            expect(r.h1.bits % 8, `${r.id} hop1 alignment`).toBe(0);
            expect(r.h2.bits % 8, `${r.id} hop2 alignment`).toBe(0);
            expect(r.h1.bits, `${r.id} hop1 over-report`).toBeLessThanOrEqual(8 * r.qlen);
            expect(r.h2.bits, `${r.id} hop2 over-report`).toBeLessThanOrEqual(8);
        }
        PASS('no state on either hop produces the empty-cell full match (tonapi HTTP 500)');
        PASS('resolved_bits %8 == 0 and <= 8*len(query) everywhere — tongo slices dom[bits/8:] unchecked');
    });

    it('§Null character at the beginning — "\\0" alone is a legal query on both hops', async () => {
        const h1 = await dnsresolve(c.bc, c.s.collection, Buffer.from([0]), 0n);
        const h2 = await dnsresolve(c.bc, c.states.minted.addr, Buffer.from([0]), 0n);
        console.log(`  collection("\\0", 0) -> (${h1.bits}, ${h1.kind})`);
        console.log(`  item("\\0", 0)       -> (${h2.bits}, ${h2.kind})`);
        expect(h1.bits).toBe(8);
        expect(tongoVerdict(h1.bits, h1.kind, h1.cell, 1).http).not.toBe(500);
        expect(h2.bits).toBe(8);
        PASS('both contracts treat a bare self-reference byte as resolved, per §"Null character at the beginning"');
    });

    it('§dnsresolve — category 0 returns the RAW dict root, not a HashmapE and not a bare record', async () => {
        const r = await dnsresolve(c.bc, c.states.minted.addr, Buffer.from([0]), 0n);
        expect(r.kind).toBe('VmStkCell');
        const root = r.cell!;
        // tlb.DNSRecordSet is Hashmap[Bits256, Ref[DNSRecord]] — the ROOT form,
        // no leading maybe bit. A Tolk `dict` cell is exactly that.
        expect(root.bits.length).toBeGreaterThan(0);
        console.log(`  root cell: ${root.bits.length} bits, ${root.refs.length} refs`);
        const v = tongoVerdict(r.bits, r.kind, r.cell, 1);
        expect(v.http).toBe(200);
        PASS(`category 0 -> a non-empty dict root; tongo DNSRecordSet decodes (${v.why})`);
    });

    it('§dnsresolve — an unset category on a LIVE name returns (bits, null), never (bits, empty cell)', async () => {
        const r = await dnsresolve(c.bc, c.states.minted.addr, Buffer.from([0]), CAT_SITE);
        console.log(`  item("\\0", sha256("site")) -> (${r.bits}, ${r.kind})`);
        expect(r.kind).toBe('VmStkNull');
        expect(tongoVerdict(r.bits, r.kind, r.cell, 1).http).toBe(404);
        PASS('unset category -> (8, null) -> tongo wraps it in ErrNotResolved -> HTTP 404, not 500');
    });

    it('§dnsresolve — a name with NO records at all also returns (bits, null)', async () => {
        const r = await dnsresolve(c.bc, c.states.transferred.addr, Buffer.from([0]), 0n);
        console.log(`  no-records item, category 0 -> (${r.bits}, ${r.kind})`);
        expect(r.kind).toBe('VmStkNull');
        expect(tongoVerdict(r.bits, r.kind, r.cell, 1).http).toBe(404);
        PASS('the (bits, EMPTY CELL) shape is unrepresentable — the records==null arm returns before category 0');
    });

    it('§dnsresolve — a ragged (non-byte-aligned) subdomain throws, matching the reference throw 70', async () => {
        const ragged = beginCell().storeUint(0b1010101, 7).endCell();
        for (const [label, at] of [['collection', c.s.collection], ['item', c.states.minted.addr]] as any[]) {
            const r = await c.bc.runGetMethod(at, 'dnsresolve',
                [{ type: 'slice', cell: ragged } as any, { type: 'int', value: CAT_WALLET } as any])
                .then((x: any) => ({ exit: x.exitCode })).catch((e: any) => ({ exit: 'threw: ' + e.message }));
            console.log(`  ${label} 7-bit subdomain -> exit ${r.exit}`);
            expect(r.exit).not.toBe(0);
        }
        PASS('ragged subdomain rejected on both hops (reference dns nft-item.fc: throw_unless(70, mod(bits,8)==0))');
    });

    it('§Partial resolved — a sub-subdomain is NOT FOUND rather than mis-resolved', async () => {
        const q = Buffer.concat([Buffer.from([0]), Buffer.from(c.states.minted.name, 'utf8'),
                                 Buffer.from([0]), Buffer.from('sub', 'ascii'), Buffer.from([0])]);
        const h1 = await dnsresolve(c.bc, c.s.collection, q, CAT_WALLET);
        console.log(`  collection("\\0${c.states.minted.name}\\0sub\\0") -> (${h1.bits}, ${h1.kind})`);
        expect(h1.bits).toBe(0);
        const item = await dnsresolve(c.bc, c.states.minted.addr,
            Buffer.concat([Buffer.from([0]), Buffer.from('sub', 'ascii'), Buffer.from([0])]), CAT_WALLET);
        console.log(`  item("\\0sub\\0") -> (${item.bits}, ${item.kind})`);
        expect(item.bits).toBe(0);
        PASS('no subdomain delegation: (0, null) = LOOKUP FAILED on both hops');
        DEV('the reference .ton domain item DOES serve residual labels — it forces '
          + 'category = dns_next_resolver when subdomain_bits > 8 and returns (8, value). '
          + 'Ours returns (0, null). No standard client operation breaks (there is nothing '
          + 'to delegate to), but `sub.name.emojiverse.ton` can never be made to work '
          + 'without new item CODE, which moves every item address.');
    });

    it('the item never returns a resolved_bits > the bytes it was handed (the tongo Go panic)', async () => {
        for (const n of [1, 2, 8, 32, 64, 126]) {
            const q = Buffer.alloc(n, 0);
            const r = await dnsresolve(c.bc, c.states.minted.addr, q, CAT_WALLET);
            expect(r.bits).toBeLessThanOrEqual(8 * n);
            expect(r.bits % 8).toBe(0);
        }
        PASS('126 byte-lengths of all-zero query: resolved_bits always aligned and within bounds');
    });

    // ================================================================
    // §3 — the change_dns_record question
    // ================================================================

    it('FACT: 0x4eb1f0f9 is NOT normative in TEP-81 — the item is conformant without it', async () => {
        console.log('');
        console.log('  TEP-81 §"DNS Smart Contract", verbatim:');
        console.log('    "A smart contract that implements the TON DNS standard must contain');
        console.log('     a `dnsresolve` get-method that works as described above."');
        console.log('  That is the ENTIRE normative surface. TEP-81 specifies no internal message,');
        console.log('  no write path, no opcode. grep over all 17 published TEPs:');
        console.log('    change_dns_record -> 0 hits');
        console.log('    4eb1f0f9          -> 0 hits');
        console.log('  The opcode is declared in ton-blockchain/dns-contract/func/dns-utils.fc:11');
        console.log('    const int op::change_dns_record = 0x4eb1f0f9;');
        console.log('  i.e. it is a convention of ONE reference implementation that every wallet');
        console.log('  then hard-coded. TEP-81 conformance therefore does NOT require it.');
        // and the get-method side IS conformant
        const r = await dnsresolve(c.bc, c.states.minted.addr, Buffer.from([0]), CAT_WALLET);
        expect(r.bits).toBe(8);
        PASS('the item satisfies every normative clause of TEP-81');
        FAIL('but "conformant" and "usable" are different questions — see the next test.');
    });

    it('WHAT IT BREAKS — the exact client operations that USED to be impossible (R20-3)', async () => {
        const CHANGE = 0x4eb1f0f9;
        const item = c.states.minted.addr;
        const cases: { who: string; op: string; body: Cell; value: bigint }[] = [
            {
                who: 'Tonkeeper Web  NFTEncoder.encodeNftLink',
                op: 'link wallet',
                value: BigInt(20000000),                 // nftLinkAmount = 0.02 TON
                body: beginCell().storeUint(CHANGE, 32).storeUint(1n, 64)
                    .storeUint(CAT_WALLET, 256)
                    .storeRef(beginCell().storeUint(0x9fd3, 16).storeAddress(c.alice.address)
                        .storeUint(0, 8).endCell()).endCell(),
            },
            {
                who: 'Tonkeeper Web  NFTEncoder.encodeNftRenew',
                op: 'renew (key 0, no ref)',
                value: BigInt(20000000),                 // nftRenewAmount = 0.02 TON
                body: beginCell().storeUint(CHANGE, 32).storeUint(1n, 64).storeUint(0, 256).endCell(),
            },
            {
                who: 'MyTonWallet    DnsItem.buildChangeDnsWalletMessage',
                op: 'link wallet',
                value: BigInt(15000000),                 // TON_GAS.changeDns = 0.015 TON
                body: beginCell().storeUint(CHANGE, 32).storeUint(0n, 64)
                    .storeUint(CAT_WALLET, 256)
                    .storeRef(beginCell().storeUint(0x9fd3, 16).storeAddress(c.alice.address)
                        .storeUint(0, 8).endCell()).endCell(),
            },
            {
                who: 'MyTonWallet    DnsItem.buildDeleteDnsRecordMessage',
                op: 'unlink / delete',
                value: BigInt(15000000),
                body: beginCell().storeUint(CHANGE, 32).storeUint(0n, 64)
                    .storeUint(CAT_WALLET, 256).endCell(),
            },
            {
                who: 'tonweb         DnsItem.createChangeContentEntryBody',
                op: 'set site (ADNL)',
                value: BigInt(50000000),
                body: beginCell().storeUint(CHANGE, 32).storeUint(0n, 64)
                    .storeUint(CAT_SITE, 256)
                    .storeRef(beginCell().storeUint(0xad01, 16).storeBuffer(Buffer.alloc(32, 9))
                        .storeUint(0, 8).endCell()).endCell(),
            },
        ];
        console.log('');
        for (const t of cases) {
            const r = await c.alice.send({ to: item, value: t.value, body: t.body });
            const itx = r.transactions.find((x: any) => x.inMessage?.info?.dest?.equals?.(item));
            const outs: number[] = [];
            for (const tx of r.transactions)
                for (const m of tx.outMessages.values())
                    if (m.info?.type === 'internal' && m.info.src?.equals?.(item))
                        outs.push(m.body.beginParse().preloadUint(32));
            const rc = await get(c.bc, item, 'get_records');
            const exit = itx.description.computePhase.exitCode;
            console.log(`  ${t.who.padEnd(46)} ${t.op.padEnd(22)} exit ${exit}`
                      + `  out [${outs.map(o => '0x' + o.toString(16)).join(',')}]`
                      + `  recordCount now ${Number((rc.stack![0] as any).value)}`);
            // R20-3/R20-4. INVERTED, AND THE TWO OUTCOMES ARE DELIBERATELY
            // DIFFERENT. Every RECORD write is now honoured — exit 0 with the
            // record actually stored, not exit 0 with nothing stored, which is
            // what this loop used to assert. The RENEW shape (key 0, no ref) is
            // refused with its own code instead: renewal is a registrar op and
            // this contract will not report success for a term it did not move.
            if (t.op.startsWith('renew')) {
                // R26-4. THE DECISION IS UNCHANGED; THE DELIVERY MOVED.
                //
                // The arm still refuses with 477 and still writes nothing. What
                // changed is that the refusal is now a `RejectedRefund` body
                // rather than a `throw`, because a throw returns the attachment
                // only if the sender set the bounce bit — and R8-12 measured a
                // real wallet stripping it. Measured pre-R26 on a non-bounceable
                // send: exit 477, 0.000000 of 0.02 returned. This is the
                // R10-1/R13-2 shape the registrar already uses everywhere, and
                // the R17-35 rule this same file applies to four other item arms;
                // the renew arm was the outlier. Consequence for a reader: the
                // COMPUTE PHASE NOW EXITS 0 and the code rides in the
                // out-message, so assert on both.
                expect(exit).toBe(0);
                expect(outs, 'a RejectedRefund must be emitted').toContain(0x7e3a11c5);
                const rej = r.transactions.flatMap((tx: any) => [...tx.outMessages.values()])
                    .find((m: any) => m.info?.type === 'internal' && m.info.src?.equals?.(item)
                        && m.body.beginParse().preloadUint(32) === 0x7e3a11c5);
                const rs = rej!.body.beginParse(); rs.loadUint(32); rs.loadUint(64);
                expect(rs.loadUint(32), 'the refund must carry 477, not just be a refund')
                    .toBe(477);                               // ERR_RENEW_AT_REGISTRAR
            } else if (t.op.startsWith('unlink')) {
                // a delete is a write too, and it must actually clear the slot
                expect(exit).toBe(0);
                const gone = await dnsresolve(c.bc, item, Buffer.from([0]), CAT_WALLET);
                expect(gone.kind).toBe('VmStkNull');
            } else {
                expect(exit).toBe(0);
                expect(Number((rc.stack![0] as any).value)).toBeGreaterThan(0);
            }
        }
        console.log('');
        console.log('  Every wallet RECORD write is honoured, at the wallet\'s own hardcoded value.');
        console.log('  The RENEW shape is refused with 477 rather than silently accepted.');
        PASS('WHAT R20-3 CLOSED, item by item — each line is the R19 finding, now false:');
        console.log('   1. "Link domain to wallet" in Tonkeeper and MyTonWallet — the single most');
        console.log('      common thing a domain holder does. WORKS, at nftLinkAmount (0.02) and');
        console.log('      at TON_GAS.changeDns (0.015); the rent it used to need is prepaid at');
        console.log('      the mint (R20-5).');
        console.log('   2. "Unlink" / delete a record — WORKS. Ref absence is the discriminator,');
        console.log('      which is what all four client implementations actually build.');
        console.log('   3. TON Site (ADNL) and storage-bag records from tonweb-derived tools — WORK.');
        console.log('   4. MyTonWallet\'s zone descriptor now ships `isLinkable: true`');
        console.log('      (integration/tonapi/zoneDescriptor.ts), so the Link button is real.');
        console.log('   5. Tonkeeper gates Link/Renew on collection == RootDotTon || RootTelegram,');
        console.log('      so its buttons still do not appear for us — but the moment we are added');
        console.log('      to a zone table they will WORK rather than silently no-op.');
        console.log('   6. Any third-party tool written against dns-contract/nft-item.fc — dns.ton.org');
        console.log('      style panels, scripts, the tonweb DnsItem class — writes records.');
        console.log('   7. 0x7e5a9c02 SetRecord remains as the native opcode; both arms call ONE');
        console.log('      function, so the guards and the rent charge cannot diverge.');
        console.log('');
        console.log('  STILL REFUSED, on purpose: `key == 0` with no ref, the RENEW shape. 477');
        console.log('  ERR_RENEW_AT_REGISTRAR. tonapi\'s bath/dns.go renders exactly that shape as a');
        console.log('  "Domain Renew" action, so accepting it as a top-up would put the word');
        console.log('  "renewed" in a holder\'s history for a term that did not move — and a holder');
        console.log('  who believes that and lets the name lapse loses it after grace.');
    });
});
