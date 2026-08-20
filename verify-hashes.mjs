// R21-I7 — DOES THE BUILD MATCH THE PUBLISHED CODE-HASH TABLE?
//
// The CI step named "Code hashes match the published table" ran `verify:scan`,
// which checks no hash: verify-scan.mjs mirrors `checkCanonicalName`'s byte
// ranges. Useful, and completely unrelated to its step name. Until this file
// existed, NOTHING in CI compared a compiled artifact against the hashes
// README_BACKEND.md publishes — and those hashes are load-bearing:
//
//   * the item code hash is an input to every item's address, so a change moves
//     every NFT address in the system;
//   * integrators, the vanity-salt mine and the deploy plan all quote them;
//   * three of the four moved in R21 alone.
//
// This script COMPILES FROM SOURCE (it does not read build/, which can be stale
// — R17 found the only hash pin in the repo loading a stale artifact) and
// compares against the table PARSED OUT OF README_BACKEND.md. A mismatch names
// the contract, both hashes, and which side to fix.
//
//   node verify-hashes.mjs            # fail on any mismatch
//   node verify-hashes.mjs --update   # print the table rows to paste back
import { runTolkCompiler } from '@ton/tolk-js';
import { readFileSync } from 'fs';
import { join } from 'path';

// R30-D3. THIS SCRIPT READ EXACTLY ONE FILE, AND IT WAS NOT THE RUNBOOK.
//
// Every rationale above applies at least as strongly to `docs/LAUNCH_READINESS.md`
// — the document an operator follows on launch day, and the one that tells them
// which hashes the VANITY SALT must be mined against — and to
// `INTEGRATION_READINESS.md`, which is what an integrator reads. Neither was in
// scope, and both had drifted: LAUNCH_READINESS published the whole R24 row (all
// four wrong) and INTEGRATION_READINESS had the collection row stale with the
// other three current, which is worse because it looks maintained.
//
// The R13 correction records the identical failure and its remedy ("preflight now
// derives these from build/, so the table cannot be the authority again") closed
// the runtime path and left the documents unwatched. Every file that publishes a
// row is checked now; a file with no matching row is reported and skipped rather
// than silently passing.
const DOCS = ['README_BACKEND.md', 'docs/LAUNCH_READINESS.md', 'INTEGRATION_READINESS.md'];
const README = DOCS[0];
const UPDATE = process.argv.includes('--update');

// | `emoji_registrar_v4.tolk` | `46B217DE3E706844` | ... |
const ROW = /^\|\s*`(\w+\.tolk)`\s*\|\s*`([0-9A-Fa-f]{16})`\s*\|/gm;

/** doc -> Map(contract -> published hash). Only the FIRST row per contract per
 *  file is the live table; later rows are the "what moved when" history blocks. */
const tables = new Map();
for (const doc of DOCS) {
    const t = new Map();
    for (const m of readFileSync(doc, 'utf8').matchAll(ROW)) {
        const k = m[1].replace(/\.tolk$/, '');
        if (!t.has(k)) t.set(k, m[2].toUpperCase());
    }
    tables.set(doc, t);
}
const published = tables.get(README);

if (published.size === 0) {
    console.error(`FATAL: no code-hash table found in ${README}.`);
    console.error('This script parses rows of the form: | `emoji_nft_item.tolk` | `49C95BD48490DA65` | ... |');
    console.error('If the table moved or changed shape, FIX THIS PARSER — do not delete the step.');
    process.exit(2);
}

const compile = async (t) => {
    const res = await runTolkCompiler({
        entrypointFileName: `contracts/${t}.tolk`,
        fsReadCallback: (p) => readFileSync(
            p.startsWith('@stdlib/')
                ? join('node_modules/@ton/tolk-js/dist/tolk-stdlib', p.slice(8) + (p.endsWith('.tolk') ? '' : '.tolk'))
                : p, 'utf-8'),
    });
    if (res.status !== 'ok') throw new Error(`${t} did not compile: ${res.message}`);
    return res.codeHashHex.slice(0, 16).toUpperCase();
};

let bad = 0;
const rows = [];
for (const [name, want] of published) {
    let got;
    try { got = await compile(name); }
    catch (e) { console.error(`FAIL  ${name}: ${e.message}`); bad++; continue; }
    const ok = got === want;
    if (!ok) bad++;
    rows.push([ok ? 'ok  ' : 'FAIL', name, want, got]);
}

const w = Math.max(...rows.map((r) => r[1].length));
console.log(`code hashes vs ${README} (freshly compiled, Tolk ${
    JSON.parse(readFileSync('package.json', 'utf8')).dependencies['@ton/tolk-js']}):`);
for (const [tag, name, want, got] of rows) {
    console.log(`  ${tag} ${name.padEnd(w)}  published ${want}  built ${got}`
        + (want === got ? '' : '   <<< MISMATCH'));
}

// R30-D3: the same comparison against every OTHER document that publishes a table.
const built = new Map(rows.map(([, name, , got]) => [name, got]));
for (const doc of DOCS.slice(1)) {
    const t = tables.get(doc);
    if (t.size === 0) {
        console.log(`\n${doc}: no code-hash table row matched — NOT CHECKED.`);
        console.log('  If this file is supposed to publish one, fix its table or this parser.');
        continue;
    }
    console.log(`\ncode hashes vs ${doc}:`);
    for (const [name, want] of t) {
        const got = built.get(name);
        if (!got) { console.log(`  ??   ${name.padEnd(w)}  published ${want}  (not in ${README}'s table)`); continue; }
        const ok = got === want;
        if (!ok) bad++;
        console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name.padEnd(w)}  published ${want}  built ${got}`
            + (ok ? '' : '   <<< MISMATCH'));
    }
}

if (UPDATE) {
    console.log('\n--- table rows (paste into EVERY document above) ---');
    for (const [, name, , got] of rows) console.log(`| \`${name}.tolk\` | \`${got}\` |`);
}

if (bad) {
    console.error(`\n${bad} contract(s) do not match the published table.`);
    console.error('Either the table is stale (re-publish it: the item hash is an input to every');
    console.error('item ADDRESS, so a moved hash moves every NFT in the system and the vanity');
    console.error('salt must be re-mined), or the build is not what was reviewed.');
    process.exit(1);
}
console.log(`\nall ${rows.length} published hashes match a fresh compile.`);
