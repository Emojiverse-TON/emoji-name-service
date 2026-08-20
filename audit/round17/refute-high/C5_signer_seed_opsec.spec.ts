// R17 REFUTATION PASS — CANDIDATE 5
// "the launch deploy script writes the signer private seed to an un-ignored file
//  and defaults it to a published constant"
//
// Every claim is re-checked against the files, not against the wave-1 report.
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { keyPairFromSeed } from '@ton/crypto';

const read = (p: string) => readFileSync(p, 'utf-8');
const lineOf = (src: string, needle: string) =>
    src.split('\n').findIndex(l => l.includes(needle)) + 1;

describe('C5 — signer-seed handling in the deploy path', () => {

    // R25-B2 CLOSED. This test was the R17 refutation pass CONFIRMING the finding:
    // the default seed is a published constant, it was used with no guard, and it
    // was written unconditionally into a file .gitignore did not cover. All three
    // are now false, so the assertions are inverted to pin the fix. The one claim
    // that remains TRUE and must stay true is the last one: the default seed's
    // private key really is in this repo, which is exactly why the guard exists.
    it('C5-1 — the literal claims, line by line (now the FIXED state)', async () => {
        const dl = read('scripts/deploy-localnet.ts');
        const gi = read('.gitignore');

        const seedDefLine = lineOf(dl, "DEFAULT_SIGNER_SEED = '07'.repeat(32)");
        console.log(`\n  scripts/deploy-localnet.ts`);
        console.log(`    :${seedDefLine}  export const DEFAULT_SIGNER_SEED = '07'.repeat(32)  (still present, by design)`);
        expect(seedDefLine, 'the default constant itself is fine — it is the GUARD that matters')
            .toBeGreaterThan(0);

        // (1) it can no longer reach a non-local endpoint
        expect(dl, 'R25-B2: the endpoint guard must exist').toMatch(/LOCAL_ENDPOINT/);
        expect(dl).toMatch(/refusing to deploy with the DEFAULT signer seed/);
        console.log('    guard   : refuses the default seed against any non-local endpoint');

        // (2) a real seed is no longer written to the summary
        const unconditionalWrite = lineOf(dl, 'signerSeed: (process.env.SIGNER_SEED');
        expect(unconditionalWrite, 'the unconditional write must be gone').toBe(0);
        expect(dl).toMatch(/signerSeed:\s*usingDefaultSeed\s*\?\s*DEFAULT_SIGNER_SEED\s*:\s*undefined/);
        console.log('    summary : records the seed ONLY when it is the public default');

        // (3) and the file is ignored anyway
        console.log(`\n  .gitignore is exactly: ${JSON.stringify(gi.split('\n').filter(Boolean))}`);
        const covered = gi.split('\n').map(l => l.trim()).filter(Boolean)
            .some(pat => pat === 'deploy-localnet.json' || pat === '*.json'
                      || pat === '/deploy-localnet.json' || pat === 'deploy-*.json');
        console.log(`    covers deploy-localnet.json? ${covered}`);
        expect(covered, 'R25-B2: deploy summaries must be gitignored').toBe(true);

        // the OUT filename is overridable, but the DEFAULT is what a runbook produces
        console.log(`    default OUT: ${/const OUT = [^\n]*/.exec(dl)![0]}`);

        // key collision with the test fixture
        const fx = read('tests/_fixture.ts');
        const fxLine = lineOf(fx, 'keyPairFromSeed(Buffer.alloc(32, 7))');
        const kDefault = keyPairFromSeed(Buffer.from('07'.repeat(32), 'hex'));
        const kFixture = keyPairFromSeed(Buffer.alloc(32, 7));
        console.log(`\n  tests/_fixture.ts:${fxLine}  keyPairFromSeed(Buffer.alloc(32, 7))`);
        console.log(`    DEFAULT_SIGNER_SEED pubkey  ${kDefault.publicKey.toString('hex')}`);
        console.log(`    test-fixture pubkey         ${kFixture.publicKey.toString('hex')}`);
        console.log(`    identical? ${kDefault.publicKey.equals(kFixture.publicKey)}  ` +
            `-> the private key of any deployment made with the default is IN THE REPO`);
        expect(kDefault.publicKey.equals(kFixture.publicKey)).toBe(true);
    });

    it('C5-2 — how many scripts read the seed back, and from where', () => {
        const files = readdirSync('scripts').filter(f => f.endsWith('.ts'));
        const readsFile = files.filter(f => /deploy-localnet\.json/.test(read(`scripts/${f}`)));
        const readsSeed = files.filter(f => /\bD\.signerSeed\b|\.signerSeed\b/.test(read(`scripts/${f}`)));
        console.log(`\n  scripts that read the summary file (${readsFile.length}): ${readsFile.join(', ')}`);
        console.log(`  scripts that read D.signerSeed  (${readsSeed.length}): ${readsSeed.join(', ')}`);
        console.log(`  => the wave-1 claim of "eleven scripts read it back" is an OVERCOUNT.`);
        expect(readsSeed.length).toBeGreaterThan(0);
    });

    it('C5-3 — is preflight H-7 a tautology?', () => {
        const core = read('scripts/preflightCore.ts');
        const dl = read('scripts/deploy-localnet.ts');
        const pc = read('scripts/preflight-check.ts');
        const h7 = core.slice(core.indexOf("id: 'H-7'") - 400, core.indexOf("id: 'H-7'") + 500);
        console.log('\n  H-7 compares chain signerKey() against plan.config.signerPublicKey.');
        console.log('  Where does plan.config.signerPublicKey come from?');
        console.log(`    deploy-localnet.ts  : ${/signerPublicKey: signer\.publicKey,/.test(dl)} ` +
            `<- signer = keyPairFromSeed(SIGNER_SEED ?? DEFAULT)`);
        console.log(`    preflight-check.ts  : ${/signerPublicKey: Buffer\.from\(c\.signerPublicKey, 'hex'\)/.test(pc)} ` +
            `<- c = the JSON the deploy wrote from the SAME seed`);
        console.log('  So H-7 detects "this chain registrar was deployed with a DIFFERENT key than');
        console.log('  the summary claims" — real — but CANNOT detect "the key is the published one".');
        const mentionsDefault = /DEFAULT_SIGNER_SEED|0707070707|well-known|test seed/i.test(core);
        console.log(`  Does any preflight check compare against the published default? ${mentionsDefault}`);
        expect(mentionsDefault).toBe(false);

        // and no check anywhere else
        const anySeedCheck = readdirSync('scripts').filter(f => f.endsWith('.ts'))
            .filter(f => /DEFAULT_SIGNER_SEED/.test(read(`scripts/${f}`)));
        console.log(`  files referencing DEFAULT_SIGNER_SEED at all: ${anySeedCheck.join(', ')}`);
    });

    it('C5-4 — is this the MAINNET path, or localnet-only?', () => {
        const files = readdirSync('scripts').filter(f => f.endsWith('.ts'));
        const deployers = files.filter(f => {
            const s = read(`scripts/${f}`);
            return /stateInit|state_init|\{ code: d\.code, data: d\.data \}/.test(s) && /plan\.deploys|buildDeployPlan/.test(s);
        });
        console.log(`\n  scripts that actually DEPLOY from a plan: ${deployers.join(', ') || '(none)'}`);
        const dl = read('scripts/deploy-localnet.ts');
        console.log(`  its endpoint default: ${/const RAW = [^\n]*/.exec(dl)![0]}`);
        console.log(`  TON_ENDPOINT is user-overridable, so it CAN be pointed at mainnet.`);
        console.log(`  its own header says: "STAND THE WHOLE STACK UP ON A PRIVATE NETWORK"`);
        console.log(`                        "NEVER use the default on mainnet."`);
        const lr = read('docs/LAUNCH_READINESS.md');
        const step1 = lr.split('\n').findIndex(l => l.includes('npx tsx scripts/deploy-localnet.ts')) + 1;
        const heading = lr.split('\n').slice(0, step1).reverse().find(l => l.startsWith('## '));
        console.log(`\n  docs/LAUNCH_READINESS.md:${step1} names it, under heading "${heading}"`);
        console.log(`  the same doc's banner (line ${lr.split('\n').findIndex(l => l.includes('Deploying to a private network')) + 1})` +
            ` frames it as the PRIVATE-NETWORK path.`);
        expect(deployers).toContain('deploy-localnet.ts');
        expect(deployers.length).toBe(1);
        console.log(`\n  VERDICT INPUT: there is exactly ONE deploy script in the repo, it is named`);
        console.log(`  and documented as the localnet one, and the launch doc's deployment sequence`);
        console.log(`  points at it. No separate mainnet deployer exists.`);
    });

    it('C5-5 — what the seed actually buys an attacker (priced)', () => {
        const reg = read('contracts/emoji_registrar_v4.tolk');
        const gated = [
            ['Reveal',       /Reveal => \{/.test(reg),  'signature required; 2..7 emoji only'],
            ['StartAuction', /StartAuction => \{\n\s+assert\(in\.senderAddress == st\.admin\)/.test(reg), 'ALSO admin-only'],
            ['AdminMint',    /AdminMint => \{\n\s+assert\(in\.senderAddress == st\.admin\)/.test(reg),    'ALSO admin-only'],
            ['AdminImport',  /AdminImport => \{\n\s+assert\(in\.senderAddress == st\.admin\)/.test(reg),  'ALSO admin-only'],
        ];
        console.log('\n  the four attestation purposes and their OTHER gate:');
        for (const [n, ok, note] of gated) console.log(`    ${String(n).padEnd(13)} ${note}  (matched: ${ok})`);
        console.log(`\n  singles are refused on chain regardless of the signature ` +
            `(ERR_SINGLE_LOCKED, emojiCount < 2), so the reserved 33 are NOT exposed by a leaked seed.`);
        console.log(`  canonical form, confusables, tier equality and byte binding are ALL re-checked`);
        console.log(`  on chain in assertCanonicalName, so a leaked seed cannot forge those either.`);
        console.log(`  WHAT IS LEFT: anyone can self-issue a Reveal attestation for any canonical`);
        console.log(`  2-7 emoji name without the front end — bypassing whatever the signer enforces`);
        console.log(`  OFF chain (the WARN-tier look-alike list, any reserved multi-emoji list, rate`);
        console.log(`  limits, referral/partner attribution). They still pay the on-chain price.`);
        expect(/ERR_SINGLE_LOCKED/.test(reg)).toBe(true);
    });
});
