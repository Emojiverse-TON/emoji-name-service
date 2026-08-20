// R21-I9 — NIGHTLY MUTATION SMOKE: does the gate still catch a real break?
//
// A green test suite proves the tests pass. It does not prove they would FAIL if
// the contract were wrong, and the R21 regression-integrity meta-audit measured
// the difference: six deliberate contract breaks that the 1,405-test `tests/**`
// gate did not notice at all. Five of them were caught by pins under `audit/`,
// which no CI step ran; one (M2, `SetNftCollection` admin-only, recorded at
// "steal any name" severity) was caught by nothing anywhere in the repository.
//
// So the gate now has an assertion ABOUT ITSELF. This script breaks the contracts
// on purpose, four ways, and requires each break to turn at least one green test
// red. A mutation that stays green is a hole in the gate, and it fails the run.
//
// THE MUTATIONS ARE NOT ARBITRARY — see the two sets below. In short:
//
//   core (default, the four the R21-I report named)
//     M4  wipe-on-transfer               tests/R12ItemRecords           (CI tree)
//     M12 canonical-name floor           tests/R9NamespaceFloor         (CI tree)
//     M13 R17-6 escrow counter           audit/round18/registrar        (audit tree)
//     P4  every Reveal refused           tests/R7Invariants             (CI tree)
//
//   gate (--set gate, the four that prove the R21-I wiring)
//     M2  SetNftCollection admin-only    tests/RedTeam.spec.ts          (CI tree)
//     M5  R17-13 abort-refund assert     audit/round16/fixes            (audit tree)
//     M14 R17-1 AdoptItem first-init     audit/round18/item             (audit tree)
//     M17 TEP-62 addr_none getters       audit/round19/conformance      (audit tree)
//
// It is a SMOKE test, not the campaign: ~25 minutes for four mutations against a
// filtered set of pins, which is a nightly, not a per-push. The full campaign
// (31 mutations) is audit/round21/integrity/batch.sh, driven by hand.
//
// A NON-RUN MUST NOT READ AS A PASS. The report this smoke came from records an
// earlier version of the harness logging "0 newly red" for M17 when the mutant had
// simply failed to COMPILE — a non-run presented as a clean bill of health. Three
// guards here: a mutation whose harness call fails is tabled as MUTATE-FAIL/INVALID
// and fails the run; a vitest invocation that produces no JSON report is "cannot
// attribute", which leaves red=0 and therefore fails; and a pin that IS red but sits
// in audit/quarantine.json is reported separately as measured-but-not-gated and also
// fails. There is no path through this script where nothing ran and the exit is 0.
//
// Everything happens in a MIRROR under the OS temp dir. The repository's own
// contracts/ and build/ are never touched, so a killed run cannot leave a
// deliberately broken contract behind — the failure mode that would make this
// script more dangerous than the hole it closes.
//
//   node scripts/mutation-smoke.mjs              # all four
//   node scripts/mutation-smoke.mjs M2 M17       # a subset, by prefix
import { existsSync, readFileSync, readdirSync, mkdirSync, rmSync, cpSync, symlinkSync } from 'fs';
import { spawnSync } from 'child_process';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { tmpdir } from 'os';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const HARNESS = join(REPO, 'audit/round21/integrity/mutate.mjs');
const WORK = process.env.SMOKE_DIR || join(tmpdir(), 'r21-mutation-smoke');
const MIRROR = join(WORK, 'mirror');
const PRISTINE = join(WORK, 'pristine-contracts');
const OUT = join(WORK, 'out');

// file -> optional `-t` name filter. The filter keeps a 13-minute file down to
// the test that actually pins the property; it is applied to the baseline and the
// mutant identically, so it cannot manufacture a catch.
//
// TWO SETS, AND THEY ANSWER DIFFERENT QUESTIONS.
//
//   `core`  — the four the R21-I report named: M4, M12, M13, P4. These are
//             load-bearing INVARIANTS (wipe-on-transfer, the namespace floor, the
//             R17-6 escrow counter, and the issuance precondition itself), each
//             already caught today. They are the canaries: if one of them stops
//             going red, a property the whole product rests on has quietly lost
//             its pin. P4 is the sharpest of the four — it refuses every Reveal
//             via `refundAndStop` (compute exit 0), so any suite whose
//             registrations become silent no-ops and STILL passes is measuring
//             nothing. It is the mutation that proved tests/R7Invariants.spec.ts
//             was vacuous, and it is now the standing check on that file's
//             reachability guard (R21-I5).
//
//   `gate`  — the four that prove the R21-I WIRING itself: three of them are
//             caught ONLY by a file under `audit/`, so they fail the moment
//             somebody unwires `npm run test:audit` or quarantines the pin, and
//             M2 is the break that was caught by nothing anywhere until R21-I4
//             derived the authority matrix from the contract.
//
// Both run nightly, as two jobs, so one slow set cannot crowd out the other.
const CORE = {
    'M4-wipe-on-transfer': {
        why: 'R12 — selling a name wipes its records in the same transaction '
           + '(a sold name must never resolve to the seller)',
        catch: [['tests/R12ItemRecords.spec.ts', 'SELLING a name wipes the records']],
    },
    'M12-canonical-name': {
        why: 'R9-2 — checkCanonicalName refuses non-emoji codepoints even if the signer lies',
        catch: [['tests/R9NamespaceFloor.spec.ts', 'refuses every writing system']],
    },
    'M13-r17-6-escrow-counter': {
        why: 'R17-6 — escrowedTotal tracks SUM(live high bids) exactly (c4 counter, audit-tree pin)',
        catch: [['audit/round18/registrar/A_escrow_counters.spec.ts',
                 'each of the four writers moves the counters']],
    },
    'P4-reveal-always-refused': {
        why: 'PRECONDITION DISARM — every Reveal refused via refundAndStop (compute exit 0). '
           + 'The probe that proved R7Invariants passed 4x45 fuzz actions against a registry '
           + 'where nothing could be registered.',
        // TWO FILES ON PURPOSE. R7Invariants is the original vacuity finding and its
        // R21-I5 guard is what turns P4 red there. R13FourContractDivergence is the
        // SECOND file with the same shape — four seeded walks whose entire invariant
        // set sits behind `if (!it.deployed) return`, plus a COVER map it built and
        // only console.logged. R21-I5 gave it observed-state reachability floors, and
        // listing it here is what keeps those floors honest: if somebody deletes or
        // slackens them, P4 stops being caught by this file and the nightly says so.
        catch: [['tests/R7Invariants.spec.ts', null],
                ['tests/R13FourContractDivergence.spec.ts', 'tier-2 name, 12 seeds']],
    },
};
const GATE = {
    'M2-authz-setnftcollection': {
        why: 'SetNftCollection admin-only (V7-18, "steal any name") — the one nothing caught',
        catch: [['tests/RedTeam.spec.ts', 'every privileged op']],
    },
    'M5-r17-13-abort-clamp': {
        why: 'R17-13 — SettleAuction cannot abandon a lot without paying the winner (469)',
        catch: [['audit/round16/fixes/R16_1_clamp.spec.ts', 'A1 policy roll']],
    },
    'M14-r17-1-adopt-firstinit': {
        why: 'R17-1 — AdoptItem first-inits a never-minted item (orphan repair)',
        catch: [['audit/round18/item/A_adopt_and_nonce.spec.ts', null]],
    },
    'M17-addr-none': {
        why: 'R17-1/TEP-62 — get_nft_data answers addr_none, not a TVM null',
        catch: [['audit/round19/conformance/T5_null_getters.spec.ts', null]],
    },
};
const SMOKE = { ...CORE, ...GATE };
const SETS = { core: Object.keys(CORE), gate: Object.keys(GATE), all: Object.keys(SMOKE) };

//   node scripts/mutation-smoke.mjs                # the four the report named (core)
//   node scripts/mutation-smoke.mjs --set gate     # the four that prove the wiring
//   node scripts/mutation-smoke.mjs --set all
//   node scripts/mutation-smoke.mjs M2 M17         # a subset, by prefix
const argv = process.argv.slice(2);
const setIx = argv.indexOf('--set');
const setName = setIx >= 0 ? argv[setIx + 1] : null;
if (setName && !SETS[setName]) {
    console.error(`unknown --set ${setName}. Known sets: ${Object.keys(SETS).join(' ')}`);
    process.exit(2);
}
// R21-I10 BUGFIX. This was `argv.filter((a, i) => a !== '--set' && i !== setIx + 1)`.
// With no `--set`, `setIx` is -1, so `setIx + 1` is 0 and the filter DROPPED
// argv[0] — i.e. `node scripts/mutation-smoke.mjs P4`, the exact invocation the
// header documents, silently ran the whole default `core` set instead of P4. A
// harness that quietly runs something other than what you asked it to is the same
// class of defect as the gate that quietly ran 30% of the suite.
const want = argv.filter((a, i) => a !== '--set' && !(setIx >= 0 && i === setIx + 1));
const ids = want.length
    ? Object.keys(SMOKE).filter((k) => want.some((w) => k.startsWith(w)))
    : SETS[setName ?? 'core'];
if (!ids.length) {
    console.error(`no mutation matches ${want.join(' ')}. Known: ${Object.keys(SMOKE).join(' ')}`);
    process.exit(2);
}
console.log(`mutation smoke: ${ids.length} mutation(s) — ${ids.join(', ')}`);

// --------------------------------------------------------------- mirror
// node_modules is SYMLINKED, not copied: it is ~1GB and the mutation only ever
// rewrites contracts/.
//
// R21-I10. THE MIRROR USED TO BE BUILT ONCE AND THEN REUSED FOREVER — the whole
// block below was guarded by `if (!existsSync(join(MIRROR, 'node_modules')))` and
// nothing ever re-copied the tree. On a CI runner that is invisible (fresh temp
// dir per job). In the developer loop, which is the loop this harness exists to
// serve, it is a trap: you write a reachability guard, run the smoke, and it
// reports CAUGHT/NOT-CAUGHT for the version of your test file that was on disk
// the FIRST time you ever ran the script.
//
// It was caught the only way it could be — by making the mistake. A reachability
// guard added to tests/R13FourContractDivergence.spec.ts at 20:17 was measured
// against the 20:12 mirror, which reported the mutation uncaught. The guard was
// fine; the harness was reading yesterday's tests. This is the same shape as
// R17-38(b) (a hash pin loading a stale artifact) and it deserved the same fix.
//
// So: node_modules stays symlinked and cached, and EVERYTHING ELSE is re-synced
// on every run. It costs about a second and it means the answer is about the tree
// you have.
const freshMirror = !existsSync(join(MIRROR, 'node_modules'));
if (freshMirror) {
    console.log(`>>> building the mirror at ${MIRROR} (the repo tree is never mutated)`);
    rmSync(WORK, { recursive: true, force: true });
    mkdirSync(MIRROR, { recursive: true });
    mkdirSync(OUT, { recursive: true });
    cpSync(REPO, MIRROR, {
        recursive: true,
        filter: (src) => !/(^|\/)(node_modules|\.git)$/.test(src),
    });
    rmSync(join(MIRROR, 'node_modules'), { recursive: true, force: true });
    symlinkSync(join(REPO, 'node_modules'), join(MIRROR, 'node_modules'), 'dir');
} else {
    console.log(`>>> re-syncing the mirror at ${MIRROR} from the working tree`);
    // Everything the answer can depend on. contracts/ is last and is also the
    // pristine snapshot, so a mutation always starts from the tree's current
    // source rather than from a snapshot of some earlier session.
    for (const d of ['tests', 'audit', 'wrappers', 'scripts', 'build']) {
        if (!existsSync(join(REPO, d))) continue;
        rmSync(join(MIRROR, d), { recursive: true, force: true });
        cpSync(join(REPO, d), join(MIRROR, d), { recursive: true });
    }
    for (const f of ['package.json', 'vitest.config.ts', 'vitest.audit.config.ts',
                     'tsconfig.json', 'build.mjs', 'conformance-vectors.json']) {
        if (existsSync(join(REPO, f))) cpSync(join(REPO, f), join(MIRROR, f));
    }
    rmSync(join(MIRROR, 'contracts'), { recursive: true, force: true });
    cpSync(join(REPO, 'contracts'), join(MIRROR, 'contracts'), { recursive: true });
}
rmSync(PRISTINE, { recursive: true, force: true });
cpSync(join(REPO, 'contracts'), PRISTINE, { recursive: true });
mkdirSync(OUT, { recursive: true });

// A stale RESULT is as bad as a stale input: `diff` compares baseline.<tag>.json
// against <mutation>.<tag>.json, and a JSON left behind by an earlier invocation
// would be silently reused if a vitest run produced nothing this time.
for (const f of readdirSync(OUT)) if (f.endsWith('.json')) rmSync(join(OUT, f));

const harness = (...args) => spawnSync('node', [HARNESS, ...args], {
    cwd: MIRROR,
    encoding: 'utf8',
    env: { ...process.env, MUT_ROOT: MIRROR, MUT_PRISTINE: PRISTINE },
});

const tag = (f) => f.replace(/^.*\//, '').replace(/\.spec\.ts$/, '');

function runSpec(label, file, filter) {
    const cfg = file.startsWith('audit/') ? 'vitest.audit.config.ts' : 'vitest.config.ts';
    const json = join(OUT, `${label}.${tag(file)}.json`);
    const args = ['vitest', 'run', '--config', cfg, '--reporter=json', `--outputFile=${json}`, file];
    if (filter) args.push('-t', filter);
    const r = spawnSync('npx', args, {
        cwd: MIRROR,
        encoding: 'utf8',
        timeout: 45 * 60 * 1000,
        // AUDIT_NO_EXCLUDE so a pin that is (wrongly) in the quarantine still gets
        // MEASURED here. Whether it is inside the gate is asserted separately
        // below — conflating the two is how a quarantined pin reads as coverage.
        env: { ...process.env, AUDIT_NO_EXCLUDE: '1' },
    });
    if (!existsSync(json)) {
        console.log(`    [${tag(file)}] NO REPORT — vitest did not produce one (rc=${r.status})`);
        return null;
    }
    const j = JSON.parse(readFileSync(json, 'utf8'));
    const m = new Map();
    for (const s of j.testResults ?? [])
        for (const a of s.assertionResults ?? [])
            if (a.status !== 'pending') m.set(a.fullName, a.status);
    console.log(`    [${tag(file)}] ${j.numPassedTests ?? 0}/${j.numTotalTests ?? 0} passed`);
    return m;
}

// --------------------------------------------------------------- baseline
console.log('\n>>> PRISTINE baseline');
const reset = harness('reset');
if (reset.status !== 0) {
    console.error('the pristine build FAILED — the harness is broken, not the gate');
    console.error(reset.stdout, reset.stderr);
    process.exit(2);
}
console.log(`    ${reset.stdout.trim()}`);

const baseline = new Map();
for (const id of ids)
    for (const [file, filter] of SMOKE[id].catch) {
        const key = `${file}::${filter ?? ''}`;
        if (!baseline.has(key)) baseline.set(key, runSpec('baseline', file, filter));
    }

// --------------------------------------------------------------- mutants
const quarantine = JSON.parse(readFileSync(join(REPO, 'audit/quarantine.json'), 'utf8')).files;
const rows = [];
for (const id of ids) {
    console.log(`\n>>> ${id}  —  ${SMOKE[id].why}`);
    const meta = harness(id);
    if (meta.status !== 0 || !meta.stdout.trim().startsWith('{')) {
        // A mutation that did not apply or did not compile writes no metadata.
        // Without this branch it lands in the table as "0 newly red", which is
        // indistinguishable from a gate that failed to catch a real break.
        console.error(`    MUTATE/COMPILE FAILED — this result is INVALID, not a pass`);
        console.error(`    ${(meta.stdout + meta.stderr).trim().split('\n').slice(-3).join('\n    ')}`);
        rows.push([id, '-', '*** MUTATE-FAIL — INVALID ***', '-']);
        continue;
    }

    let red = 0;
    let gateOk = 'IN';
    for (const [file, filter] of SMOKE[id].catch) {
        const base = baseline.get(`${file}::${filter ?? ''}`);
        const mut = runSpec(id, file, filter);
        if (!base || !mut) { console.log(`    [${tag(file)}] cannot attribute`); continue; }
        for (const [name, was] of base)
            if (was === 'passed' && mut.get(name) === 'failed') {
                red++;
                if (red <= 5) console.log(`      RED  ${name}`);
            }
        // A pin only counts as gate coverage if the gate actually runs it.
        if (file.startsWith('audit/') && quarantine[file]) gateOk = `QUARANTINED:${file}`;
    }
    const verdict = red > 0 ? 'CAUGHT' : '*** NOT CAUGHT ***';
    console.log(`    ${red} newly red -> ${verdict}`);
    rows.push([id, String(red), verdict, gateOk]);
}

harness('reset');

// --------------------------------------------------------------- verdict
console.log('\n' + '='.repeat(78));
console.log('mutation'.padEnd(30) + 'newly-red'.padEnd(11) + 'verdict'.padEnd(22) + 'in-gate');
for (const [id, red, verdict, gate] of rows)
    console.log(id.padEnd(30) + red.padEnd(11) + verdict.padEnd(22) + gate);

const bad = rows.filter(([, , v]) => v !== 'CAUGHT');
const outOfGate = rows.filter(([, , , g]) => g !== 'IN' && g !== '-');
if (bad.length || outOfGate.length) {
    console.error('\nMUTATION SMOKE: FAILED');
    for (const [id, , v] of bad) console.error(`  ${id}: ${v} — the gate no longer notices this break`);
    for (const [id, , , g] of outOfGate) console.error(`  ${id}: its only pin is ${g} — measured, but not gated`);
    console.error('\nEither a pin was deleted/weakened, or the suite that holds it left the gate.');
    console.error('audit/round21/integrity/ has the full campaign and the report this smoke came from.');
    process.exit(1);
}
console.log(`\nMUTATION SMOKE: all ${rows.length} mutations were caught by a pin inside the gate.`);
