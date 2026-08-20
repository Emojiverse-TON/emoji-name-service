/**
 * preflight-check.ts — IS THE DEPLOYMENT I AM ABOUT TO USE COHERENT?
 *
 *   npx tsx scripts/preflight-check.ts
 *   OUT=deploy-localnet.json npx tsx scripts/preflight-check.ts
 *   TON_ENDPOINT=http://127.0.0.1:8123/api/v2 npx tsx scripts/preflight-check.ts
 *
 * Reads the summary `scripts/deploy-localnet.ts` wrote, REBUILDS the deploy plan
 * from the config recorded in it against the CURRENT `build/` artifacts, and then
 * checks the live chain against that plan. Exits non-zero with a specific remedy
 * on any FAIL.
 *
 * WHY IT REBUILDS THE PLAN INSTEAD OF JUST READING THE ADDRESSES
 * -------------------------------------------------------------
 * A TON address is the hash of (code, initial data). Rebuilding the plan from the
 * recorded config and comparing the derived addresses to the recorded ones is a
 * free, offline proof that `build/` still contains the bytecode this deployment
 * was made from. That single comparison catches the failure that wastes the most
 * time on a rehearsal: you edit a contract, rebuild, and then spend an hour
 * debugging a chain that is running the previous build.
 *
 * It needs NO mnemonic and sends NO transactions. Safe to run against anything,
 * including mainnet, at any time.
 *
 * ENV
 *   OUT           deploy summary to read. Default deploy-localnet.json
 *   TON_ENDPOINT  overrides the endpoint recorded in the summary
 *   TON_API_KEY   optional
 *   NAME          also run a live end-to-end resolution check on this registered
 *                 name (e.g. NAME=🚀🌙). Optional.
 *
 *   -- R26-1: WHICH SEVERITY TABLE RUNS --------------------------------------
 *   MAINNET=1     THE LAUNCH GATE. Six money/security comparisons (H-2, H-5,
 *                 H-6, H-8, I-1, D-2) and an unpublished ruleset (H-9 at the 0
 *                 sentinel) become FAIL instead of WARN, so this command exits
 *                 NON-ZERO on them. Inferred automatically from a recognised
 *                 mainnet endpoint host; MAINNET=0 disarms it explicitly. The
 *                 mode and the reason for it are printed in the header of every
 *                 run — there is no way to be unsure which table you got.
 *   PARENT_DOMAIN_ITEM=EQ...
 *                 the `emojiverse.ton` NFT ITEM that delegates the zone to the
 *                 collection (J-1). Not derivable from the summary — it is an
 *                 NFT in the .ton collection. Unset => J-1 is SKIPPED, and a
 *                 skipped check is not a passing one.
 *   LAUNCH_LOCKED=1
 *                 arms L-1/L-2 (ruleset published+locked, collection handover
 *                 locked). Only with MAINNET=1, because locking is one-way and a
 *                 deliberate LAST step.
 *   ALLOW_SKIPPED=1
 *                 in the launch gate, permit a SKIPPED check to still exit 0.
 *                 Two checks can skip: J-1 (no PARENT_DOMAIN_ITEM) and M-1 (the
 *                 endpoint would not serve config param 44). The one legitimate
 *                 use is the run immediately after deploy, before the parent
 *                 domain has been pointed at the collection — M-1's skip is NOT
 *                 in that category, because M-1 is the check you want BEFORE the
 *                 deploy, not after it.
 *
 *   -- R26-2: THE PRE-DEPLOY CHECK ------------------------------------------
 *   No env var. M-1 fetches config param 44 (the suspended-address list) from
 *   the same endpoint and compares it against the registrar, the collection and
 *   the probe item address — all three of which are known before anything is
 *   sent. A collision means the deploy succeeds at the wallet and the account
 *   never initializes. Run this BEFORE the deploy transaction; every other check
 *   in this file can only be run after.
 */
import { readFileSync, existsSync } from 'node:fs';
import { Address, Cell } from '@ton/core';
import { TonClient } from '@ton/ton';
import { buildDeployPlan, Artifact, ARTIFACTS, QueryShape, expectedRouterBits,
         CATEGORY_WALLET, DNS_SMC_ADDRESS_TAG, DNS_NEXT_RESOLVER_TAG, nameHashOf } from './deployPlan';
import { planOptionsFromConfig } from './deployConfig';
import { preflight, formatPreflight, askDns, Check, decideStrictMode,
         fetchSuspendedList, SUSPENDED_PARAM_ID } from './preflightCore';

const OUT = process.env.OUT ?? 'deploy-localnet.json';
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });
function die(msg: string): never { console.error('\n  x ' + msg + '\n'); process.exit(1); }

if (!existsSync(OUT)) {
    die(`${OUT} not found.\n`
      + '    Run scripts/deploy-localnet.ts first, or point OUT= at the summary file\n'
      + '    of the deployment you want to check.');
}
const D = JSON.parse(readFileSync(OUT, 'utf8'));
if (!D.config) {
    die(`${OUT} has no "config" block — it was written by a pre-R13 deploy script.\n`
      + '    Re-run scripts/deploy-localnet.ts against the same network; it is safe to\n'
      + '    re-run and will rewrite the summary without redeploying anything.');
}

for (const f of ARTIFACTS)
    if (!existsSync(`build/${f}.boc.b64`)) die(`build/${f}.boc.b64 missing — run: npm run build`);
const code = (n: Artifact | string) => Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));

const RAW = process.env.TON_ENDPOINT ?? D.endpoint ?? 'http://localhost:8123/api/v2';
const BASE = RAW.replace(/\/(jsonRPC|jsonrpc)\/?$/, '').replace(/\/$/, '');

// R31-F8. THE THIRD HAND-WRITTEN COPY OF "DeployedConfig -> DeployPlanOptions",
// DELETED.
//
// This block used to spell out all twenty fields inline. So did the miner, and
// so did the deploy script — three transcriptions of the same mapping, and the
// F-8 finding is precisely what happens when two of them disagree (the deployer
// omitted `royaltyDestination`, so it fell back to `admin`, so the mined
// collection address was never the deployed one). `planOptionsFromConfig` is now
// the only place the mapping exists; adding a field to `DeployedConfig` without
// carrying it here is a type error rather than a silent address change.
const c = D.config;
// `vanitySalt` is the one field tolerated as absent, because a pre-R13 summary
// predates it and this script must still be able to check such a deployment.
// Everything else has been in `DeployedConfig` since R13 and a missing one is a
// broken summary, not an old one.
const plan = buildDeployPlan(planOptionsFromConfig({ ...c, vanitySalt: c.vanitySalt ?? '0' }, code));

// ------------------------------------------------------- which table are we running
//
// R26-1. THE MODE IS DECIDED ONCE, FROM THE ENVIRONMENT PLUS THE ENDPOINT, AND
// PRINTED BEFORE ANY CHECK RUNS.
//
// The defect this replaces: preflight had ONE severity table, tuned so a MyLocalTon
// rehearsal could finish, and the CLI exits non-zero only on FAIL. A mainnet deploy
// sitting at the normalization-policy sentinel therefore printed "deployment is
// coherent (1 warning)" and exited 0 — on a registrar that can never publish a
// ruleset (466) and so can never revoke an attestation. Six more comparisons — the
// fee destination, the royalty destination, the admin timelock, the permanent price,
// the referral share, the published resolver — had the same shape.
//
// `decideStrictMode` prefers the explicit MAINNET flag and otherwise judges the
// endpoint host, and it NEVER guesses "this is mainnet" from a host it does not
// recognise: it prints that it could not tell. So the two lines below are the whole
// answer to "which gate did I just pass", and they are unconditional.
const MODE = decideStrictMode(process.env, BASE);
const PARENT = process.env.PARENT_DOMAIN_ITEM?.trim();
let parentDomainItem: Address | null = null;
if (PARENT) {
    try { parentDomainItem = Address.parse(PARENT); }
    catch (e: any) {
        die(`PARENT_DOMAIN_ITEM=${PARENT} is not an address — ${e?.message ?? e}\n`
          + '    It must be the emojiverse.ton NFT ITEM (the domain itself), not the wallet\n'
          + '    that owns it and not the .ton collection.');
    }
}
const expectLockdown = ['1', 'true', 'yes', 'on'].includes(
    (process.env.LAUNCH_LOCKED ?? '').trim().toLowerCase());

console.log('\n  endpoint  ', BASE);
console.log('  summary   ', OUT, `(deployed ${D.deployedAt ?? '?'})`);
console.log('  registrar ', eq(plan.registrar));
console.log('  collection', eq(plan.collection));
console.log('  MODE      ', MODE.strict
    ? 'STRICT / MAINNET LAUNCH GATE — money+security mismatches are FAIL'
    : 'permissive / rehearsal — money+security mismatches are warnings only');
console.log('             ', `${MODE.reason}   [${MODE.source}]`);
if (!MODE.strict) {
    console.log('              a FAIL-free run in this mode is NOT a launch approval; re-run with MAINNET=1');
}
console.log('  parent    ', parentDomainItem
    ? `${eq(parentDomainItem)}  (J-1 will check the zone delegation)`
    : 'PARENT_DOMAIN_ITEM unset — J-1 SKIPPED, zone reachability NOT verified');
if (MODE.strict) {
    console.log('  lockdown  ', expectLockdown
        ? 'LAUNCH_LOCKED=1 — L-1/L-2 armed: the ruleset and the handover must be locked'
        : 'LAUNCH_LOCKED unset — L-1/L-2 report only (locking is the last, one-way step)');
}
console.log('');

// ------------------------------------------------- offline: build == deployment
const offline: Check[] = [];
for (const [id, label, derived, recorded] of [
    ['O-1', 'registrar address derives from the CURRENT build', eq(plan.registrar), D.registrar],
    ['O-2', 'collection address derives from the CURRENT build', eq(plan.collection), D.collection],
] as [string, string, string, string][]) {
    offline.push({
        id, label, ok: derived === recorded, severity: 'FAIL',
        detail: `derived  ${derived}\n      recorded ${recorded}`,
        remedy: 'build/ no longer contains the bytecode this deployment was made from — a '
              + 'contract or a wrapper changed after the deploy. Every behaviour you observe '
              + 'from here is a comparison between two different systems. Either `git stash` '
              + 'back to the deployed revision and rebuild, or redeploy.',
    });
}
for (const [id, artifact] of [['O-3', 'emoji_nft_item'], ['O-4', 'emoji_registrar_v4'],
                              ['O-5', 'emoji_nft_collection']] as [string, string][]) {
    const derived = plan.codeHashes[artifact];
    const recorded = D.codeHashes?.[artifact];
    offline.push({
        id, label: `${artifact} code hash matches the summary`,
        ok: recorded === undefined || derived === recorded, severity: 'FAIL',
        detail: `build ${derived}   summary ${recorded ?? '(absent)'}`,
        remedy: 'rebuild, or check out the revision that was deployed.',
    });
}

// Print the offline verdict FIRST and unconditionally. It answers "am I even
// looking at the right build" with no node, which is the question you most want
// answered when the node is the thing that is not responding.
console.log(formatPreflight({
    checks: offline, failed: offline.filter(c => !c.ok), warned: [], skipped: [], strict: MODE.strict,
}));
if (offline.some(c => !c.ok)) {
    console.log('\n  (the chain checks below are still run, but a build mismatch makes them'
              + '\n   comparisons between two different systems — fix the above first)\n');
}

const client = new TonClient({ endpoint: `${BASE}/jsonRPC`, apiKey: process.env.TON_API_KEY });

// One reachability probe first. Without it an unreachable node produces 26
// individually-failing checks whose remedies all describe contract problems that
// do not exist, which is a worse answer than "the node is down".
try {
    await client.getBalance(Address.parse(D.admin));
} catch (e: any) {
    die(`cannot reach ${BASE} — ${e?.message ?? e}\n`
      + `    Is the node up? Try: curl ${BASE}/getMasterchainInfo\n`
      + `    (MyLocalTon: port 8123 is ton-http-api-v2, the JSON-RPC service. Port 8081 is\n`
      + `     ton-indexer-api and will not answer this. And 'docker ps' lists stopped\n`
      + `     containers as running in Docker Desktop — check the container logs.)`);
}

// ------------------------------------------- M-1's input: config param 44
//
// R26-2. THE ONE CHECK WHOSE INPUT IS NOT A GET-METHOD.
//
// The suspended-address list is masterchain CONFIG, so it does not arrive
// through `ContractProvider` the way every other reading in preflightCore does —
// it has to be fetched separately and handed in. `fetchSuspendedList` reads it
// from the same v2 REST surface `scripts/config-snapshot.mjs` uses, on the host
// TonClient is already talking to, and classifies the answer into read / absent
// / unavailable. That classification is the safety property (a failed lookup
// must never become "nothing is suspended"), so it lives in preflightCore where
// audit/round16/offchain/deployTrust.spec.ts can drive it against a real HTTP
// server rather than inside this CLI where nothing could.
const suspended = await fetchSuspendedList(BASE, process.env.TON_API_KEY);
console.log(`  param ${SUSPENDED_PARAM_ID}   `, suspended.state === 'read'
    ? `read from the chain — M-1 will compare ${eq(plan.registrar).slice(0, 8)}…, the collection and the probe item against it`
    : suspended.state === 'absent'
    ? 'this chain has no suspended-address list'
    : `NOT READ — M-1 will be SKIPPED (${suspended.source})`);
console.log('');

let result;
try {
    result = await preflight(a => client.provider(a), plan, {
        strict: MODE.strict, parentDomainItem, expectLockdown, suspended,
    });
} catch (e: any) {
    die(`cannot reach ${BASE} — ${e?.message ?? e}\n`
      + `    Is the node up? Try: curl ${BASE}/getMasterchainInfo\n`
      + `    (MyLocalTon: port 8123 is ton-http-api-v2, the JSON-RPC service. Port 8081 is\n`
      + `     ton-indexer-api and will not answer this.)`);
}
console.log(formatPreflight(result));
// combine for the exit code, but do not re-print the offline block
result.checks = [...offline, ...result.checks];
result.failed = result.checks.filter(x => !x.ok && x.severity === 'FAIL');
result.warned = result.checks.filter(x => !x.ok && x.severity === 'WARN');
result.skipped = result.checks.filter(x => x.severity === 'SKIP');

// --------------------------------------- optional: a live name resolves end to end
const NAME = process.env.NAME;
if (NAME) {
    console.log(`\n  -- live resolution of ${NAME} --`);
    const h = nameHashOf(NAME);
    const item = plan.itemFor(h);
    console.log(`     nameHash 0x${h.toString(16).padStart(64, '0')}`);
    console.log(`     item     ${eq(item)}`);
    let owner = 'unregistered';
    try { owner = eq((await client.provider(plan.registrar)
        .get('ownerOf', [{ type: 'int', value: h }])).stack.readAddress()); } catch { /**/ }
    console.log(`     owner    ${owner}`);

    for (const shape of ['zoneTable', 'rootWalk', 'tonParent'] as const) {
        const q = QueryShape[shape](NAME);
        const hop1 = await askDns(client.provider(plan.collection), q, CATEGORY_WALLET);
        const want = expectedRouterBits(shape, NAME);
        let line = `     ${shape.padEnd(10)} hop1 bits=${hop1.bits}/${want} `
                 + `tag=0x${hop1.tag.toString(16)} -> ${hop1.address ? eq(hop1.address) : hop1.err ?? '-'}`;
        if (hop1.tag === DNS_NEXT_RESOLVER_TAG && hop1.address && hop1.bits > 0
            && hop1.bits % 8 === 0 && hop1.bits < q.length * 8) {
            const rest = q.subarray(hop1.bits / 8);
            const hop2 = await askDns(client.provider(hop1.address), rest, CATEGORY_WALLET);
            const done = hop2.bits === rest.length * 8 && hop2.tag === DNS_SMC_ADDRESS_TAG;
            line += `\n     ${' '.repeat(10)} hop2 bits=${hop2.bits}/${rest.length * 8} `
                  + `tag=0x${hop2.tag.toString(16)} -> ${hop2.address ? eq(hop2.address) : hop2.err ?? '-'}`
                  + `   ${done ? 'RESOLVED' : 'NOT RESOLVED'}`;
        }
        console.log(line);
    }
}

if (result.failed.length) {
    console.log(`\n  FAILED: ${result.failed.length} check(s). `
              + `First: ${result.failed[0].id} ${result.failed[0].label}\n`);
    process.exit(1);
}

// R26-1. A SKIPPED CHECK IS NOT A PASSED CHECK, AND THE LAUNCH GATE SAYS SO WITH
// ITS EXIT CODE.
//
// J-1 is SKIP when PARENT_DOMAIN_ITEM is unset. On a rehearsal that is fine and
// this is just a printed note. Under the launch gate it is the same defect class as
// the one this round fixed: exiting 0 while the single wiring whose failure takes
// the whole zone dark has not been looked at. So strict mode exits non-zero unless
// the operator names the skip as acceptable — which the deploy-time run legitimately
// does, because the parent is pointed at the collection AFTER the collection exists.
const allowSkipped = ['1', 'true', 'yes', 'on'].includes(
    (process.env.ALLOW_SKIPPED ?? '').trim().toLowerCase());
if (MODE.strict && result.skipped.length && !allowSkipped) {
    console.log(`\n  NOT VERIFIED: ${result.skipped.length} check(s) were SKIPPED and the launch gate `
              + `is armed:\n`
              + result.skipped.map(c => `    ${c.id}  ${c.label}`).join('\n')
              + `\n\n  Nothing FAILED. But "coherent" cannot be claimed for a check that did not run.\n`
              + `  Supply the missing input (see the ENV block at the top of this file), or\n`
              + `  re-run with ALLOW_SKIPPED=1 to accept the gap deliberately.\n`);
    process.exit(1);
}

console.log(`\n  deployment is coherent`
          + (MODE.strict ? ' UNDER THE MAINNET TABLE' : ' under the rehearsal table')
          + (result.warned.length ? `  (${result.warned.length} warning(s) above)` : '')
          + (result.skipped.length
              ? `  (${result.skipped.length} check(s) SKIPPED: `
                + `${result.skipped.map(c => c.id).join(', ')} — NOT verified)` : '')
          + (MODE.strict ? '' : `\n  ${MODE.reason} — re-run with MAINNET=1 before launch.`) + '\n');
