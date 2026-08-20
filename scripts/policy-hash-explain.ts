/**
 * policy-hash-explain.ts — WHY DO TWO BUILDS COMPUTE DIFFERENT POLICY HASHES?
 *
 *   npx tsx scripts/policy-hash-explain.ts
 *   npx tsx scripts/policy-hash-explain.ts --json > mine.json
 *   npx tsx scripts/policy-hash-explain.ts --expect 0x402b2df3…
 *
 * `policyHash()` is a sha256 over a JSON payload. When it disagrees between two
 * checkouts — the front end and the chain, the signer and the backend — the hash
 * itself says only "something differs", which is the least useful sentence in an
 * outage. This prints the payload FIELD BY FIELD, plus the per-vector answers
 * behind the behavioural witness, so `diff` names the offending line.
 *
 * WHAT CAN ACTUALLY DIFFER, in the order it is worth checking:
 *
 *   1. emojiTable.sha256 — someone edited or regenerated wrappers/emoji-table.json.
 *      This is a committed artifact; it moves only when a human moves it.
 *
 *   2. behaviour.sha256 with an IDENTICAL table — the normalizer's ANSWERS moved
 *      without its input data moving, which means the MODULE SOURCE was edited:
 *      a port, a browser shim, a "tidy", a revert. This is the expected cause
 *      when someone has re-typed the module to get it running somewhere new.
 *
 *   3. vectorList — the witness vector array itself is hashed into the
 *      commitment, so dropping a case is a policy change, not a cleanup.
 *
 *   4. rules / blocked / specVersion — a deliberate ruleset edit.
 *
 *   5. hostUnicode, LAST and least likely. `normalizeEmojiName` asks the
 *      runtime's \p{RGI_Emoji} whether a cluster is one emoji, so in principle
 *      the witness is a function of the host's ICU. In practice it is not: the
 *      newest emoji anywhere in the vector set is 😶‍🌫️ at E13.1 (2020), so every
 *      ICU from Unicode 13 forward — Node 16+, and every browser since 2021 —
 *      answers all 36 identically. Rule the four fields above out first. If they
 *      are all equal and the hash still differs, then and only then suspect the
 *      host, and check this field.
 *
 * The three self-checks at the end prove this script is describing the same
 * payload the module hashes; if one fails, trust the module and fix this script.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
    normalizeEmojiName, policyHash, frozenTableFingerprint, behaviourWitness,
    BLOCKED_GROUPS, MAX_NAME_BYTES, MAX_EMOJI_COUNT,
} from '../wrappers/normalization';

const JSON_OUT = process.argv.includes('--json');
const expectArg = (() => {
    const i = process.argv.indexOf('--expect');
    const v = i >= 0 ? process.argv[i + 1] : process.env.EXPECT_POLICY_HASH;
    return v ? BigInt(v.startsWith('0x') ? v : '0x' + v) : null;
})();

const hex = (b: bigint) => '0x' + b.toString(16).padStart(64, '0');
const cps = (s: string) => [...s].map((c) => c.codePointAt(0)!.toString(16)).join('-');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

// ── the vector list, as data ────────────────────────────────────────────────
// Kept out of this file deliberately: re-typing the array here would let the two
// copies drift, and the drift would be invisible precisely because this is the
// drift detector. wrappers/behaviour-vectors.json is generated from the module's
// own BEHAVIOUR_VECTORS, and self-check #2 below proves it still matches.
const VEC = JSON.parse(readFileSync(
    fileURLToPath(new URL('../wrappers/behaviour-vectors.json', import.meta.url)), 'utf8'),
) as { count: number; vectors: string[] };
const vectors = VEC.vectors.map((v) => v.split('-').filter(Boolean)
    .map((h) => String.fromCodePoint(parseInt(h, 16))).join(''));

// ── the per-vector answers, in the module's own wire format ─────────────────
const lines = vectors.map((v) => {
    const r = normalizeEmojiName(v);
    return r.ok
        ? `${cps(v)}|ok|${cps(r.canonical)}|${r.emojiCount}`
        : `${cps(v)}|no|${r.reason}|${r.suggestion ? cps(r.suggestion) : ''}`;
});

const table = frozenTableFingerprint();
const witness = { vectors: vectors.length, sha256: sha(lines.join('\n')) };
const moduleWitness = behaviourWitness();

// ── the environment, which is the field people forget ───────────────────────
const host = {
    runtime: `node ${process.version}`,
    icu: (process as any).versions?.icu ?? 'unknown',
    unicode: (process as any).versions?.unicode ?? 'unknown',
};

const report = {
    schema: 'emoji-ns/policy-hash-explain/1',
    policyHash: hex(policyHash()),
    specVersion: 9,
    hostUnicode: host,
    bounds: { MAX_NAME_BYTES, MAX_EMOJI_COUNT },
    emojiTable: table,
    behaviour: witness,
    vectorList: { count: VEC.count, sha256: sha(VEC.vectors.join(',')) },
    blocked: { groups: BLOCKED_GROUPS.length, sha256: sha(JSON.stringify(BLOCKED_GROUPS.map((g) => ({ keep: g.keep, block: g.block })))) },
    perVector: Object.fromEntries(vectors.map((v, i) => [VEC.vectors[i] || '(empty)', lines[i].split('|').slice(1).join('|')])),
};

// ── self-checks ─────────────────────────────────────────────────────────────
const checks: { label: string; pass: boolean; detail: string }[] = [
    { label: 'vector count matches the module', pass: witness.vectors === moduleWitness.vectors,
      detail: `${witness.vectors} vs ${moduleWitness.vectors}` },
    { label: 'recomputed witness matches behaviourWitness()', pass: witness.sha256 === moduleWitness.sha256,
      detail: `${witness.sha256}\n            ${moduleWitness.sha256}` },
    { label: 'bounds are the audited values', pass: MAX_NAME_BYTES === 110 && MAX_EMOJI_COUNT === 7,
      detail: `${MAX_NAME_BYTES} bytes / ${MAX_EMOJI_COUNT} units` },
];

if (JSON_OUT) {
    console.log(JSON.stringify({ ...report, selfChecks: checks }, null, 1));
    process.exit(checks.every((c) => c.pass) ? 0 : 1);
}

console.log(`
  POLICY HASH  ${report.policyHash}

  host         ${host.runtime}   ICU ${host.icu}   Unicode ${host.unicode}
               ^ informational. Every witness vector is E13.1 or older, so any
                 ICU from Unicode 13 forward agrees; check the fields below first.

  ── payload fields ──────────────────────────────────────────────────────────
  specVersion  ${report.specVersion}
  bounds       ${MAX_NAME_BYTES} bytes / ${MAX_EMOJI_COUNT} units
  emojiTable   ${table.sha256}
               ${table.codepoints} codepoints + ${table.sequences} sequences = ${table.codepoints + table.sequences} units
  behaviour    ${witness.sha256}   over ${witness.vectors} vectors
  vectorList   ${report.vectorList.sha256}
  blocked      ${report.blocked.sha256}   ${report.blocked.groups} groups
`);

console.log('  ── per-vector answers (the behavioural witness, expanded) ──────────────────');
vectors.forEach((v, i) => {
    const [, verdict, ...rest] = lines[i].split('|');
    const shown = v === '' ? '(empty)' : v;
    console.log(`  ${String(i).padStart(2)}  ${shown.padEnd(12)}  ${VEC.vectors[i].padEnd(46)}  ${verdict === 'ok' ? '\x1b[32mok\x1b[0m' : '\x1b[33mno\x1b[0m'}  ${rest.join('|')}`);
});

console.log('\n  ── self-checks ─────────────────────────────────────────────────────────────');
for (const c of checks) console.log(`  ${c.pass ? '✓' : '✗'} ${c.label}  ${c.detail}`);

if (expectArg !== null) {
    const same = expectArg === policyHash();
    console.log(`\n  ── comparison ──────────────────────────────────────────────────────────────`);
    console.log(`  expected   ${hex(expectArg)}`);
    console.log(`  this build ${hex(policyHash())}`);
    console.log(same
        ? '\n  \x1b[32m✓ identical — this checkout is the one the chain committed to.\x1b[0m\n'
        : '\n  \x1b[31m✗ DIFFERENT. Run this script on both sides with --json and diff the two'
          + '\n    files. The first field that differs is the cause; hostUnicode differing'
          + '\n    with every other field equal means the other side is computing the'
          + '\n    witness on a different Unicode table, which no file transfer will fix.\x1b[0m\n');
    process.exit(same && checks.every((c) => c.pass) ? 0 : 1);
}

console.log('');
process.exit(checks.every((c) => c.pass) ? 0 : 1);
