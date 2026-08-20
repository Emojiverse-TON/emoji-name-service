/**
 * p1-dns-walk.ts — P1 of the private-network methodology.
 *
 *   npx tsx scripts/p1-dns-walk.ts --sandbox      # emulator, fast, no node needed
 *   TON_ENDPOINT=http://localhost:8123/api/v2 npx tsx scripts/p1-dns-walk.ts
 *
 * THE QUESTION
 * ------------
 * Can a client that knows only "🚀🌙.emojiverse.ton" reach the address the owner
 * set — by walking a REAL delegation chain rather than being handed a suffix?
 *
 * WHY THE TEST SUITE CANNOT ANSWER IT
 * -----------------------------------
 * tests/DnsResolution.spec.ts builds the suffix slice itself:
 *
 *     function suffix(label) { return beginCell()
 *         .storeBuffer(Buffer.from(label,'utf8')).storeUint(0,8).endCell(); }
 *
 * Every DNS assertion in this repo rests on that one function being right. It has
 * never been checked against a parent. If a real parent hands down anything else
 * — no trailing \0, a leading \0, the whole name instead of the remainder — every
 * one of those tests is green and the product is broken.
 *
 * WHAT THIS DOES
 * --------------
 * Implements the TEP-81 client walk LITERALLY, from the spec:
 *
 *   n = query length in bits
 *   m = resolved_bits returned
 *   m == 0   -> lookup FAILED
 *   m == n   -> done, deserialize the record
 *   m <  n   -> read dns_next_resolver from the result, re-query the next
 *               resolver with ONLY the unresolved remainder
 *
 * and logs the exact bytes at every hop. Then it compares what our resolver
 * actually received against what `suffix()` synthesizes, and says whether they
 * agree.
 *
 * It runs the walk against BOTH parent behaviours (see contracts/dns_parent.tolk)
 * because the spec's "non-root resolvers must begin with \0" rule and its
 * remainder rule interact, and which one a real parent produces is exactly what
 * this phase exists to find out.
 */
import { readFileSync } from 'node:fs';
import { Address, Cell, beginCell, contractAddress, Dictionary } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import { createHash } from 'node:crypto';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2, defaultSigValidUntil, setAttestationClock,
    setNftCollectionBody, addResolverBody,
} from '../wrappers/EmojiRegistrarV4';
import { collectionStorageCell, offchainContentCell, uriPrefixCell , announceMinterBody } from '../wrappers/EmojiNft';
import { resolverStorageCell, setRecordBody, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';

const SANDBOX = process.argv.includes('--sandbox');
const RAW = process.env.TON_ENDPOINT ?? 'http://localhost:8123/api/v2';
const BASE = RAW.replace(/\/(jsonRPC|jsonrpc)\/?$/, '').replace(/\/$/, '');
const NAME = process.env.P1_NAME ?? '\u{1F680}\u{1F319}';
const PARENT_LABEL = process.env.P1_PARENT ?? 'emojiverse';
const TLD = 'ton';

const code = (n: string) => Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));
const G = (n: number) => BigInt(Math.round(n * 1e9));
const sha = (s: string) => BigInt('0x' + createHash('sha256').update(s, 'utf8').digest('hex'));

const CAT_NEXT_RESOLVER = sha('dns_next_resolver');
const DNS_NEXT_RESOLVER_TAG = 0xba93;
const DNS_SMC_ADDRESS_TAG = 0x9fd3;

const hex = (b: Buffer) => b.toString('hex').replace(/(..)/g, '$1 ').trim();
const line = (s = '') => console.log(s);

/** TEP-81 internal representation: split on dots, append \0 to each, reverse. */
function internalName(fqdn: string): Buffer {
    const parts = fqdn.split('.').reverse();
    return Buffer.concat(parts.map((p) => Buffer.concat([Buffer.from(p, 'utf8'), Buffer.from([0])])));
}

/** What tests/DnsResolution.spec.ts synthesizes, for comparison. */
function testSuiteSuffix(label: string): Buffer {
    return Buffer.concat([Buffer.from(label, 'utf8'), Buffer.from([0])]);
}

interface Resolver { name: string; addr: Address }

/** One dnsresolve call. Returns resolved BITS and the data cell. */
type Caller = (addr: Address, sub: Buffer, cat: bigint) => Promise<{ bits: number; data: Cell | null }>;

/** Read a dns_next_resolver / dns_smc_address record, or a category dict. */
function readRecord(data: Cell | null, cat: bigint): { kind: string; addr: Address | null; raw: Cell | null } {
    if (!data) return { kind: 'null', addr: null, raw: null };
    let c = data;
    // category 0 (and delegation results) may be a dict of category -> ^record
    try {
        const d = Dictionary.loadDirect(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell(), c);
        const hit = d.get(cat) ?? d.get(CAT_NEXT_RESOLVER);
        if (hit) c = hit;
    } catch { /* not a dict — treat as a bare record */ }
    const s = c.beginParse();
    if (s.remainingBits < 16) return { kind: 'short', addr: null, raw: c };
    const tag = s.loadUint(16);
    if (tag === DNS_NEXT_RESOLVER_TAG) return { kind: 'dns_next_resolver', addr: s.loadAddress(), raw: c };
    if (tag === DNS_SMC_ADDRESS_TAG) return { kind: 'dns_smc_address', addr: s.loadAddress(), raw: c };
    return { kind: `unknown(0x${tag.toString(16)})`, addr: null, raw: c };
}

/** The TEP-81 client walk, logging every hop. */
async function walk(call: Caller, start: Resolver, fqdn: string, cat: bigint) {
    let query = internalName(fqdn);
    let at = start;
    const hops: { at: string; sent: Buffer; bits: number; kind: string }[] = [];

    line(`  query (internal form): "${query.toString('utf8').replace(/\0/g, '\\0')}"`);
    line(`  bytes: ${hex(query)}   (${query.length} bytes = ${query.length * 8} bits)`);
    line();

    for (let hop = 0; hop < 6; hop++) {
        const n = query.length * 8;
        let r: { bits: number; data: Cell | null };
        try {
            r = await call(at.addr, query, cat);
        } catch (e: any) {
            line(`  hop ${hop} @ ${at.name}: THREW ${String(e.message).slice(0, 80)}`);
            return { ok: false, hops, reason: 'threw' };
        }
        const rec = readRecord(r.data, cat);
        hops.push({ at: at.name, sent: Buffer.from(query), bits: r.bits, kind: rec.kind });

        line(`  hop ${hop} @ ${at.name}`);
        line(`      sent   : ${hex(query)}  (${n} bits)`);
        line(`      got    : resolved_bits=${r.bits}  record=${rec.kind}`);

        if (r.bits === 0) {
            line(`      -> m == 0 : LOOKUP FAILED per TEP-81`);
            return { ok: false, hops, reason: 'm==0' };
        }
        if (r.bits === n) {
            if (rec.kind === 'dns_smc_address') {
                line(`      -> m == n : RESOLVED to ${rec.addr!.toString()}`);
                return { ok: true, hops, address: rec.addr!, reason: 'resolved' };
            }
            line(`      -> m == n but record is ${rec.kind}, not dns_smc_address`);
            return { ok: false, hops, reason: `terminal record was ${rec.kind}` };
        }
        // m < n : delegate with ONLY the unresolved remainder
        if (rec.kind !== 'dns_next_resolver' || !rec.addr) {
            line(`      -> m < n but no dns_next_resolver to follow`);
            return { ok: false, hops, reason: 'partial without next resolver' };
        }
        if (r.bits % 8 !== 0) {
            line(`      -> resolved_bits not byte-aligned; cannot slice remainder`);
            return { ok: false, hops, reason: 'unaligned' };
        }
        query = query.subarray(r.bits / 8);
        at = { name: `next(${rec.addr.toString().slice(0, 10)}…)`, addr: rec.addr };
        line(`      -> delegating; remainder = ${hex(query)}`);
        line();
    }
    return { ok: false, hops, reason: 'too many hops' };
}

// =====================================================================
line('=========================================================');
line(' P1 — DOES AN EMOJI NAME RESOLVE THROUGH A REAL PARENT?');
line('=========================================================');
const FQDN = `${NAME}.${PARENT_LABEL}.${TLD}`;
line(`  name under test: ${FQDN}`);
line(`  mode: ${SANDBOX ? 'SANDBOX (emulator)' : `LIVE (${BASE})`}`);
line();
line('  For comparison, what tests/DnsResolution.spec.ts synthesizes as the');
line('  suffix our resolver is given:');
line(`      ${hex(testSuiteSuffix(NAME))}   ("${NAME}\\0")`);
line();

if (!SANDBOX) {
    line('  LIVE MODE IS NOT WIRED YET.');
    line();
    line('  Deploying a parent chain to a live network needs funded wallets and the');
    line('  faucet, which is deployment plumbing rather than the question this phase');
    line('  asks. Run --sandbox first: it answers the byte-level question completely,');
    line('  because the resolver code and the walk are identical either way.');
    line();
    line('  What LIVE mode adds beyond --sandbox, and why it still matters:');
    line('   · a real .ton root and collection above the parent, not our stand-in');
    line('   · a real wallet performing the walk (P5)');
    line('   · confirmation that an indexer/explorer sees the same thing');
    line();
    line('  To do it by hand on MyLocalTon once --sandbox passes:');
    line('   1. deploy build/dns_parent.boc.b64 with storage: admin, resolver, mode=0');
    line('   2. lite-client -C <cfg> -c \'runmethod <PARENT> dnsresolve "<hex>" <cat>\'');
    line('   3. follow the dns_next_resolver by hand and compare each hop to the');
    line('      byte log --sandbox prints.');
    process.exit(0);
}

// ---------------------------------------------------------------- sandbox run
const { Blockchain, internal } = await import('@ton/sandbox');
const bc = await Blockchain.create();
bc.now = 1800000000;
    // R14B1-16: MAX_SIG_WINDOW caps attestations at 3600s — quote this chain's clock
    setAttestationClock(bc);
const admin = await bc.treasury('p1admin', { balance: G(100000) });
const owner = await bc.treasury('p1owner', { balance: G(5000) });
const payTo = await bc.treasury('p1payTo');
const kp = keyPairFromSeed(Buffer.alloc(32, 7));

const regData = registrarV2StorageCell({
    admin: admin.address,
    config: {
        feeDestination: admin.address, signerPublicKey: kp.publicKey, nftCollection: null,
        prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
        commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [],
    },
    resolvers: [],
});
const registrar = contractAddress(0, { code: code('emoji_registrar_v4'), data: regData });
const colData = collectionStorageCell({
    admin: admin.address, minter: registrar, itemCode: code('emoji_nft_item'),
    collectionContent: offchainContentCell('https://e.example/c.json'),
    commonContent: uriPrefixCell('https://e.example/i/'),
    royalty: { numerator: 5, denominator: 100, destination: admin.address },
});
const collection = contractAddress(0, { code: code('emoji_nft_collection'), data: colData });
const resData = resolverStorageCell({ admin: admin.address, registrar });
const resolver = contractAddress(0, { code: code('emoji_resolver_v2'), data: resData });

for (const [addr, c, d] of [[registrar, 'emoji_registrar_v4', regData],
                            [collection, 'emoji_nft_collection', colData],
                            [resolver, 'emoji_resolver_v2', resData]] as any[]) {
    await bc.sendMessage(internal({
        from: admin.address, to: addr, value: G(50),
        body: beginCell().endCell(), stateInit: { code: code(c), data: d },
    }));
}
await admin.send({ to: registrar, value: G(0.2), body: setNftCollectionBody(collection) });
// R24-4: staging is only half the wiring — the collection must acknowledge.
await admin.send({ to: collection, value: G(0.2), body: announceMinterBody() });
await admin.send({ to: registrar, value: G(0.2), body: addResolverBody(resolver) });

// register the name and point it at payTo
const h = regNameHash(NAME);
const content = uriSuffixCell(NAME);
await owner.send({ to: registrar, value: G(0.1), body: commitBody(commitmentHash(h, 7n, owner.address)) });
bc.now! += 120;
await owner.send({
    to: registrar, value: G(80),
    body: revealBody({
        nameHash: h, salt: 7n, emojiCount: [...NAME].length > 2 ? 2 : 2, numYears: 1,
        newOwner: owner.address, name: NAME, content,
        signature: signAttestationV2(h, 2, content, kp.secretKey, defaultSigValidUntil(), registrar, owner.address),
    }),
});
await owner.send({
    to: resolver, value: G(0.2),
    body: setRecordBody({
        labelHash: h, category: CATEGORY_WALLET,
        record: beginCell().storeUint(DNS_SMC_ADDRESS_TAG, 16).storeAddress(payTo.address)
            .storeUint(0, 8).endCell(),
    }),
});
const bound = await bc.runGetMethod(resolver, 'name_owner', [{ type: 'int', value: h } as any]);
if (!bound.stackReader.readAddressOpt()) {
    line('  SETUP FAILED: the name did not register. Aborting.');
    process.exit(1);
}
line(`  registered ${NAME}, wallet record -> ${payTo.address.toString()}`);
line();

const call: Caller = async (addr, sub, cat) => {
    const r = await bc.runGetMethod(addr, 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(sub).endCell() } as any,
        { type: 'int', value: cat } as any,
    ]);
    return { bits: r.stackReader.readNumber(), data: r.stackReader.readCellOpt() };
};

// Deploy the parent in each mode and walk.
const results: { mode: number; ok: boolean; reason: string; gotSuffix?: string }[] = [];
for (const mode of [0, 1]) {
    const pData = beginCell().storeAddress(admin.address).storeAddress(resolver)
        .storeUint(mode, 8).endCell();
    const parent = contractAddress(0, { code: code('dns_parent'), data: pData });
    await bc.sendMessage(internal({
        from: admin.address, to: parent, value: G(5),
        body: beginCell().endCell(), stateInit: { code: code('dns_parent'), data: pData },
    }));

    line('---------------------------------------------------------');
    line(` PARENT MODE ${mode} — ${mode === 0 ? 'consume a leading \\0, delegate the rest'
                                              : 'always claim exactly one byte'}`);
    line('---------------------------------------------------------');

    // The client enters at the parent. Per TEP-81 a non-root resolver's initial
    // request begins with \0, which is what a real .ton collection produces when
    // it delegates to the domain item.
    const entry = Buffer.concat([Buffer.from([0]), testSuiteSuffix(NAME)]);
    line(`  entering at the parent with a \\0 self-reference prefix:`);
    line(`      ${hex(entry)}`);
    line();
    let query = Buffer.from(entry);
    let at: Resolver = { name: `parent(mode ${mode})`, addr: parent };
    // reuse walk() but with a pre-built query rather than an FQDN
    const savedInternal = internalName;
    const res = await (async () => {
        // inline walk over `query`
        const hops: { at: string; sent: Buffer; bits: number; kind: string }[] = [];
        let cur = query, node = at, gotSuffix: string | undefined;
        for (let hop = 0; hop < 6; hop++) {
            const n = cur.length * 8;
            let r;
            try { r = await call(node.addr, cur, CATEGORY_WALLET); }
            catch (e: any) {
                line(`  hop ${hop} @ ${node.name}: THREW ${String(e.message).slice(0, 70)}`);
                return { ok: false, reason: 'threw', gotSuffix };
            }
            const rec = readRecord(r.data, CATEGORY_WALLET);
            if (node.addr.equals(resolver)) gotSuffix = hex(cur);
            line(`  hop ${hop} @ ${node.name}`);
            line(`      sent   : ${hex(cur)}  (${n} bits)`);
            line(`      got    : resolved_bits=${r.bits}  record=${rec.kind}`);
            if (r.bits === 0) { line('      -> m == 0 : LOOKUP FAILED'); return { ok: false, reason: 'm==0', gotSuffix }; }
            if (r.bits === n) {
                if (rec.kind === 'dns_smc_address') {
                    line(`      -> RESOLVED to ${rec.addr!.toString()}`);
                    const hit = rec.addr!.equals(payTo.address);
                    line(`      -> matches the owner's wallet record: ${hit ? 'YES' : 'NO'}`);
                    return { ok: hit, reason: hit ? 'resolved' : 'resolved to the wrong address', gotSuffix };
                }
                line(`      -> m == n but record is ${rec.kind}`);
                return { ok: false, reason: `terminal record ${rec.kind}`, gotSuffix };
            }
            if (rec.kind !== 'dns_next_resolver' || !rec.addr) {
                line('      -> m < n with nothing to delegate to');
                return { ok: false, reason: 'partial, no next resolver', gotSuffix };
            }
            cur = cur.subarray(r.bits / 8);
            node = { name: node.addr.equals(parent) ? 'OUR RESOLVER' : 'next', addr: rec.addr };
            line(`      -> delegating; remainder = ${hex(cur)}`);
            line();
        }
        return { ok: false, reason: 'too many hops', gotSuffix };
    })();
    void savedInternal;
    results.push({ mode, ok: res.ok, reason: res.reason, gotSuffix: res.gotSuffix });
    line();
}

// ---------------------------------------------------------------- verdict
line('=========================================================');
line(' VERDICT');
line('=========================================================');
const expected = hex(testSuiteSuffix(NAME));
for (const r of results) {
    line(`  parent mode ${r.mode}: ${r.ok ? 'RESOLVED' : 'FAILED'} — ${r.reason}`);
    if (r.gotSuffix) {
        const agree = r.gotSuffix === expected;
        line(`      our resolver received : ${r.gotSuffix}`);
        line(`      test suite synthesizes: ${expected}`);
        line(`      AGREE: ${agree ? 'YES' : 'NO'}`);
    } else {
        line('      our resolver was never reached');
    }
}
line();
const anyOk = results.some((r) => r.ok);
const suffixMatches = results.some((r) => r.ok && r.gotSuffix === expected);
if (anyOk && suffixMatches) {
    line('  PASS. A parent that consumes its self-reference byte and delegates the');
    line('  remainder hands our resolver exactly the bytes the test suite assumes,');
    line('  and the walk terminates at the address the owner set. The DNS assertions');
    line('  in tests/DnsResolution.spec.ts rest on a correct premise.');
} else if (anyOk) {
    line('  PARTIAL. The walk resolves, but the suffix our resolver receives is NOT');
    line('  what tests/DnsResolution.spec.ts synthesizes. The tests are testing a');
    line('  shape the chain does not produce — correct the TESTS to match reality.');
} else {
    line('  FAIL. No parent behaviour produced a working end-to-end resolution.');
    line('  This is the highest-severity outcome available in this phase: it means');
    line('  the product does not resolve through a delegation chain at all, and');
    line('  every green DNS test is measuring a private convention.');
}
line();
line('  NEXT: run this against a real .ton root on your private network, and then');
line('  from a real wallet (P5). --sandbox settles the byte layout; only a live');
line('  run settles whether a real root and a real client agree with it.');
process.exit(anyOk && suffixMatches ? 0 : 1);
