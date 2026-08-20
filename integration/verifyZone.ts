/**
 * verifyZone.ts — THE ONE COMMAND A PARTNER RUNS.
 *
 *     npx tsx integration/verifyZone.ts                       # kit self-check
 *     npx tsx integration/verifyZone.ts 🚀🌙.emojiverse.ton    # + the hop table
 *     npx tsx integration/verifyZone.ts 🚀🌙.emojiverse.ton --live
 *
 * ============================================================================
 * WHY THIS EXISTS
 * ============================================================================
 * Everything else in this kit is a claim. This is the thing that checks the
 * claims against reality, and it is deliberately runnable in the two states a
 * partner is actually in:
 *
 *   BEFORE DEPLOY — no network, no address library, no API key. It prints the
 *   exact TEP-81 bytes for every hop with the byte and bit counts, so you can
 *   diff your own walker against ours line by line. Every failure we have seen
 *   in this walk is a byte-boundary failure (a leading `\0` consumed twice, a
 *   label measured in UTF-16 units, a `resolved_bits` that over-reports and
 *   makes tongo slice out of range) and none of them are visible in a diagram
 *   without the counts.
 *
 *   AFTER DEPLOY — `--live` adds three plain `fetch` calls against any
 *   tonapi-compatible host and reports PASS/FAIL per hop, including the check
 *   most clients skip: whether the account the walk landed on is ACTIVE. Our
 *   collection is a router, so an unregistered name resolves to a well-formed
 *   address of an UNINIT account, and TON accepts transfers to uninit accounts.
 *
 * It also gates `integration/zone.json` against the TypeScript descriptor. Two
 * copies of one fact is the failure this kit has shipped twice (the suffix
 * lists, then the collection address), so the JSON is checked, not trusted.
 *
 * DEPENDENCIES: `node:fs` to read the JSON, `fetch` for `--live`. Nothing else
 * — no @ton/core, no SDK, no build step.
 */
import { readFileSync } from 'node:fs';

import {
    EMOJI_COLLECTION_ADDRESS, isZoneDeployed, zoneDeploymentProblems,
    zoneJsonProblems, renderZoneWalk, checkZoneWalk,
} from './tonapi/zoneDescriptor';
import { CANONICAL_ZONE } from './tonapi/emojiNames';

const ZONE_JSON = new URL('./zone.json', import.meta.url);

const argv = process.argv.slice(2);
const live = argv.includes('--live');
const apiBase = (argv.find((a) => a.startsWith('--api='))?.slice(6)) ?? 'https://tonapi.io';
const collectionRaw = argv.find((a) => a.startsWith('--collection-raw='))?.slice(18);
const name = argv.find((a) => !a.startsWith('--'));

let failures = 0;
const say = (s = '') => console.log(s);
const result = (ok: boolean | null, id: string, detail: string) => {
    if (ok === false) failures++;
    say(`  ${ok === null ? 'SKIP' : ok ? 'PASS' : 'FAIL'}  ${id.padEnd(28)} ${detail}`);
};

say('=== emoji zone — kit self-check =========================================');
say();

// -- 1. is the kit substituted? ----------------------------------------------
const deployProblems = zoneDeploymentProblems();
if (deployProblems.length === 0) {
    result(true, 'K-1/K-2 address', `substituted and equal: ${EMOJI_COLLECTION_ADDRESS}`);
} else {
    // NOT a failure of this script before launch: the kit is legitimately
    // unsubstituted while nothing is deployed. It IS a failure if you are a
    // partner, because it means you cannot wire anything yet.
    result(null, 'K-1/K-2 address', 'the zone is NOT DEPLOYED — placeholders still in place');
    for (const p of deployProblems) say(`          - ${p}`);
}

// -- 2. does zone.json agree with the code? ----------------------------------
try {
    const parsed = JSON.parse(readFileSync(ZONE_JSON, 'utf-8'));
    const problems = zoneJsonProblems(parsed);
    result(problems.length === 0, 'zone.json vs TS descriptor',
        problems.length === 0 ? 'every field agrees' : `${problems.length} divergence(s)`);
    for (const p of problems) say(`          - ${p}`);
} catch (e: any) {
    result(false, 'zone.json vs TS descriptor', `unreadable: ${e?.message ?? e}`);
}

// -- 3. the walk ---------------------------------------------------------------
if (name) {
    say();
    say('=== the walk ============================================================');
    say();
    say(renderZoneWalk(name, 'root-walk'));
    say();
    say(renderZoneWalk(name, 'zone-table'));

    if (live) {
        say();
        say('=== live (tonapi) =======================================================');
        say(`  host ${apiBase}`);
        say();
        const { pass, checks } = await checkZoneWalk(name, { apiBase, collectionRaw });
        for (const c of checks) result(c.ok, c.id, c.detail);
        if (!pass) failures++;
    }
} else {
    say();
    say(`  (pass a name to print the hop table, e.g. 🚀🌙.${CANONICAL_ZONE})`);
}

say();
if (failures === 0) {
    say(isZoneDeployed()
        ? '=== OK — the kit is consistent and the zone is deployed =================='
        : '=== OK — the kit is consistent. The zone is NOT DEPLOYED yet. ===========');
} else {
    say(`=== ${failures} CHECK(S) FAILED =========================================`);
}
process.exit(failures === 0 ? 0 : 1);
