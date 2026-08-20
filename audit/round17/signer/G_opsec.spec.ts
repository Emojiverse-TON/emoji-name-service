// R17-SIGNER G. OPERATIONAL EXPOSURE.
//
// R14-1's exploit needed only to SEE one attestation. The purpose byte closed
// the cross-door half of that. What remains is: (a) where the SEED itself is
// written, (b) what an observer still gains from seeing an attestation, and
// (c) whether anything in the launch procedure notices a well-known key.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'fs';
import { Address } from '@ton/core';
import {
    deployStack, GRAM, legacyFees, srcSign, SRC, regNameHash, uriSuffixCell,
    commit, reveal, num, exitOrRefusal, isAvailable, regOwner, NAMES,
    keyPairFromSeed, adminMintBody, adminImportBody, startAuctionBody, wire,
} from './_sg';

const read = (p: string) => { try { return readFileSync(p, 'utf-8'); } catch { return ''; } };

describe('R17-SIGNER G — operational exposure', () => {
    it('G1 — the shipped deploy script writes the signer PRIVATE SEED to an un-ignored file', () => {
        const src = read('scripts/deploy-localnet.ts');
        const gi = read('.gitignore');
        const outLine = src.split('\n').find(l => l.includes('signerSeed:'))?.trim();
        const outVar = src.split('\n').find(l => l.includes("const OUT ="))?.trim();
        const defLine = src.split('\n').find(l => l.includes('DEFAULT_SIGNER_SEED ='))?.trim();
        console.log('\n  scripts/deploy-localnet.ts');
        console.log(`    ${outVar}`);
        console.log(`    ${defLine}`);
        console.log(`    ${outLine}          <-- the PRIVATE seed, cleartext, in the summary JSON`);
        console.log(`    also writes: signerPublicKey (fine)`);
        console.log(`\n  .gitignore:\n${gi.split('\n').filter(Boolean).map(l => '    ' + l).join('\n')}`);
        const ignored = gi.split('\n').some(l => l.trim() && 'deploy-localnet.json'.includes(l.trim().replace(/\/$/, '')));
        console.log(`  deploy-localnet.json ignored by git? ${ignored}`);
        expect(src).toContain('signerSeed:');
        expect(ignored).toBe(false);

        // who reads it back
        const readers = readdirSync('scripts').filter(f => f.endsWith('.ts'))
            .filter(f => /deploy-localnet\.json|D\.signerSeed|\.signerSeed/.test(read(`scripts/${f}`)));
        console.log(`  scripts that read the summary back for the seed: ${readers.join(', ')}`);
        for (const f of readers) {
            const l = read(`scripts/${f}`).split('\n').find(x => x.includes('signerSeed'));
            if (l) console.log(`    ${f}: ${l.trim()}`);
        }
        console.log('\n  The header says "NEVER use the default on mainnet" — a comment, not a guard.');
        console.log('  There is no separate mainnet deploy script in scripts/: this file, with a');
        console.log('  different TON_ENDPOINT, IS the deploy path.');
        const others = readdirSync('scripts').filter(f => /deploy/i.test(f));
        console.log(`  files matching /deploy/i: ${others.join(', ')}`);
    });

    it('G2 — the default seed is a published constant, and nothing in preflight notices', async () => {
        const kp = keyPairFromSeed(Buffer.from('07'.repeat(32), 'hex'));
        console.log(`\n  DEFAULT_SIGNER_SEED  = ${'07'.repeat(32)}`);
        console.log(`  -> public key        = ${kp.publicKey.toString('hex')}`);
        // the test fixture uses the same seed
        const fix = keyPairFromSeed(Buffer.alloc(32, 7));
        console.log(`  tests/_fixture.ts keyPairFromSeed(Buffer.alloc(32, 7)) -> ${fix.publicKey.toString('hex')}`);
        console.log(`  identical: ${kp.publicKey.equals(fix.publicKey)}`);
        expect(kp.publicKey.equals(fix.publicKey)).toBe(true);

        // does preflight have any "this is not a known-test key" check?
        const pf = read('scripts/preflightCore.ts');
        const ids = [...pf.matchAll(/id: '([A-Z]-\d+)'[\s\S]{0,80}?label: (.+)/g)].map(m => `${m[1]} ${m[2]}`);
        const h7 = ids.find(i => i.startsWith('H-7'));
        console.log(`\n  preflight check H-7: ${h7?.slice(0, 110)}`);
        console.log('  ...which compares the CHAIN key to the PLAN key. Both come from the same');
        console.log('  SIGNER_SEED env var, so the default passes H-7 with 31/31 green.');
        expect(pf.includes('0707') || /repeat\(32\)/.test(pf)).toBe(false);
        const lr = read('docs/LAUNCH_READINESS.md');
        const mentions = lr.split('\n').filter(l => /signer/i.test(l)).length;
        console.log(`  docs/LAUNCH_READINESS.md lines mentioning "signer": ${mentions}`);
        console.log(`  ...none of which is "prove SIGNER_SEED was set and is not the default".`);

        // and what it costs: this whole audit signs with exactly that key
        const s = await deployStack();
        legacyFees(s.bc);
        console.log(`  deployStack()'s registrar trusts ${s.signer.publicKey.toString('hex').slice(0, 24)}…`);
        console.log(`  = the default seed's key: ${s.signer.publicKey.equals(kp.publicKey)}`);
        expect(s.signer.publicKey.equals(kp.publicKey)).toBe(true);
        console.log('  => a deployment that forgets SIGNER_SEED hands the attestation key to every');
        console.log('     reader of this repository. Reveal is permissionless, so the whole');
        console.log('     namespace is registrable at list price by anyone, from block one.');
    });

    it('G3 — leak census: where an attestation or a secret can be written down', () => {
        const roots = ['scripts', 'wrappers', 'integration', 'tools', 'docs', '.github'];
        const pats: [string, RegExp][] = [
            ['prints a signature', /console\.log\([^)]*sig(nature)?\b/i],
            ['prints a secretKey', /console\.log\([^)]*secretKey/i],
            ['prints a seed', /console\.log\([^)]*[Ss]eed/],
            ['writes a file', /writeFileSync|appendFileSync|createWriteStream/],
            ['reads SIGNER_SEED from env', /process\.env\.SIGNER_SEED/],
            ['hardcodes a mnemonic', /mnemonic:\s*'/],
        ];
        console.log('\n  file                              ' + pats.map(p => p[0].slice(0, 14).padEnd(15)).join(''));
        for (const root of roots) {
            let fs: string[] = [];
            try { fs = readdirSync(root); } catch { continue; }
            for (const f of fs) {
                const p = `${root}/${f}`;
                if (!/\.(ts|mjs|js|yml|yaml)$/.test(f)) continue;
                const t = read(p);
                const hits = pats.map(([, re]) => re.test(t));
                if (!hits.some(Boolean)) continue;
                console.log(`  ${p.padEnd(34)}` + hits.map(h => (h ? 'YES' : '-').padEnd(15)).join(''));
            }
        }
        // the specific one that matters
        const dl = read('scripts/deploy-localnet.ts');
        expect(/writeFileSync/.test(dl) && /signerSeed:/.test(dl)).toBe(true);
        console.log('\n  MIGRATION_RUNBOOK phase C — the bulk-signing step, verbatim:');
        const mr = read('docs/MIGRATION_RUNBOOK.md');
        const i = mr.indexOf('### Phase C —');
        console.log(mr.slice(i, mr.indexOf('10. **Reconcile', i)).split('\n').map(l => '  | ' + l).join('\n'));
        console.log('  It says WHEN to sign. It does not say where the key lives, that the batch');
        console.log('  must not be persisted, or which ATT_PURPOSE to use.');
        expect(mr.includes('ATT_PURPOSE')).toBe(false);
    });

    it('G4 — what an observer gains from SEEING one attestation, per door (post purpose byte)', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        await wire(s);
        const obs = await s.bc.treasury('observer');
        const h = regNameHash(NAMES.a), c = uriSuffixCell(NAMES.a);
        const u = s.bc.now! + 1800;

        console.log('\n  harvested from      spendable at Reveal by a stranger?   value to the observer');
        const cases: [string, number][] = [
            ['a Reveal', SRC.PURPOSE.reveal],
            ['a StartAuction', SRC.PURPOSE.startAuction],
            ['an AdminMint', SRC.PURPOSE.adminMint],
            ['an AdminImport', SRC.PURPOSE.adminImport],
        ];
        for (const [label, purpose] of cases) {
            const st = await deployStack();
            legacyFees(st.bc);
            const who = await st.bc.treasury('who');
            await commit(st, h, who, 4n);
            st.bc.now! += 120;
            const uu = st.bc.now! + 1800;
            const sig = srcSign(st.signer.secretKey, h, 2, c, uu, st.registrar, 0n, purpose, who.address);
            const r = await reveal(st, { who, name: NAMES.a, nameHash: h, salt: 4n, emojiCount: 2,
                                         sigValidUntil: uu, content: c, signature: sig });
            const code = exitOrRefusal(r, st.registrar);
            const val = code === 0
                ? 'THE NAME, for list price, within 3600s of signing'
                : 'nothing (402) — R14-1 closed';
            console.log(`  ${label.padEnd(19)} ${(code === 0 ? 'YES' : 'no ').padEnd(37)} ${val}`);
            expect(code).toBe(purpose === SRC.PURPOSE.reveal ? 0 : 402);
        }
        console.log('\n  Residual after R14-1: a REVEAL attestation is still a bearer credential for');
        console.log('  its own name, and it is PUBLISHED BY CONSTRUCTION — it rides in the reveal');
        console.log('  message body, visible in the mempool before the transaction lands and in the');
        console.log('  block afterwards. Its only bound is the 3600 s ceiling (see C4).');
        console.log('  Admin-door attestations are no longer worth harvesting for a public Reveal;');
        console.log('  they are still worth harvesting for the SAME door if the admin key is also');
        console.log('  compromised (see B3/B4 — term, permanence, owner are unbound there).');
    });
});
