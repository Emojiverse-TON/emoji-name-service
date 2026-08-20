// R21-I1 — run exactly the audit/ files the CI gate excludes.
//
// The quarantine is not a hiding place. `npm run ci:quarantine` drives every
// excluded file so the size and shape of the hole is measurable at any time, and
// prints the reason recorded for each. It is EXPECTED to be red — that is what
// "these files demonstrate findings that have since been fixed" means — so it
// exits 0 on failures and only exits non-zero if the harness itself breaks.
//
// If a quarantined file goes GREEN, that is worth knowing: it means the file is
// now a valid regression pin and should be promoted back into the gate. The
// summary at the end names any file with zero failures.
import { readFileSync, existsSync } from 'fs';
import { spawnSync } from 'child_process';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const Q = JSON.parse(readFileSync(join(REPO, 'audit/quarantine.json'), 'utf8'));

const files = Object.keys(Q.files);
const missing = files.filter((f) => !existsSync(join(REPO, f)));
if (missing.length) {
    console.error('quarantine.json names files that do not exist:');
    for (const m of missing) console.error(`  ${m}`);
    process.exit(2);
}

console.log(`${files.length} quarantined audit files (see audit/QUARANTINE.md):\n`);
for (const [f, reason] of Object.entries(Q.files)) console.log(`  ${f}\n      ${reason}`);
console.log('\nrunning them...\n');

const out = join('/tmp', `quarantine-${Date.now()}.json`);
const r = spawnSync('npx', ['vitest', 'run', '--config', 'vitest.audit.config.ts',
                            '--reporter=default', '--reporter=json', `--outputFile=${out}`, ...files],
                    { cwd: REPO, stdio: 'inherit', env: { ...process.env, AUDIT_NO_EXCLUDE: '1' } });

if (!existsSync(out)) {
    console.error('\nthe quarantine run produced no report — the harness is broken, not the tests.');
    process.exit(2);
}
const j = JSON.parse(readFileSync(out, 'utf8'));
const green = [];
for (const s of j.testResults ?? []) {
    const rel = s.name.replace(REPO + '/', '');
    const fails = (s.assertionResults ?? []).filter((a) => a.status === 'failed').length;
    if (fails === 0 && (s.assertionResults ?? []).length > 0) green.push(rel);
}
console.log(`\nquarantine: ${j.numFailedTests ?? 0} failed / ${j.numTotalTests ?? 0} tests `
    + `across ${files.length} files (exit code ${r.status})`);
if (green.length) {
    console.log('\nTHESE QUARANTINED FILES ARE NOW FULLY GREEN — promote them back into the gate:');
    for (const g of green) console.log(`  ${g}`);
}
process.exit(0);
