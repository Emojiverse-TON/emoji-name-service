/**
 * R27/URI — the whole frozen namespace, through URI construction.
 *
 * Pure TypeScript (no sandbox): drives every unit of wrappers/emoji-table.json
 * through encodeUriSuffix -> composed URI -> new URL() -> the Vercel route's
 * decode, and looks for collisions and for anything that breaks an HTTP path.
 *
 * Read-only. Prints; asserts nothing.
 */
import { readFileSync } from 'node:fs';
import { encodeUriSuffix, decodeUriSuffix, uriSuffixCell, URI_BYTES_PER_CELL, URI_MAX_CELLS }
    from '../../../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName, MAX_NAME_BYTES } from '../../../wrappers/normalization';

const BASE = 'https://api.emojiverse.xyz/item/';

const table = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8')) as
    { codepoints: string[]; sequences: string[] };

// exactly the two lists the frozen artifact holds, un-deduped: 2,055 entries
const rawUnits: string[] = [
    ...table.codepoints.map(c => String.fromCodePoint(parseInt(c.slice(2), 16))),
    ...table.sequences.map(q => q.split('-').map(h => String.fromCodePoint(parseInt(h, 16))).join('')),
];
console.log(`frozen entries              ${rawUnits.length}  `
    + `(codepoints ${table.codepoints.length} + sequences ${table.sequences.length})`);

// canonical single-unit forms
const canonUnits: string[] = [];
const rejected: Record<string, number> = {};
for (const u of rawUnits) {
    const n = normalizeEmojiName(u);
    if (!n.ok) { rejected[n.reason!] = (rejected[n.reason!] ?? 0) + 1; continue; }
    canonUnits.push(n.canonical);
}
const distinct = [...new Set(canonUnits)].sort();
console.log(`accepted as 1-unit names    ${canonUnits.length}  (rejected: ${JSON.stringify(rejected)})`);
console.log(`distinct canonical units    ${distinct.length}`);

// ---------------------------------------------------------------- the corpus
// every distinct unit as a single, every adjacent pair, and every unit doubled.
const names = new Set<string>();
for (const u of distinct) names.add(u);
for (let i = 0; i < distinct.length; i++) {
    const a = distinct[i], b = distinct[(i + 1) % distinct.length];
    for (const cand of [a + b, a + a]) {
        const n = normalizeEmojiName(cand);
        if (n.ok) names.add(n.canonical);
    }
}
// the documented worst cases: three subdivision flags, and 7 of the widest unit
const ENG = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
const SCT = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}';
const WLS = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}';
for (const cand of [ENG + SCT, ENG + SCT + WLS, ENG + SCT + WLS + ENG]) {
    const n = normalizeEmojiName(cand);
    if (n.ok) names.add(n.canonical);
}
// keycaps, explicitly — the '#'/'*' bases
for (const b of [...'0123456789#*']) {
    const k = b + '️⃣';
    const n = normalizeEmojiName(k);
    if (n.ok) { names.add(n.canonical); names.add(n.canonical + n.canonical); }
    const n2 = normalizeEmojiName('\u{1F680}' + k);
    if (n2.ok) names.add(n2.canonical);
    const n3 = normalizeEmojiName(k + '\u{1F680}');
    if (n3.ok) names.add(n3.canonical);
}
// explicit names the docs and runbooks name
for (const cand of ['\u{1F680}\u{1F319}', '\u{1F436}\u{1F431}', '\u{1F984}',
                    '\u{1F41F}\u{1F420}', '\u{2764}\u{FE0F}\u{1F525}']) {
    const n = normalizeEmojiName(cand);
    if (n.ok) names.add(n.canonical);
}
// R27: a large pseudo-random multi-length spread, 1..7 units, deterministic seed.
// The point is a collision search over a corpus much larger than the table.
let seed = 0x9e3779b9;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000);
for (let k = 0; k < 200_000; k++) {
    const len = 1 + Math.floor(rnd() * 7);
    let s = '';
    for (let j = 0; j < len; j++) s += distinct[Math.floor(rnd() * distinct.length)];
    const n = normalizeEmojiName(s);
    if (n.ok) names.add(n.canonical);
}
const corpus = [...names];
console.log(`corpus (names under test)   ${corpus.length}\n`);

// ------------------------------------------------------------------ measure
interface Row { name: string; suffix: string; uri: string; cells: number; bytes: number; }
const rows: Row[] = [];
const bySuffix = new Map<string, string[]>();
const byUri = new Map<string, string[]>();
const byPathname = new Map<string, string[]>();
const problems: string[] = [];
const cellHist: Record<number, number> = {};
let nonAscii = 0, overCeiling = 0, urlThrew = 0, pathMismatch = 0;
let decodeMismatch = 0, vercelMismatch = 0, hostMoved = 0, fragOrQuery = 0;

const vercelDecode = (raw: string): string => {
    // docs/VERCEL_NFT_PIPELINE.md §3 verbatim: decodeURIComponent, then per-byte.
    let once: string;
    try { once = decodeURIComponent(raw); } catch { once = raw; }
    return decodeUriSuffix(once);
};

for (const name of corpus) {
    const sBuf = encodeUriSuffix(name);
    const suffix = sBuf.toString('latin1');
    const uri = BASE + suffix;

    // ASCII-ness (TEP-64 requires it)
    if (sBuf.some(b => b >= 0x80)) { nonAscii++; problems.push(`NON-ASCII suffix: ${name}`); }
    // cell chain
    const cells = Math.max(1, Math.ceil(sBuf.length / URI_BYTES_PER_CELL));
    cellHist[cells] = (cellHist[cells] ?? 0) + 1;
    if (cells > URI_MAX_CELLS) { overCeiling++; problems.push(`OVER ${URI_MAX_CELLS} CELLS: ${name}`); }
    // the wrapper must be able to build it
    try { uriSuffixCell(name); } catch (e: any) { problems.push(`uriSuffixCell threw: ${name}: ${e.message}`); }

    // WHATWG parse
    let u: URL | null = null;
    try { u = new URL(uri); } catch { urlThrew++; problems.push(`new URL() THREW: ${name}`); }
    if (u) {
        if (u.pathname !== '/item/' + suffix) {
            pathMismatch++;
            problems.push(`PATHNAME MOVED: ${name}\n    wanted /item/${suffix}\n    got    ${u.pathname}`);
        }
        if (u.hash || u.search) { fragOrQuery++; problems.push(`FRAGMENT/QUERY: ${name} hash=${u.hash} search=${u.search}`); }
        if (u.host !== 'api.emojiverse.xyz' || u.protocol !== 'https:') {
            hostMoved++; problems.push(`ORIGIN MOVED: ${name} -> ${u.origin}`);
        }
        if (u.href !== uri) { problems.push(`HREF REWRITTEN: ${name}\n    in  ${uri}\n    out ${u.href}`); }
    }

    // round trips
    if (decodeUriSuffix(suffix) !== name) { decodeMismatch++; problems.push(`decodeUriSuffix !=: ${name}`); }
    const viaRoute = vercelDecode(u ? u.pathname.replace(/^\/item\//, '') : suffix);
    if (viaRoute !== name) {
        vercelMismatch++;
        problems.push(`VERCEL ROUTE DECODE !=: ${JSON.stringify(name)} -> ${JSON.stringify(viaRoute)}`);
    }
    // a client that double-encodes (the checklist's %2523 case)
    if (vercelDecode(encodeURIComponent(suffix)) !== name) {
        problems.push(`DOUBLE-ENCODED CLIENT !=: ${name}`);
    }

    rows.push({ name, suffix, uri, cells, bytes: sBuf.length });
    (bySuffix.get(suffix) ?? bySuffix.set(suffix, []).get(suffix)!).push(name);
    (byUri.get(uri) ?? byUri.set(uri, []).get(uri)!).push(name);
    const key = u ? u.pathname : uri;
    (byPathname.get(key) ?? byPathname.set(key, []).get(key)!).push(name);
}

// what the ORIGIN receives — everything up to the first '#' or '?', dot-segments applied
const originPath = new Map<string, string[]>();
for (const r of rows) {
    const p = new URL(r.uri).pathname;
    (originPath.get(p) ?? originPath.set(p, []).get(p)!).push(r.name);
}

console.log('── shape ─────────────────────────────────────────────────────');
let _mn = Infinity, _mx = 0; for (const r of rows) { if (r.bytes < _mn) _mn = r.bytes; if (r.bytes > _mx) _mx = r.bytes; }
console.log(`suffix bytes    min ${_mn}  max ${_mx}  (ceiling ${URI_BYTES_PER_CELL * URI_MAX_CELLS})`);
console.log(`cells           ${JSON.stringify(cellHist)}`);
console.log(`non-ASCII suffixes                ${nonAscii}`);
console.log(`over ${URI_MAX_CELLS}-cell ceiling                ${overCeiling}`);
console.log('\n── HTTP path fidelity ────────────────────────────────────────');
console.log(`new URL() threw                   ${urlThrew}`);
console.log(`pathname != /item/<suffix>        ${pathMismatch}`);
console.log(`fragment or query appeared        ${fragOrQuery}`);
console.log(`origin moved                      ${hostMoved}`);
console.log('\n── round trips ───────────────────────────────────────────────');
console.log(`decodeUriSuffix mismatches        ${decodeMismatch}`);
console.log(`Vercel-route decode mismatches    ${vercelMismatch}`);

console.log('\n── collisions ────────────────────────────────────────────────');
const dup = (m: Map<string, string[]>) => [...m.entries()].filter(([, v]) => v.length > 1);
for (const [label, m] of [['suffix', bySuffix], ['full URI', byUri],
                          ['origin pathname', originPath]] as [string, Map<string, string[]>][]) {
    const d = dup(m);
    console.log(`${label.padEnd(18)} distinct ${m.size} / ${rows.length} names   collisions ${d.length}`);
    for (const [k, v] of d.slice(0, 20)) console.log(`    ${JSON.stringify(k)}  <-  ${v.map(x => JSON.stringify(x)).join(', ')}`);
}

console.log('\n── samples ───────────────────────────────────────────────────');
const show = (n: string) => {
    const r = rows.find(x => x.name === n);
    if (!r) { console.log(`  (${JSON.stringify(n)} not in corpus)`); return; }
    console.log(`  ${n}  ->  ${r.uri}`);
    console.log(`     bytes ${r.bytes}  cells ${r.cells}  pathname ${new URL(r.uri).pathname}`);
};
show('\u{1F680}\u{1F319}');                 // 🚀🌙
show('#️⃣');                      // #️⃣
show('\u{1F680}#️⃣');             // 🚀#️⃣
show('*️⃣');                      // *️⃣
show('1️⃣' + '2️⃣');    // 1️⃣2️⃣
show(ENG + SCT);
show(ENG + SCT + WLS);

const worst = rows.slice().sort((a, b) => b.bytes - a.bytes).slice(0, 5);
console.log('\n  longest suffixes:');
for (const r of worst) console.log(`     ${r.bytes.toString().padStart(3)} bytes / ${r.cells} cell(s)  ${r.name}`);

if (problems.length) {
    console.log(`\n── PROBLEMS (${problems.length}) ──`);
    for (const p of problems.slice(0, 60)) console.log('  ' + p);
} else {
    console.log('\nno problems found in the corpus sweep.');
}

// ------------------------------------------------- the theoretical ceiling
console.log('\n── ceiling ───────────────────────────────────────────────────');
const widest = distinct.map(u => ({ u, b: Buffer.byteLength(u, 'utf8') })).sort((a, b) => b.b - a.b)[0];
console.log(`widest single unit  ${widest.u}  ${widest.b} raw bytes -> ${encodeUriSuffix(widest.u).length} encoded`);
console.log(`MAX_NAME_BYTES ${MAX_NAME_BYTES} fully encoded = ${MAX_NAME_BYTES * 3} bytes; `
    + `${URI_MAX_CELLS} cells hold ${URI_BYTES_PER_CELL * URI_MAX_CELLS}`);
