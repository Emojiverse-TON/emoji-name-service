// R21-I8 — TSA AS A REGRESSION BOUND IN CI (modes D + F only).
//
// audit/round21/tsa/TSA_ROUND21.md §"Should this go in CI?" recommends exactly
// two assertions, and this script is that recommendation, executable:
//
//     arithmetic (exit 4 / 5 / 8, division by zero) == 0    on receivers   <- the one worth having
//     cell-underflow <= a committed per-contract ceiling                   <- a ratchet
//
// Mode E (--analyze-all-methods) is DELIBERATELY NOT RUN: 208s on the registrar
// for one real finding and 97 artefacts of a fully-symbolic stack invoking
// internal helpers no call site could reach. Run it by hand when get-methods
// change. D+F is ~50s for the whole system.
//
// ---------------------------------------------------------------------------
// THE RATCHET WAS RE-BASELINED BEFORE IT WAS WIRED  (R21-I8)
// ---------------------------------------------------------------------------
// TSA_ROUND21.md quotes 87 / 45 / 34 / 18, measured on the PRE-R21-FIX build
// DF6B8A11047069C7 / FAFF3635BB85F94E / 9E9F0B3791770749. R21-1 and R21-2 added
// body-ref parse guards and three of the four code hashes moved, so those numbers
// could only be loose — a ceiling nobody would ever hit is a green tick that means
// nothing. Re-measured on 585BCE1297C6EE77 / CD70CD6FEB990C8F / F334498CD0B916BF
// (and again in R22 on 46B217DE3E706844 / CD70CD6FEB990C8F / 49C95BD48490DA65,
// where all four ceilings came out identical — a constant-only change moves no
// parse path):
//
//     mode D (receivers):  registrar 87 -> 79    item 34 -> 27
//                          collection 45 -> 45   resolver 18 -> 18 (code unchanged since R7)
//
// so TWO of the three moved contracts tightened and the collection did not — the
// R21 collection change was not on a parse path TSA reaches in mode D. The
// committed ceiling is max(D, F) per contract, because mode F (bounced inputs) is
// the higher of the two everywhere and is also in the gate.
//
// The baseline records the code hash each ceiling was measured against. If the
// ratchet is ever un-baselined (`"baselined": false`) this script REFUSES to run
// rather than passing on stale numbers. Re-baseline with:
//
//     npx tsx scripts/tsa-state.ts /tmp/tsa/state21      # driven c4 for THIS build
//     TSA_JAR=/path/to/tsa-cli.jar node scripts/tsa-gate.mjs --rebaseline
//
// and commit audit/round21/tsa/tsa-baseline.json with the build it measured.
//
// If the TSA CLI jar is not present, the script SKIPS WITH A PRINTED REASON and
// exits 0 — the same discipline as the `describe.runIf` specs under audit/. It
// never silently passes.
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'fs';
import { execFileSync } from 'child_process';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const TSA_DIR = join(REPO, 'audit/round21/tsa');
const BASELINE = join(TSA_DIR, 'tsa-baseline.json');
const JAR = process.env.TSA_JAR || '/tmp/tsa/tsa-cli.jar';
const STATE = process.env.TSA_STATE || '/tmp/tsa/state21';
const TIMEOUT = process.env.TSA_TIMEOUT || '300';
const REBASELINE = process.argv.includes('--rebaseline');

const CONTRACTS = [
    ['emoji_registrar_v4', 'registrar'],
    ['emoji_nft_collection', 'collection'],
    ['emoji_nft_item', 'item'],
    ['emoji_resolver_v2', 'resolver'],
];
// TSA ruleIds that mean "the contract can hit a TVM arithmetic fault".
const ARITHMETIC = new Set([
    'integer-overflow', 'integer-out-of-range', 'cell-overflow', 'division-by-zero',
]);

// R22-2. THE RATCHET IS ITSELF A MEASURED ARTEFACT, AND NOTHING CHECKED ITS AGE.
//
// The baseline records the code hash each ceiling was measured against — the
// comment above says so, and says a stale baseline should be "legible at a
// glance". It was not legible to the SCRIPT: nothing compared those hashes to
// the build being gated, so a ceiling measured on one build silently kept
// passing another. That is the same class as ITEM_FULL_RENT (R22-1): a constant
// sized against a measured artefact, with no check that the artefact still
// exists. R22 moved two of the four hashes for two integer literals, which is
// exactly the change most likely to be waved through.
//
// A stale ceiling is not necessarily WRONG — it is unverified, which is what a
// ratchet is supposed to rule out. So: refuse when TSA can actually run, and say
// so in the skip when it cannot.
const { Cell } = await import('@ton/core');
const currentHashes = () => Object.fromEntries(CONTRACTS.map(([code]) => [code,
    Cell.fromBase64(readFileSync(join(REPO, `build/${code}.boc.b64`), 'utf8').trim())
        .hash().toString('hex').slice(0, 16).toUpperCase()]));

/** Contracts whose committed ceiling was measured against a DIFFERENT build. */
function staleCeilings(base) {
    const now = currentHashes();
    return CONTRACTS
        .map(([code]) => [code, base.codeHashes?.[code], now[code]])
        .filter(([, want, got]) => want !== got);
}

function skip(reason, extra = []) {
    console.log('TSA GATE: SKIPPED');
    console.log(`  reason: ${reason}`);
    for (const line of extra) console.log(`  ${line}`);
    console.log('  This is a skip, not a pass. The arithmetic==0 property is NOT checked on');
    console.log('  this run. See scripts/tsa-gate.mjs for how to arm it.');
    process.exit(0);
}

const base = existsSync(BASELINE)
    ? JSON.parse(readFileSync(BASELINE, 'utf8'))
    : { baselined: false, note: 'never measured', ceilings: {}, codeHashes: {} };

const stale = REBASELINE ? [] : staleCeilings(base);
const staleLines = stale.length ? [
    `RATCHET STALE: ${stale.length} of ${CONTRACTS.length} ceilings were measured against a`,
    `  DIFFERENT BUILD than the one in build/ (R22-2):`,
    ...stale.map(([code, want, got]) => `    ${code.padEnd(22)} baseline ${want ?? '(none)'} -> built ${got}`),
    `  Re-measure and commit audit/round21/tsa/tsa-baseline.json:`,
    `    npx tsx scripts/tsa-state.ts /tmp/tsa/state21`,
    `    TSA_JAR=... node scripts/tsa-gate.mjs --rebaseline`,
] : [];

if (!existsSync(JAR)) skip(`TSA CLI jar not found at ${JAR} (set TSA_JAR)`, staleLines);

if (!base.baselined && !REBASELINE) {
    console.error('TSA GATE: REFUSING TO RUN AGAINST AN UNBASELINED RATCHET.');
    console.error(`  ${BASELINE} says baselined=false.`);
    console.error(`  note: ${base.note}`);
    console.error('  The ceilings in TSA_ROUND21.md were measured on the PRE-R21-FIX build and');
    console.error('  three of the four contracts have moved since. Re-measure and commit:');
    console.error('    TSA_JAR=... node scripts/tsa-gate.mjs --rebaseline');
    process.exit(1);
}

// R22-2. Same refusal, detected by HASH rather than by a flag somebody has to
// remember to flip. `baselined: false` catches "never measured"; this catches
// "measured, against something else", which is the state every code change
// leaves behind and which nothing previously reported.
if (stale.length) {
    console.error('TSA GATE: REFUSING TO PASS A RATCHET MEASURED ON ANOTHER BUILD.');
    for (const line of staleLines) console.error(`  ${line}`);
    console.error('  A ceiling nobody re-measured is a green tick that means nothing — which is');
    console.error('  the exact argument this file already makes for re-baselining after R21.');
    process.exit(1);
}

// The c4 must be DRIVEN state for THIS build, not a hand-built cell and not a
// stale export: TSA_ROUND21.md measured 230 findings against 36 when the c4 was
// left unconstrained, and none of the extra 194 were real. Generate it if it is
// not already there, so `npm run ci:tsa` is one command.
if (!existsSync(join(STATE, 'registrar-real.boc'))) {
    console.log(`no driven c4 at ${STATE} — generating with scripts/tsa-state.ts`);
    try {
        execFileSync('npx', ['tsx', join(HERE, 'tsa-state.ts'), STATE],
                     { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
        skip(`could not build the driven c4: ${String(e.message).split('\n')[0]}`);
    }
}

// Fresh BOCs from the CURRENT build, not the round-21 scratch copies.
const bocDir = join(TSA_DIR, 'boc-current');
mkdirSync(bocDir, { recursive: true });
for (const [code] of CONTRACTS) {
    const b64 = readFileSync(join(REPO, `build/${code}.boc.b64`), 'utf8').trim();
    writeFileSync(join(bocDir, `${code}.boc`), Buffer.from(b64, 'base64'));
}

const MODES = { D: [], F: ['--analyze-bounced-messages'] };
const measured = {};
const byMode = {};
let failures = [];

for (const [code, state] of CONTRACTS) {
    const c4 = join(STATE, `${state}-real.boc`);
    if (!existsSync(c4)) skip(`no driven c4 for ${state} at ${c4}`);
    const data = readFileSync(c4).toString('hex');
    let cellUnderflow = 0;
    const perMode = {};
    const arith = [];

    for (const [mode, flags] of Object.entries(MODES)) {
        const out = join(TSA_DIR, 'sarif', `${code}.${mode}.ci.sarif`);
        const t0 = Date.now();
        try {
            execFileSync('java', ['-Xmx4g', '-jar', JAR, 'boc',
                '-i', join(bocDir, `${code}.boc`), '-d', data, '-o', out,
                '--timeout', TIMEOUT, '--solver-timeout', '3',
                '--continue-on-contract-exception', ...flags],
                { stdio: ['ignore', 'pipe', 'pipe'], timeout: (Number(TIMEOUT) + 300) * 1000 });
        } catch (e) {
            failures.push(`${code} mode ${mode}: TSA itself failed (${e.message.split('\n')[0]})`);
            continue;
        }
        const results = JSON.parse(readFileSync(out, 'utf8')).runs?.[0]?.results ?? [];
        const counts = {};
        for (const r of results) counts[r.ruleId ?? '?'] = (counts[r.ruleId ?? '?'] ?? 0) + 1;
        perMode[mode] = counts['cell-underflow'] ?? 0;
        cellUnderflow = Math.max(cellUnderflow, counts['cell-underflow'] ?? 0);
        for (const [rule, n] of Object.entries(counts))
            if (ARITHMETIC.has(rule)) arith.push(`${mode}:${rule}=${n}`);
        console.log(`  ${code.padEnd(22)} ${mode}  ${((Date.now() - t0) / 1000).toFixed(0)}s  `
            + `results=${results.length} cell-underflow=${counts['cell-underflow'] ?? 0} `
            + `user-defined-error=${counts['user-defined-error'] ?? 0}`);
    }

    measured[code] = cellUnderflow;      // the ceiling is max(D, F)
    byMode[code] = perMode;

    // ASSERTION 1 — the one worth having. Arithmetic faults on a receiver path
    // are never by design; user-defined-error (the contracts' own typed refusals)
    // is, which is why it is not counted here.
    if (arith.length) failures.push(`${code}: ARITHMETIC FAULT REACHABLE — ${arith.join(', ')}`);

    // ASSERTION 2 — the ratchet.
    //
    // A ratchet has two failure modes and they need DIFFERENT actions, so the
    // message says which is which rather than just printing a number. Adding a
    // legitimate parse path (a new message arm, a new getter that loads a ref)
    // raises this count for a good reason, and the correct response is to
    // re-baseline deliberately — not to widen the ceiling by hand, and not to
    // delete the step. Only the operator knows which of the two happened, so the
    // failure states the choice instead of implying there is only one.
    if (!REBASELINE) {
        const ceiling = base.ceilings[code];
        if (ceiling === undefined) failures.push(`${code}: no committed ceiling`);
        else if (cellUnderflow > ceiling)
            failures.push(`${code}: cell-underflow ${cellUnderflow} > ceiling ${ceiling} (+${cellUnderflow - ceiling}).\n`
                + `      EITHER a parse path lost its guard — find it: the SARIF is\n`
                + `      ${join(TSA_DIR, 'sarif', `${code}.{D,F}.ci.sarif`)}\n`
                + `      and audit/round21/tsa/triage.py groups it by sink;\n`
                + `      OR a legitimate parse path was added, in which case THE RATCHET NEEDS BUMPING:\n`
                + '        npx tsx scripts/tsa-state.ts /tmp/tsa/state21\n'
                + '        TSA_JAR=... node scripts/tsa-gate.mjs --rebaseline\n'
                + `      and commit audit/round21/tsa/tsa-baseline.json with the build it measured.\n`
                + '      Do not edit the ceiling by hand: the baseline records the code hash it was\n'
                + '      measured against, and a hand-edited number loses that.');
    }
}

if (REBASELINE) {
    // Record the CODE HASH each ceiling was measured against, so a stale baseline
    // is legible at a glance rather than needing a re-run to detect.
    const { Cell } = await import('@ton/core');
    const hashes = {};
    for (const [code] of CONTRACTS) {
        const b64 = readFileSync(join(REPO, `build/${code}.boc.b64`), 'utf8').trim();
        hashes[code] = Cell.fromBase64(b64).hash().toString('hex').slice(0, 16).toUpperCase();
    }
    writeFileSync(BASELINE, JSON.stringify({
        baselined: true,
        measuredAt: new Date().toISOString(),
        note: 'R21-I8. Ceiling = max(mode D receivers, mode F bounced) cell-underflow per contract, '
            + 'driven c4 from scripts/tsa-state.ts, TSA --timeout ' + TIMEOUT + ', solver-timeout 3. '
            + 'Mode E is deliberately excluded (208s on the registrar for one real finding and 97 '
            + 'artefacts of a fully-symbolic stack). The arithmetic==0 assertion is separate and '
            + 'unconditional; this file only holds the ratchet.',
        supersedes: {
            note: 'TSA_ROUND21.md quoted 87/45/34/18 (mode D only), measured on the PRE-R21-FIX '
                + 'build DF6B8A11047069C7 / FAFF3635BB85F94E / 9E9F0B3791770749. Re-measured here '
                + 'on the R21 build: mode D is now registrar 79 (was 87), collection 45 (was 45), '
                + 'item 27 (was 34), resolver 18 (was 18) — so two of the three moved contracts '
                + 'tightened and the collection did not.',
            modeDCeilings: { emoji_registrar_v4: 87, emoji_nft_collection: 45, emoji_nft_item: 34, emoji_resolver_v2: 18 },
        },
        ceilings: measured,
        byMode,
        codeHashes: hashes,
    }, null, 2) + '\n');
    console.log(`\nre-baselined -> ${BASELINE}`);
    console.log(JSON.stringify(measured, null, 2));
    console.log('COMMIT THIS FILE together with the build it was measured against.');
    process.exit(failures.length ? 1 : 0);
}

if (failures.length) {
    console.error('\nTSA GATE: FAILED');
    for (const f of failures) console.error(`  ${f}`);
    process.exit(1);
}
console.log('\nTSA GATE: clean — arithmetic 0 on receivers (modes D+F), cell-underflow within ceiling.');
console.log('  CAVEATS, which must travel with this tick (TSA_ROUND21.md):');
console.log('   * the registrar is 58.6% covered on method 0 (47.0% transitive): SHA256U is');
console.log('     unimplemented in TSA, and assertCanonicalName sits at the top of all four');
console.log('     issuance handlers — so this is "no arithmetic fault in the covered part",');
console.log('     and issuance is the least-covered part. Its coverage is the sandbox suite.');
console.log('   * the c4 must be DRIVEN (scripts/tsa-state.ts); an unconstrained c4 produced');
console.log('     230 findings against 36 and none of the extra ones were real.');
