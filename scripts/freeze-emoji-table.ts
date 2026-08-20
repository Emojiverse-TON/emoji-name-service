/**
 * freeze-emoji-table.ts — V7-21c.
 *
 * THE DEFECT THIS CLOSES
 * ----------------------
 * `policyHash()` exists so that the ruleset deciding which names are valid is
 * published on chain and can be permanently frozen. It folded in
 * `emojiTableFingerprint()`, which ENUMERATED the accepted set at runtime by
 * asking the host's ICU tables and the installed `unicode-emoji-json` package.
 *
 * That makes the hash a function of the environment, not of the repository. Two
 * consequences, and the second is the one that matters:
 *
 *   1. A Node upgrade can move the accepted set and therefore the hash, with no
 *      change to this repository at all.
 *   2. Worse, a change to the RULE can leave the hash byte-identical, because
 *      the enumeration is derived from the same predicates the rule uses. A hash
 *      that cannot see the change it exists to detect is worse than no hash,
 *      because it is trusted.
 *
 * THE FIX
 * -------
 * Enumerate once, write the result to `wrappers/emoji-table.json` as REPO DATA,
 * and have `policyHash()` fingerprint THAT FILE. The committed artifact is what
 * the chain commits to. A rule change that alters which names are valid now has
 * to alter the file to stay consistent — and if it does not, the equivalence
 * test fails loudly instead of the hash silently agreeing.
 *
 *   npx tsx scripts/freeze-emoji-table.ts          # write / refresh the file
 *   npx tsx scripts/freeze-emoji-table.ts --check  # CI: fail if it has drifted
 *
 * REGENERATING THIS FILE IS A RELEASE-BLOCKING EVENT once the policy is locked
 * on chain. It changes policyHash(), which invalidates every outstanding
 * attestation (V7-29b) and, after LockNormalizationPolicy(), cannot be published
 * at all.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { normalizeEmojiName } from '../wrappers/normalization';
import EMOJI_TABLE from 'unicode-emoji-json';

// fileURLToPath, NOT .pathname — .pathname percent-encodes spaces, so a checkout
// under ".../Emoji Name Service/..." reports the table MISSING when it is present.
const OUT = fileURLToPath(new URL('../wrappers/emoji-table.json', import.meta.url));

/** Every unit the namespace can accept, in canonical form, sorted and deduped. */
function enumerate(): { codepoints: string[]; sequences: string[] } {
    const codepoints: string[] = [];
    const sequences = new Set<string>();
    const hex = (u: string) => [...u].map((c) => c.codePointAt(0)!.toString(16)).join('-');

    for (let cp = 0; cp <= 0x10ffff; cp++) {
        if (cp >= 0xd800 && cp <= 0xdfff) continue;
        const r = normalizeEmojiName(String.fromCodePoint(cp));
        if (r.ok && r.emojiCount === 1) codepoints.push('U+' + cp.toString(16));
    }

    // the four kinds of multi-codepoint unit the RGI rule admits
    for (const raw of Object.keys(EMOJI_TABLE as Record<string, unknown>)) {
        if ([...raw].length < 2) continue;
        const r = normalizeEmojiName(raw);
        if (r.ok && r.emojiCount === 1) sequences.add(hex(r.canonical));
    }
    for (let a = 0x1f1e6; a <= 0x1f1ff; a++) {
        for (let b = 0x1f1e6; b <= 0x1f1ff; b++) {
            const r = normalizeEmojiName(String.fromCodePoint(a, b));
            if (r.ok && r.emojiCount === 1) sequences.add(hex(r.canonical));
        }
    }
    for (const base of [...'0123456789#*']) {
        for (const k of [base + '\u{20E3}', base + '\u{FE0F}\u{20E3}']) {
            const r = normalizeEmojiName(k);
            if (r.ok && r.emojiCount === 1) sequences.add(hex(r.canonical));
        }
    }
    return { codepoints, sequences: [...sequences].sort() };
}

const { codepoints, sequences } = enumerate();
const payload = {
    _comment:
        'FROZEN NAMESPACE DATA. policyHash() fingerprints this file, so editing it changes ' +
        'the on-chain normalization policy and invalidates every outstanding attestation. ' +
        'Regenerate only with scripts/freeze-emoji-table.ts, and never after ' +
        'LockNormalizationPolicy() has been pulled.',
    unicodeSource: 'unicode-emoji-json + host ICU, enumerated through normalizeEmojiName()',
    counts: { codepoints: codepoints.length, sequences: sequences.length },
    codepoints,
    sequences,
};
const json = JSON.stringify(payload, null, 1) + '\n';
const sha = createHash('sha256').update(json).digest('hex');

if (process.argv.includes('--check')) {
    if (!existsSync(OUT)) {
        console.error('wrappers/emoji-table.json is MISSING — run: npx tsx scripts/freeze-emoji-table.ts');
        process.exit(1);
    }
    const onDisk = readFileSync(OUT, 'utf8');
    if (onDisk !== json) {
        const diskSha = createHash('sha256').update(onDisk).digest('hex');
        console.error('EMOJI TABLE DRIFT — the frozen file no longer matches this environment.');
        console.error(`  on disk : ${diskSha.slice(0, 32)}  (${JSON.parse(onDisk).counts.codepoints} cp, ${JSON.parse(onDisk).counts.sequences} seq)`);
        console.error(`  computed: ${sha.slice(0, 32)}  (${codepoints.length} cp, ${sequences.length} seq)`);
        console.error('This is a RELEASE-BLOCKING event, not a dependency bump. Either the host');
        console.error('Unicode version moved or a normalization rule changed.');
        process.exit(1);
    }
    console.log(`emoji table OK — ${codepoints.length} codepoints, ${sequences.length} sequences, sha256 ${sha.slice(0, 16)}…`);
} else {
    writeFileSync(OUT, json);
    console.log(`wrote wrappers/emoji-table.json`);
    console.log(`  ${codepoints.length} codepoints, ${sequences.length} sequences`);
    console.log(`  sha256 ${sha}`);
}
