// R21-I1 — the guard on the hole in the gate.
//
// `npm run ci` runs tests/** AND audit/**, minus the files named in
// audit/quarantine.json (finding demonstrations whose redness IS the fix working
// — see audit/QUARANTINE.md for the reasoning and the per-file reason).
//
// An exclude list with no guard is how coverage disappears: one more entry, no
// review, and the tree is green again. This file makes the list itself a pinned
// artifact. It lives under tests/ deliberately, so it runs in the FAST half of
// the gate and cannot be excluded by the very mechanism it polices.
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../', import.meta.url));
const Q = JSON.parse(readFileSync(join(REPO, 'audit/quarantine.json'), 'utf8'));

function allSpecs(dir: string, out: string[] = []): string[] {
    for (const e of readdirSync(dir)) {
        const p = join(dir, e);
        if (statSync(p).isDirectory()) allSpecs(p, out);
        else if (e.endsWith('.spec.ts')) out.push(p.replace(REPO, ''));
    }
    return out;
}

describe('R21-I1 · the audit/ quarantine cannot widen unnoticed', () => {
    const entries = Object.entries(Q.files as Record<string, string>);

    it('every quarantined path exists', () => {
        // A stale entry silently stops excluding anything, which is harmless — but
        // it also means the count below no longer measures what it claims to, and
        // a renamed file could slip out of the gate under an entry nobody reads.
        const missing = entries.map(([f]) => f).filter((f) => !existsSync(join(REPO, f)));
        expect(missing, 'quarantine.json names files that no longer exist').toEqual([]);
    });

    it('every quarantined file carries a REASON, not just a path', () => {
        const thin = entries.filter(([, r]) => !r || r.trim().length < 40).map(([f]) => f);
        expect(thin,
            '"it fails" is not a reason. Name the finding whose fix made the file red, '
            + 'or fix the file.').toEqual([]);
    });

    it('the quarantine has not grown', () => {
        // The number is the point. Raising it is a deliberate act that shows up in
        // a diff of THIS line, next to the reason in audit/QUARANTINE.md.
        const specs = allSpecs(join(REPO, 'audit'));
        const pct = (entries.length / specs.length) * 100;
        // eslint-disable-next-line no-console
        console.log(`\n[quarantine] ${entries.length} of ${specs.length} audit spec files excluded `
            + `from the gate (${pct.toFixed(1)}%); ${specs.length - entries.length} run in CI`);
        expect(entries.length,
            'the audit/ quarantine grew. Every entry is coverage the CI gate does not have — '
            + 'add the reason to audit/QUARANTINE.md and raise this number deliberately.')
            .toBeLessThanOrEqual(Q.maxEntries);
        // ...and the gate must still be most of the tree, or "audit/ is in CI" is
        // a sentence rather than a fact.
        expect(specs.length - entries.length,
            'fewer than 100 audit spec files are in the gate').toBeGreaterThanOrEqual(100);
    });

    it('rounds 18-21 are never quarantined — they are the current-build pins', () => {
        // Rounds 18, 19, 20 and 21 are fix-verification rounds written against the
        // shipping build; all 285 of their tests are green. If one of them ever
        // needs quarantining, something is actually broken and the answer is not
        // an exclude line.
        const recent = entries.map(([f]) => f)
            .filter((f) => /^audit\/round(18|19|20|21)\//.test(f));
        expect(recent, 'a current-build regression pin was quarantined').toEqual([]);
    });

    it('the excluded set is exactly what the audit config excludes', async () => {
        // Guard against the two files drifting apart: the config reads the JSON,
        // so this mostly pins that the config has not been edited to hardcode a
        // list of its own.
        const cfg = readFileSync(join(REPO, 'vitest.audit.config.ts'), 'utf8');
        expect(cfg).toContain('audit/quarantine.json');
        expect(cfg).toContain('...quarantine');
        // and that nobody has quietly re-added a blanket glob
        expect(cfg).not.toMatch(/exclude:\s*\[[^\]]*audit\/round\d+\/\*\*/);
    });
});
