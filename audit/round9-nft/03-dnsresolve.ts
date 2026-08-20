/**
 * R9 NFT audit · 03 — the collection's dnsresolve stub, including the R9-1
 * zone-label branch.
 *
 * Invariants under test (TEP-81):
 *   I1  resolved_bits is 0 or in [8, totalBits]; NEVER > totalBits
 *   I2  resolved_bits % 8 == 0
 *   I3  the ONLY exit code a malformed query can produce is 70
 *   I4  when a next_resolver record is returned, resolved_bits < totalBits
 *       (otherwise a walking client has nothing left to hand on)
 *   I5  the 48-bit branch fires on exactly the byte prefix 00 65 6d 6f 6a 69 00
 *
 * Plus an END-TO-END two-hop walk for both client models against the real
 * resolver, so "the second hop accepts what we hand it" is measured, not assumed.
 *
 * Run:  npx tsx audit/round9-nft/03-dnsresolve.ts
 */
import { beginCell, Cell, Slice } from '@ton/core';
import { deployStack, GRAM, exitOf } from '../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../../wrappers/EmojiRegistrarV4';
import { setResolverBody , announceMinterBody } from '../../wrappers/EmojiNft';
import { setRecordBody, walletRecordCell, CATEGORY_WALLET } from '../../wrappers/EmojiResolverV2';

const s = await deployStack({ fund: '2000' });
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
// R24-4: staging is only half the wiring — the collection must acknowledge.
await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(s.resolver) });

const sliceOf = (b: Buffer) => beginCell().storeBuffer(b).endCell();
const bitSlice = (b: Buffer, extraBits: number) => {
    const c = beginCell().storeBuffer(b);
    for (let i = 0; i < extraBits; i++) c.storeBit(true);
    return c.endCell();
};

type Ans = { exit: number; bits: number; rec: Cell | null };
async function resolve(addr: any, cell: Cell, category = 0n): Promise<Ans> {
    try {
        const r = await s.bc.runGetMethod(addr, 'dnsresolve', [
            { type: 'slice', cell } as any,
            { type: 'int', value: category } as any,
        ]);
        const sr = r.stackReader;
        const bits = Number(sr.readBigNumber());
        const rec = sr.readCellOpt();
        return { exit: r.exitCode, bits, rec };
    } catch (e: any) {
        const m = /exit_code: (-?\d+)/.exec(String(e.message ?? e));
        return { exit: m ? Number(m[1]) : NaN, bits: -1, rec: null };
    }
}
const col = (c: Cell, cat = 0n) => resolve(s.collection, c, cat);
const res = (c: Cell, cat = 0n) => resolve(s.resolver, c, cat);

const isNextResolver = (c: Cell | null) =>
    !!c && c.bits.length >= 16 && c.beginParse().preloadUint(16) === 0xba93;

// ---------------------------------------------------------------- I1..I5
console.log('=== A. crafted queries ===');
const Z = Buffer.from([0]);
const EM = Buffer.from('emoji', 'ascii');
const cases: [string, Cell][] = [
    ['empty',                       beginCell().endCell()],
    ['"\\0"',                       sliceOf(Z)],
    ['"\\0\\0"',                    sliceOf(Buffer.concat([Z, Z]))],
    ['"x"  (no leading NUL)',       sliceOf(Buffer.from('x'))],
    ['"\\0x\\0"  model A label',    sliceOf(Buffer.concat([Z, Buffer.from('x'), Z]))],
    ['"\\0emoji"  (48b, no sep)',   sliceOf(Buffer.concat([Z, EM]))],
    ['"\\0emoji\\0"  (56b)',        sliceOf(Buffer.concat([Z, EM, Z]))],
    ['"\\0emoji\\0x\\0" model B',   sliceOf(Buffer.concat([Z, EM, Z, Buffer.from('x'), Z]))],
    ['"\\0emojj\\0x\\0" near-miss', sliceOf(Buffer.concat([Z, Buffer.from('emojj'), Z, Buffer.from('x'), Z]))],
    ['"\\0EMOJI\\0x\\0" uppercase', sliceOf(Buffer.concat([Z, Buffer.from('EMOJI'), Z, Buffer.from('x'), Z]))],
    ['"\\0emoji\\0emoji\\0"',       sliceOf(Buffer.concat([Z, EM, Z, EM, Z]))],
    ['"\\0emoji" + 55 more \\0s',   sliceOf(Buffer.concat([Z, EM, Buffer.alloc(55, 0)]))],
    ['"\\0" + 126 x 0xFF',          sliceOf(Buffer.concat([Z, Buffer.alloc(126, 0xff)]))],
    ['4 bits',                      bitSlice(Buffer.alloc(0), 4)],
    ['12 bits',                     bitSlice(Z, 4)],
    ['"\\0emoji\\0" + 3 bits',      bitSlice(Buffer.concat([Z, EM, Z]), 3)],
    ['0 bits + 1 ref',              beginCell().storeRef(beginCell().endCell()).endCell()],
    ['"\\0x\\0" + 1 ref',           beginCell().storeBuffer(Buffer.concat([Z, Buffer.from('x'), Z]))
                                        .storeRef(sliceOf(Buffer.from('tail'))).endCell()],
];
let bad = 0;
for (const [label, c] of cases) {
    const total = c.bits.length;
    const a = await col(c);
    const viol: string[] = [];
    if (a.exit === 0) {
        if (a.bits > total) viol.push(`I1 resolved(${a.bits}) > total(${total})`);
        if (a.bits % 8 !== 0) viol.push('I2 not byte-multiple');
        if (a.bits !== 0 && a.bits < 8) viol.push('I1 0<bits<8');
        if (isNextResolver(a.rec) && a.bits >= total) viol.push(`I4 next_resolver with bits(${a.bits}) >= total(${total})`);
    } else if (a.exit !== 70) {
        viol.push(`I3 exit ${a.exit} (not 70)`);
    }
    if (viol.length) bad++;
    console.log(`  ${label.padEnd(30)} total=${String(total).padStart(4)} exit=${String(a.exit).padStart(3)}` +
        ` bits=${String(a.bits).padStart(4)} rec=${a.rec ? (isNextResolver(a.rec) ? 'next_resolver' : 'other') : 'null'}` +
        (viol.length ? `   <<< ${viol.join(' ; ')}` : ''));
}

console.log('\n=== B. fuzz: 4000 random byte-aligned queries ===');
let n = 0, worst = '';
for (let i = 0; i < 4000; i++) {
    const len = 1 + Math.floor(Math.random() * 12);
    const buf = Buffer.alloc(len);
    for (let k = 0; k < len; k++) {
        const roll = Math.random();
        buf[k] = roll < 0.35 ? 0 : roll < 0.6 ? 'emoji'.charCodeAt(Math.floor(Math.random() * 5))
                                             : Math.floor(Math.random() * 256);
    }
    const c = sliceOf(buf);
    const a = await col(c);
    const total = c.bits.length;
    const ok = (a.exit === 0 && a.bits <= total && a.bits % 8 === 0 && (a.bits === 0 || a.bits >= 8)
                && !(isNextResolver(a.rec) && a.bits >= total)) || a.exit === 70;
    if (!ok) { n++; if (!worst) worst = `${buf.toString('hex')} -> exit=${a.exit} bits=${a.bits}/${total}`; }
}
console.log(`  violations: ${n}${worst ? '   first: ' + worst : ''}`);

console.log('\n=== C. non-byte-aligned always throws 70, never anything else ===');
let other = 0;
for (let extra = 1; extra <= 7; extra++) {
    for (const base of [Buffer.alloc(0), Z, Buffer.concat([Z, EM, Z]), Buffer.concat([Z, Buffer.from('x')])]) {
        const a = await col(bitSlice(base, extra));
        if (a.exit !== 70) { other++; console.log(`  extra=${extra} base=${base.toString('hex')} -> exit ${a.exit}`); }
    }
}
console.log('  non-70 exits:', other);

// ---------------------------------------------------------------- two-hop walk
console.log('\n=== D. END-TO-END two-hop walk against the real resolver ===');
const alice = await s.bc.treasury('alice');
const NAME = '\u{1F680}\u{1F319}';
const h = regNameHash(NAME);
const content = uriSuffixCell(NAME);
await alice.send({ to: s.registrar, value: GRAM('0.2'), body: commitBody(commitmentHash(h, 1n, alice.address)) });
s.bc.now! += 120;
const buy = await alice.send({ to: s.registrar, value: GRAM('200'), body: revealBody({
    nameHash: h, salt: 1n, emojiCount: 2, numYears: 1, newOwner: alice.address, name: NAME, content,
    signature: signAttestationV2(h, 2, content, s.signer.secretKey, 4102444800, s.registrar, alice.address) }) });
console.log('  register exit:', exitOf(buy, s.registrar));
await alice.send({ to: s.resolver, value: GRAM('0.2'), body: setRecordBody({
    labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });

const NB = Buffer.from(NAME, 'utf-8');
async function walk(label: string, query: Buffer) {
    const q = sliceOf(query);
    const a = await col(q, CATEGORY_WALLET);
    let line = `  ${label.padEnd(34)} hop1 bits=${a.bits}/${q.bits.length} rec=${a.rec ? (isNextResolver(a.rec) ? 'next' : '?') : 'null'}`;
    if (a.exit !== 0) { console.log(line + `  exit=${a.exit}`); return; }
    if (!isNextResolver(a.rec)) { console.log(line + '  (terminal)'); return; }
    if (a.bits % 8 !== 0) { console.log(line + '  NON-BYTE bits'); return; }
    const rest = query.subarray(a.bits / 8);
    const b = await res(sliceOf(rest), CATEGORY_WALLET);
    line += `  -> rest=${JSON.stringify(rest.toString('latin1'))} hop2 bits=${b.bits}/${rest.length * 8}` +
            ` rec=${b.rec ? 'FOUND' : 'null'} exit=${b.exit}`;
    console.log(line + (b.rec ? '   RESOLVES' : '   *** DEAD END ***'));
}
await walk('A: zone-table  "\\0<name>\\0"', Buffer.concat([Z, NB, Z]));
await walk('B: root-walk   "\\0emoji\\0<name>\\0"', Buffer.concat([Z, EM, Z, NB, Z]));
await walk('B: zone itself "\\0emoji\\0"', Buffer.concat([Z, EM, Z]));
await walk('A: zone itself "\\0"', Z);
await walk('unregistered   "\\0emoji\\0<zzz>\\0"', Buffer.concat([Z, EM, Z, Buffer.from('\u{1F9E9}', 'utf-8'), Z]));

console.log('\n=== E. what the resolver says for the leftovers we hand it ===');
for (const [lbl, buf] of [
    ['"\\0"',                Z],
    ['"<name>\\0" (model A leftover)', Buffer.concat([NB, Z])],
    ['"\\0<name>\\0" (model B leftover)', Buffer.concat([Z, NB, Z])],
    ['"emoji\\0<name>\\0" (pre-R9-1 leftover)', Buffer.concat([EM, Z, NB, Z])],
] as [string, Buffer][]) {
    const a = await res(sliceOf(buf), CATEGORY_WALLET);
    console.log(`  ${lbl.padEnd(40)} exit=${a.exit} bits=${a.bits}/${buf.length * 8} rec=${a.rec ? 'FOUND' : 'null'}`);
}
