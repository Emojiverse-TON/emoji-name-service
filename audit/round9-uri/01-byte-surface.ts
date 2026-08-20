// R9-URI audit 01 — WHICH BYTES SURVIVE assertUriSuffix AND STILL CHANGE THE URL.
//
// assertUriSuffix accepts every byte b where  b >= 0x21 && b != 0x7F && b != 0x23 && b != 0x3F.
// This file asks, for each accepted byte: does a REAL URL parser (WHATWG, i.e.
// what fetch/curl/every browser and every marketplace backend uses) still hand
// the origin a DIFFERENT resource than the one the chain named?
//
// Run:  npx tsx audit/round9-uri/01-byte-surface.ts
import { encodeUriSuffix, decodeUriSuffix } from '../../wrappers/EmojiRegistrarV4';

const BASE = 'https://api.emojiverse.xyz/item/';

/** exactly the on-chain rule */
function chainAccepts(b: number): boolean {
    return b >= 0x21 && b !== 0x7f && b !== 0x23 && b !== 0x3f;
}

/** the Vercel route from docs/VERCEL_NFT_PIPELINE.md §3, verbatim */
function decodeSuffixSpec(raw: string): string {
    let out: string;
    try { out = decodeURIComponent(raw); } catch { out = raw; }
    return out.replace(/%23/gi, '#').replace(/%3F/gi, '?');
}

/** what the origin actually receives for a composed URI */
function origin(uri: string) {
    const u = new URL(uri);
    return { path: u.pathname, query: u.search, frag: u.hash, host: u.host };
}

console.log('=== A. per-byte: does the composed URI still point at /item/<that suffix>? ===\n');

const rows: { byte: number; ch: string; note: string }[] = [];
for (let b = 0x00; b <= 0xff; b++) {
    if (!chainAccepts(b)) continue;
    if (b >= 0x80) continue;                       // non-ASCII: UTF-8 body, checked in §C
    const ch = String.fromCharCode(b);
    // suffix = the byte plus a marker, so we can see what the origin keeps
    const suffix = `AA${ch}BB`;
    let o;
    try { o = origin(BASE + suffix); } catch (e: any) { rows.push({ byte: b, ch, note: 'URL() THREW: ' + e.message }); continue; }
    const problems: string[] = [];
    if (o.host !== 'api.emojiverse.xyz') problems.push(`HOST CHANGED -> ${o.host}`);
    if (o.frag) problems.push(`fragment split: ${JSON.stringify(o.frag)}`);
    if (o.query) problems.push(`query split: ${JSON.stringify(o.query)}`);
    if (!o.path.startsWith('/item/')) problems.push(`ESCAPED /item/ -> ${o.path}`);
    if (o.path.slice('/item/'.length).split('/').length > 1) problems.push(`extra path segment: ${o.path}`);
    // and does the route's decode give the suffix back?
    const back = decodeSuffixSpec(o.path.replace(/^\/item\//, ''));
    if (back !== suffix && problems.length === 0) problems.push(`route decode drift: ${JSON.stringify(back)}`);
    if (problems.length) rows.push({ byte: b, ch, note: problems.join('; ') });
}
for (const r of rows) console.log(`  0x${r.byte.toString(16).padStart(2, '0')} ${JSON.stringify(r.ch)}  ${r.note}`);
if (!rows.length) console.log('  (none)');

console.log('\n=== B. structural sequences the chain accepts verbatim ===\n');
const seqs = [
    '../../evil',
    '..%2F..%2Fevil',
    '%2E%2E%2F%2E%2E%2Fevil',
    '%2F..%2F..%2Fevil',
    '\\..\\..\\evil',
    '..\\..\\evil',
    '%23',                 // a literal, chain-legal '%23' that is NOT from encodeUriSuffix
    '%2523',
    '🚀%23',
    'x;y',
    'x@evil.com',
    '//evil.com/x',
    '..;/..;/evil',
    '%00',
    '.',
    '..',
];
for (const s of seqs) {
    const bytes = Buffer.from(s, 'utf8');
    const ok = [...bytes].every(chainAccepts);
    let path = '(throw)', frag = '', back = '';
    try { const o = origin(BASE + s); path = o.path; frag = o.frag; back = decodeSuffixSpec(o.path.replace(/^\/item\//, '')); } catch {}
    console.log(`  ${JSON.stringify(s).padEnd(28)} chain=${ok ? 'ACCEPT' : 'reject'}  origin path=${JSON.stringify(path)}${frag ? ' frag=' + JSON.stringify(frag) : ''}`);
    console.log(`  ${' '.repeat(28)} route decodeSuffix() -> ${JSON.stringify(back)}`);
}

console.log('\n=== C. the WHATWG parser rewrites the path BEFORE the request leaves the client ===\n');
for (const s of ['../../collection.json', '..\\..\\collection.json', '🚀/../../collection.json']) {
    const u = new URL(BASE + s);
    console.log(`  suffix ${JSON.stringify(s)}`);
    console.log(`     composed  ${BASE + s}`);
    console.log(`     requested ${u.toString()}`);
    console.log(`     path      ${u.pathname}   <-- what the origin sees`);
}

console.log('\n=== D. control: does encodeUriSuffix protect any of these? ===\n');
for (const s of ['../../evil', '\\..\\evil', '%2F', 'a%23b']) {
    console.log(`  encodeUriSuffix(${JSON.stringify(s)}) = ${JSON.stringify(encodeUriSuffix(s).toString('utf8'))}`);
}
