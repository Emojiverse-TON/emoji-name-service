// R31 audit tooling — reconstruct the PRE-R31 source tree by textual revert.
//
//   node audit/round31/revert.mjs          # re-copy contracts/, revert, verify
//   node audit/round31/revert.mjs --keep   # revert in place, no fresh copy
//
// The repo has no VCS, so the "before" build is rebuilt from an exact textual
// revert of the R31 tags. Every replacement is asserted to have fired exactly
// once; a miss is a hard failure, so the reconstruction cannot silently drift.
//
// =============================================================================
// POST-R31 REPAIR. WHY THIS FILE CHANGED.
// =============================================================================
//
// As first written this script was stale by the time R31 finished, in four ways,
// and three of them made it THROW rather than lie — which is the good failure
// mode, but it left the round with no working A/B tool at all:
//
//   * its three R31-3 patterns matched `throw ERR_ZERO_ADDRESS`. The guard that
//     SHIPPED throws ERR_SELF_REFERENCE (467), the registrar's number for the
//     identical predicate. All three matched 0.
//   * it carried a `SetResolver` hunk. That guard was WITHDRAWN during R31 — it
//     bricked the documented launch step, see
//     audit/round31/adversarial-item/K_setresolver_launch_break.spec.ts — so
//     there was nothing to revert and that pattern matched 0 too.
//   * it reverted only R31-1/2/3, i.e. the item, collection and resolver. The
//     REGISTRAR also moved in R31 (the ZWJ-continuer guard, and the CancelAuction
//     shape-guard hoist), so the "pre" registrar it produced was byte-identical
//     to the post one — audit/round31/boc/pre and .../post both carry
//     8A7A73C00C411464 for it, and every registrar A/B run compared a build
//     against itself while printing PRE and POST labels.
//   * it edited `prepatch/contracts` IN PLACE with no fresh copy, so a second run
//     against an already-reverted tree matched 0 everywhere and threw. A tool
//     that works exactly once, from a state nothing records, is not a tool.
//
// All four are fixed: the tree is re-copied from `contracts/` on every run (so
// the script is idempotent), the patterns are the shipped ones, the registrar is
// included, and the result is VERIFIED BY CODE HASH rather than by hoping the
// hunk list is complete. The pattern-count asserts prove each edit fired; only a
// compile proves the SET of edits is right, and that is precisely the failure the
// missing registrar hunks were.
//
// After this: `node audit/round31/build-pre.mjs` compiles the tree into
// audit/round31/boc/pre/, and `audit/round31/use.sh pre|post` swaps build/.
import { readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { Cell } from '@ton/core';
import { runTolkCompiler } from '@ton/tolk-js';

const SRC = 'contracts';
const DIR = 'audit/round31/prepatch/contracts';
const FILES = ['emoji_registrar_v4.tolk', 'emoji_resolver_v2.tolk',
               'emoji_nft_collection.tolk', 'emoji_nft_item.tolk',
               'mock_registrar.tolk', 'dns_probe.tolk', 'dns_parent.tolk'];

// The four hashes the reverted tree MUST compile to. These are the builds every
// pre/post measurement in audit/round30/ and audit/round31/ was taken against.
const PRE_HASHES = {
    emoji_registrar_v4:   'B14FE09011DBA7E4',
    emoji_nft_collection: '650EAADF5DFC425A',
    emoji_nft_item:       '61C10A364B38EF07',
    emoji_resolver_v2:    '5313741FF4CCE412',
};

let fails = 0;

if (!process.argv.includes('--keep')) {
    mkdirSync(DIR, { recursive: true });
    for (const f of FILES) {
        try { copyFileSync(`${SRC}/${f}`, `${DIR}/${f}`); }
        catch (e) { console.error(`MISS  cannot copy ${f}: ${e.message}`); fails++; }
    }
    console.log(`copied ${FILES.length} sources from ${SRC}/ into ${DIR}/\n`);
}

function edit(file, label, from, to, count = 1) {
    const p = `${DIR}/${file}`;
    const src = readFileSync(p, 'utf-8');
    const n = src.split(from).length - 1;
    if (n !== count) {
        console.error(`MISS  ${file} :: ${label} — matched ${n}, expected ${count}`);
        fails++;
        return;
    }
    writeFileSync(p, src.split(from).join(to));
    console.log(`ok    ${file} :: ${label}`);
}

// ----------------------------------------------------------------- item -----
// R31-1a: SetRecord 353-bit refuse-and-refund -> assert-and-throw
edit('emoji_nft_item.tolk', 'R31-1a SetRecord 353',
`            if (in.body.remainingBitsCount() != 353) {
                rejectAndRefund(in.senderAddress, ERR_BAD_RECORD_BODY);
                return;
            }`,
`            assert (in.body.remainingBitsCount() == 353) throw ERR_BAD_RECORD_BODY;`);

// R31-1b: ChangeDnsRecord 352-bit and ref-count refusals -> asserts
edit('emoji_nft_item.tolk', 'R31-1b ChangeDnsRecord 352',
`            if (in.body.remainingBitsCount() != 352) {
                rejectAndRefund(in.senderAddress, ERR_BAD_RECORD_BODY);
                return;
            }
            var restS = msg.rest;
            if (restS.remainingRefsCount() > 1) {
                rejectAndRefund(in.senderAddress, ERR_BAD_RECORD_BODY);
                return;
            }`,
`            assert (in.body.remainingBitsCount() == 352) throw ERR_BAD_RECORD_BODY;
            var restS = msg.rest;
            assert (restS.remainingRefsCount() <= 1) throw ERR_BAD_RECORD_BODY;`);

// R31-2 item: self-address early return out of rejectAndRefund
edit('emoji_nft_item.tolk', 'R31-2 item self-guard',
`    if (to == contract.getAddress()) { return; }
    createMessage({
        bounce: BounceMode.NoBounce,
        value: 0,
        dest: to,
        body: RejectedRefund { queryId: 0, reason: reason as uint32 },`,
`    createMessage({
        bounce: BounceMode.NoBounce,
        value: 0,
        dest: to,
        body: RejectedRefund { queryId: 0, reason: reason as uint32 },`);

// R31-2 item: else arm declines an incoming RejectedRefund
edit('emoji_nft_item.tolk', 'R31-2 item else arm',
`            val opU = in.body.preloadUint(32);
            if (opU != 0 && opU != OP_REJECTED_REFUND) {
                rejectAndRefund(in.senderAddress, ERR_UNKNOWN_OP);
            }`,
`            if (in.body.preloadUint(32) != 0) {
                rejectAndRefund(in.senderAddress, ERR_UNKNOWN_OP);
            }`);

// ----------------------------------------------------------- collection -----
edit('emoji_nft_collection.tolk', 'R31-2 coll self-guard',
`    if (to == contract.getAddress()) { return; }
    createMessage({
        bounce: BounceMode.NoBounce,
        value: 0,
        dest: to,
        body: RejectedRefund { queryId: 0, reason: reason as uint32 },`,
`    createMessage({
        bounce: BounceMode.NoBounce,
        value: 0,
        dest: to,
        body: RejectedRefund { queryId: 0, reason: reason as uint32 },`);

edit('emoji_nft_collection.tolk', 'R31-2 coll else arm',
`            val opU = in.body.preloadUint(32);
            if (opU != 0 && opU != OP_REJECTED_REFUND) {
                rejectAndRefund(in.senderAddress, ERR_UNKNOWN_OP);
            }`,
`            if (in.body.preloadUint(32) != 0) {
                rejectAndRefund(in.senderAddress, ERR_UNKNOWN_OP);
            }`);

// R31-3 collection. The code is ERR_SELF_REFERENCE, not ERR_ZERO_ADDRESS — that
// was this script's original bug. The constant goes with the two asserts, or the
// reverted tree carries a declaration nothing uses.
edit('emoji_nft_collection.tolk', 'R31-3 coll ChangeAdmin',
`            assert (msg.newAdmin != contract.getAddress()) throw ERR_SELF_REFERENCE;
            var ops = storage.ops.load();`,
`            var ops = storage.ops.load();`);

edit('emoji_nft_collection.tolk', 'R31-3 coll SetMinter',
`            assert (msg.newMinter != contract.getAddress()) throw ERR_SELF_REFERENCE;
`, '');

edit('emoji_nft_collection.tolk', 'R31-3 coll ERR_SELF_REFERENCE const',
`const ERR_SELF_REFERENCE = 467;      // R31-3: a config address pointing at this contract
`, '');

// THERE IS NO `SetResolver` HUNK, deliberately. R31-3 left that slot unguarded
// because `resolver == this collection` is the required launch wiring, and the
// contract carries a permanent "do not re-add it" note. If a future round ever
// does guard it, add the hunk here — and expect K_setresolver_launch_break to go
// red first.

// ------------------------------------------------------------- resolver -----
edit('emoji_resolver_v2.tolk', 'R31-2 resolver else arm',
`            val opU = in.body.preloadUint(32);
            if (opU == 0
             || opU == OP_REJECTED_REFUND
             || in.senderAddress == contract.getAddress()) {
                return;
            }`,
`            if (in.body.preloadUint(32) == 0) {
                return;
            }`);

edit('emoji_resolver_v2.tolk', 'R31-3 resolver ChangeAdmin',
`            assert (msg.newAdmin != contract.getAddress()) throw ERR_SELF_REFERENCE;
            var hv = storage.handover.load();`,
`            var hv = storage.handover.load();`);

edit('emoji_resolver_v2.tolk', 'R31-3 resolver SetRegistrar',
`            assert (msg.newRegistrar != contract.getAddress()) throw ERR_SELF_REFERENCE;  // R31-3
`, '');

edit('emoji_resolver_v2.tolk', 'R31-3 resolver ERR_SELF_REFERENCE const',
`const ERR_SELF_REFERENCE = 467;      // R31-3: a config address pointing at this contract
`, '');

// ------------------------------------------------------------ registrar -----
// ABSENT FROM THE ORIGINAL SCRIPT, which is why its "pre" registrar compiled to
// the same hash as the post one.
//
// R31-5: the ZWJ-continuer guard in checkCanonicalName.
edit('emoji_registrar_v4.tolk', 'R31-5 registrar ZWJ continuer guard',
`            if (prevWasZwj && (isZwj || cp == 0xFE0F || cp == 0x20E3)) {
                return ERR_NOT_EMOJI_CODEPOINT;
            }
            var newUnit = true;`,
`            var newUnit = true;`);

// R31-6: the CancelAuction body-shape guard, hoisted above `isAdminCancel` and
// made unconditional.
edit('emoji_registrar_v4.tolk', 'R31-6 registrar CancelAuction hoist',
`            if (in.body.remainingBitsCount() != BODY_OP_QUERYID_HASH) {
                refundAndStop(in.senderAddress, 0, ERR_BAD_BODY);
                return;
            }
            val isAdminCancel = in.senderAddress == st.admin;
            val found = st.auctions.get(msg.nameHash);`,
`            val isAdminCancel = in.senderAddress == st.admin;
            if (!isAdminCancel && in.body.remainingBitsCount() != BODY_OP_QUERYID_HASH) {
                refundAndStop(in.senderAddress, 0, ERR_BAD_BODY);
                return;
            }
            val found = st.auctions.get(msg.nameHash);`);

if (fails) {
    console.error(`\n${fails} replacement(s) missed — reconstruction is NOT faithful.`);
    if (process.argv.includes('--keep')) {
        console.error('You passed --keep, so the tree was NOT re-copied. If it is already'
            + ' reverted this is expected: drop --keep and run again.');
    } else {
        console.error(`A pattern no longer matches ${SRC}/. R31 hunks were edited, or a later`
            + ' round moved them. Fix the pattern; nothing was written for the misses.');
    }
    process.exit(1);
}
console.log('\nall reverts applied');

// -----------------------------------------------------------------------------
// VERIFY BY HASH.
// -----------------------------------------------------------------------------
let bad = 0;
for (const [name, want] of Object.entries(PRE_HASHES)) {
    const res = await runTolkCompiler({
        entrypointFileName: `${DIR}/${name}.tolk`,
        fsReadCallback: (path) => readFileSync(path.startsWith('@stdlib/')
            ? join('node_modules/@ton/tolk-js/dist/tolk-stdlib',
                   path.slice(8) + (path.endsWith('.tolk') ? '' : '.tolk'))
            : path, 'utf-8'),
    });
    if (res.status !== 'ok') { console.error(`FAIL  ${name}: ${res.message}`); bad++; continue; }
    const got = Cell.fromBase64(res.codeBoc64).hash().toString('hex').slice(0, 16).toUpperCase();
    if (got === want) console.log(`hash  ${name.padEnd(22)} ${got}`);
    else { console.error(`HASH  ${name.padEnd(22)} ${got}  EXPECTED ${want}`); bad++; }
}
if (bad) {
    console.error(`\n${bad} contract(s) do not reproduce the pre-R31 hash — the revert is`
        + ` INCOMPLETE. Diff ${DIR} against ${SRC}, add the missing hunk, and do NOT`
        + ` relax PRE_HASHES: a control build that is not the control is worse than none.`);
    process.exit(1);
}
console.log('\npre-R31 tree reproduced exactly. Next: node audit/round31/build-pre.mjs');
