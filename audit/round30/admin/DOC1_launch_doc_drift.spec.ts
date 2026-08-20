/**
 * R30/DOC1 — THE LAUNCH DOCUMENTS AGAINST THE CODE.
 *
 * A mismatch between the advertised trust model and the real one is a finding
 * even where the code is safe, because integrators and buyers act on the claim.
 * These assertions are all mechanical, so they cannot rot the way the prose did.
 *
 * `verify-hashes.mjs` already pins README_BACKEND.md's table against a fresh
 * compile. It reads exactly one file. Every other document that publishes a code
 * hash — including the LAUNCH RUNBOOK — is unchecked, which is how the R13
 * correction happened and how the table below went stale again.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { Cell } from '@ton/core';

const log = (s = '') => console.log('  ' + s);
const shortHash = (c: Cell) => c.hash().toString('hex').slice(0, 16).toUpperCase();
const built = (n: string) => shortHash(Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8')));

const CURRENT = {
    emoji_registrar_v4: built('emoji_registrar_v4'),
    emoji_nft_collection: built('emoji_nft_collection'),
    emoji_nft_item: built('emoji_nft_item'),
    emoji_resolver_v2: built('emoji_resolver_v2'),
};

/** Hash tables published as `| \`name.tolk\` | \`HASH\` |` rows. */
function publishedTable(file: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of readFileSync(file, 'utf8').split('\n')) {
        const m = /^\|\s*`?(emoji_[a-z0-9_]+)(?:\.tolk)?`?\s*\|\s*`?([0-9A-F]{16})`?\s*\|/.exec(line.trim());
        if (m && !(m[1] in out)) out[m[1]] = m[2];
    }
    return out;
}

describe('R30/DOC1 — launch-document drift', () => {
    it('DOC1-1 the build is the four hashes the task and README_BACKEND name', () => {
        log(JSON.stringify(CURRENT, null, 2).split('\n').join('\n  '));
        // R31 moved all four again, on top of R26's four. The superseded values
        // are kept here so the drift history is legible from the assertion:
        //   registrar   EB32B1E63089E2BA -> B14FE09011DBA7E4 -> 429B0BC5A0DABB93
        //   collection  83BF3A15E5CC2C9E -> 650EAADF5DFC425A -> 5906AEC77F285718
        //   item        6BDFC95F0726B9FB -> 61C10A364B38EF07 -> AA2B986243C3679A
        //   resolver    7BFE19CF5355A12E -> 5313741FF4CCE412 -> F361D2B140F00C86
        expect(CURRENT.emoji_registrar_v4).toBe('429B0BC5A0DABB93');
        expect(CURRENT.emoji_nft_collection).toBe('5906AEC77F285718');
        expect(CURRENT.emoji_nft_item).toBe('AA2B986243C3679A');
        expect(CURRENT.emoji_resolver_v2).toBe('F361D2B140F00C86');
    });

    it('DOC1-2 every document that publishes a hash table agrees with build/', () => {
        const files = ['README_BACKEND.md', 'docs/LAUNCH_READINESS.md',
                       'INTEGRATION_READINESS.md', 'MANIFEST.md'];
        const bad: string[] = [];
        for (const f of files) {
            const t = publishedTable(f);
            if (!Object.keys(t).length) { log(`${f.padEnd(28)} (no table row matched)`); continue; }
            const rows = Object.entries(t).map(([k, v]) => {
                const ok = (CURRENT as any)[k] === v;
                if (!ok) bad.push(`${f}: ${k} publishes ${v}, build is ${(CURRENT as any)[k]}`);
                return `${ok ? 'ok ' : '!! '}${k.padEnd(22)} ${v}`;
            });
            log(`${f}`);
            for (const r of rows) log(`    ${r}`);
        }
        log('');
        if (bad.length) { log('DRIFT:'); for (const b of bad) log('  ' + b); }
        log('');
        log('verify-hashes.mjs reads ONLY README_BACKEND.md — the runbook an operator');
        log('follows on launch day is not in its scope, and the vanity salt has to be');
        log('mined against the hashes the runbook names.');
        expect(bad).toEqual([]);
    });

    it('DOC1-3 the runbook does not name ops that do not exist', () => {
        const runbook = readFileSync('docs/LAUNCH_READINESS.md', 'utf8');
        const seq = runbook.slice(runbook.indexOf('## Deployment sequence'));
        const reg = readFileSync('contracts/emoji_registrar_v4.tolk', 'utf8');
        const col = readFileSync('contracts/emoji_nft_collection.tolk', 'utf8');
        const src = reg + col;
        // A ghost op is only acceptable in the sequence if the line naming it also
        // says it does not exist — i.e. it is a correction, not an instruction.
        const ghosts: string[] = [];
        for (const op of ['ReserveBatch', 'ReleaseReserved', 'LockMaxEmojiCount']) {
            if (new RegExp(`struct \\([^)]*\\) ${op}\\b`).test(src)) continue;   // it exists
            for (const line of seq.split('\n')) {
                if (line.includes(op) && !/does not exist/.test(line)) ghosts.push(`${op}: ${line.trim()}`);
            }
        }
        log(`ops named as INSTRUCTIONS in the numbered sequence that no contract declares:`);
        log(`  ${ghosts.join('\n  ') || 'none'}`);
        expect(ghosts).toEqual([]);
    });

    it('DOC1-4 the runbook does not tell the operator to act on a contract it also '
     + 'tells them not to deploy', () => {
        const runbook = readFileSync('docs/LAUNCH_READINESS.md', 'utf8');
        const seq = runbook.slice(runbook.indexOf('## Deployment sequence'));
        // Strip blockquote lines: those are commentary (including quotes of the
        // old wording). What is left is the instruction text.
        const instructions = seq.split('\n').filter(l => !/^\s*>/.test(l)).join('\n');
        const saysDoNotDeploy = /Do \*\*not\*\* deploy the\s+\**resolver/.test(instructions);
        const step2 = /^2\.[\s\S]*?(?=^3\.)/m.exec(instructions)?.[0] ?? '';
        const step2ActsOnResolver = /\bresolver\b/i.test(step2);
        log(`step 1 says "do not deploy the resolver" : ${saysDoNotDeploy}`);
        log(`step 2 (instruction text) names the resolver: ${step2ActsOnResolver}`);
        log(`deployPlan.ts default withLegacyResolver : `
          + `${/withLegacyResolver = o\.withLegacyResolver \?\? false/.test(readFileSync('scripts/deployPlan.ts', 'utf8'))
              ? 'false (not deployed)' : '?'}`);
        expect(saysDoNotDeploy).toBe(true);
        expect(step2ActsOnResolver).toBe(false);
    });

    it('DOC1-5 the preflight check count the runbook quotes is the count it produces', () => {
        const runbook = readFileSync('docs/LAUNCH_READINESS.md', 'utf8');
        const stale = [...runbook.matchAll(/\b(\d\d)-check preflight|Two of the (\d\d)\b/g)]
            .map(m => m[1] ?? m[2]);
        log(`counts the runbook attaches to the preflight: ${[...new Set(stale)].join(', ')}`);
        log('the preflight produces 42 (measured in R30/P1-0)');
        expect([...new Set(stale)]).toEqual(['42']);
    });

    /**
     * R30-D9. THREE `docs/…` PATHS ARE CITED FROM IMMUTABLE BYTECODE AND DO NOT
     * EXIST. A comment in a contract that cannot be recompiled is a permanent
     * pointer; the only way to make it true is to put a file there.
     *
     * The allowlist below is the KNOWN-OPEN set. It must shrink, never grow: a new
     * dangling citation fails this test.
     */
    const KNOWN_DANGLING = [
        // cited twice from emoji_registrar_v4.tolk (4647, 4849) and once from
        // docs/PRIVATE_NETWORK_TESTING.md:323. The content exists only as a
        // Claude-project note (claude/v7-incident-runbook-and-monitoring.md) and
        // that note is itself stale — it lists syncNonceOf / pendingSigner /
        // pendingTimelock as ABSENT, and V7-33 added all three.
        'docs/V7_INCIDENT_RUNBOOK',
        // moved to docs/history/LAUNCH_PRICING.md
        'docs/LAUNCH_PRICING',
        // moved to integration/tonapi/TONAPI_INTEGRATION.md
        'docs/TONAPI_INTEGRATION',
    ];

    it('DOC1-6 no NEW dangling docs/ citation has appeared in the contract source', () => {
        const src = ['emoji_registrar_v4', 'emoji_nft_collection', 'emoji_nft_item', 'emoji_resolver_v2']
            .map(n => readFileSync(`contracts/${n}.tolk`, 'utf8')).join('\n');
        const refs = [...new Set([...src.matchAll(/\b(docs\/[A-Za-z0-9_./-]+?)(?=[\s.,)]|\.md\b)/g)]
            .map(m => m[1].replace(/\.$/, '')))];
        const missing = refs.filter(f => !existsSync(f) && !existsSync(f + '.md'));
        for (const f of refs) log(`${(existsSync(f) || existsSync(f + '.md')) ? 'ok ' : '!! '}${f}`);
        log('');
        log(`dangling: ${missing.join(', ') || 'none'}`);
        log(`known-open (R30-D9): ${KNOWN_DANGLING.join(', ')}`);
        const unexpected = missing.filter(f => !KNOWN_DANGLING.includes(f));
        expect(unexpected).toEqual([]);
        expect(missing.length).toBeLessThanOrEqual(KNOWN_DANGLING.length);
    });

    it('DOC1-7 the vendored-sync guard covers every file duplicated between the two trees', () => {
        const guard = readFileSync('../emojiverse-signer/tools/check-vendored.mjs', 'utf8');
        // R30-C1: the pattern used to require `src/` or `tools/`, so the day
        // `docs-config-baseline.txt` was added to VENDORED this test read the guard
        // as NOT covering it and went red on a pair that had just been fixed. Match
        // any two-string tuple in the list instead of guessing its prefixes.
        const listed = [...guard.matchAll(/\['([^']+)',\s*'([^']+)'\]/g)].map(m => [m[1], m[2]]);
        log(`guard covers ${listed.length} pairs:`);
        for (const [a, b] of listed) log(`    ${a.padEnd(26)} <- ${b}`);

        // Find every EXACT duplicate between the two trees, ourselves.
        const { execSync } = require('child_process');
        const dupes = execSync(
            `cd /root/emj && python3 -c "
import os,hashlib
def files(root):
    out=[]
    for dp,dn,fn in os.walk(root):
        dn[:]=[d for d in dn if d not in ('node_modules','.git')]
        for f in fn:
            p=os.path.join(dp,f)
            try: out.append((p,hashlib.sha256(open(p,'rb').read()).hexdigest()))
            except: pass
    return out
B={h:p for p,h in files('emoji-ns-backend')}
for p,h in files('emojiverse-signer'):
    if h in B: print(p+' :: '+B[h])
"`, { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
        log('');
        log(`exact duplicates measured by diffing the two trees: ${dupes.length}`);
        const uncovered: string[] = [];
        for (const d of dupes) {
            const mine = d.split(' :: ')[0].replace('emojiverse-signer/', '');
            const covered = listed.some(([a]) => a === mine);
            log(`    ${covered ? 'ok ' : '!! '}${d}`);
            if (!covered) uncovered.push(d);
        }
        log('');
        log('R30-C1: the near-duplicate this block used to name is GONE. The signer');
        log('copy of docs/config-baseline.txt was the pre-R26 capture (51 vs 112 lines)');
        log('and, worse, carried the R25 rent figures — 25/72 cells and 102.6 years,');
        log('re-measured as 49/98 cells and 75.40. It is now a verbatim copy and is in');
        log('the VENDORED list above, so byte-equality enforces it like the code pairs.');
        expect(uncovered).toEqual([]);
    });
});
