/**
 * check-signer.ts — DOES THE PRODUCTION SIGNER BIND WHAT THE CHAIN CHECKS?
 *
 * Gate 0.3. The single highest-risk unknown for launch, and the only one
 * yesterday's localnet rehearsal explicitly did NOT close — it signed with a
 * local `openssl rand` key, not with the production signer service.
 *
 * The attestation preimage commits to five things:
 *
 *     ATTESTATION_DOMAIN ‖ registrar ‖ policyHash ‖ purpose ‖ boundSender
 *
 * Three of those are INVISIBLE ON THE WIRE. The contract re-derives the hash
 * from `in.senderAddress` and its own storage, so a signer that omits any of
 * them produces a signature nobody can spend. It fails as a plain 402 with
 * COMPUTE EXIT 0, refunded through a RejectedRefund body — every log line says
 * success and no name is ever issued.
 *
 * This runs entirely offline. No chain, no mnemonic, no spend.
 *
 *   npx tsx scripts/check-signer.ts
 *
 * Fill in the SIGNER OUTPUT block below with a real attestation from the
 * production service, obtained for the inputs in the REQUEST block.
 *
 * ---------------------------------------------------------------------------
 * WHY THE THREE NEGATIVE CONTROLS MATTER MORE THAN THE POSITIVE ONE
 *
 * R25-L8: a pre-spend check that reproduces the signer's own omission returns
 * `true` and is then answered 402 by the chain. A check that agrees with the
 * mistake is worse than no check, because it is trusted. So this script does not
 * merely confirm the signature verifies — it confirms the signature STOPS
 * verifying when each bound field is altered. If a negative control passes when
 * it should fail, that field is not in the preimage and the signer is broken.
 * ---------------------------------------------------------------------------
 */
import { Address } from '@ton/core';
import {
    verifyAttestation, uriSuffixCell, ATT_PURPOSE, regNameHash,
} from '../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName } from '../wrappers/normalization';

// ─── REQUEST ── the inputs you gave the signer ──────────────────────────────
const NAME          = process.env.NAME          ?? '🚀🌙';
const REGISTRAR     = process.env.REGISTRAR     ?? '';   // EQ… of the registrar
const BOUND_SENDER  = process.env.BOUND_SENDER  ?? '';   // the BUYER's wallet
const POLICY_HASH   = process.env.POLICY_HASH   ?? '';   // registrar normalizationPolicy(), decimal or 0x…
const PURPOSE       = Number(process.env.PURPOSE ?? ATT_PURPOSE.reveal);

// ─── SIGNER OUTPUT ── what the service returned ─────────────────────────────
const SIGNATURE     = process.env.SIGNATURE     ?? '';   // hex or base64, 64 bytes
const SIG_VALID_UNTIL = Number(process.env.SIG_VALID_UNTIL ?? 0);
const SIGNER_PUBKEY = process.env.SIGNER_PUBKEY ?? '';   // hex, 32 bytes

// ────────────────────────────────────────────────────────────────────────────
const need: [string, string][] = [
    ['REGISTRAR', REGISTRAR], ['BOUND_SENDER', BOUND_SENDER], ['POLICY_HASH', POLICY_HASH],
    ['SIGNATURE', SIGNATURE], ['SIGNER_PUBKEY', SIGNER_PUBKEY],
];
const missing = need.filter(([, v]) => !v).map(([k]) => k);
if (missing.length || !SIG_VALID_UNTIL) {
    console.error(`\n  set these first:  ${[...missing, SIG_VALID_UNTIL ? '' : 'SIG_VALID_UNTIL'].filter(Boolean).join(' ')}\n`);
    console.error(`  example:
    NAME=🚀🌙 \\
    REGISTRAR=EQ… BOUND_SENDER=EQ… POLICY_HASH=0xfb9bc936… \\
    SIGNATURE=<hex> SIG_VALID_UNTIL=<unix> SIGNER_PUBKEY=<hex> \\
    npx tsx scripts/check-signer.ts\n`);
    process.exit(1);
}

const buf = (s: string, n: number, label: string): Buffer => {
    const b = /^[0-9a-fA-F]+$/.test(s) && s.length === n * 2
        ? Buffer.from(s, 'hex') : Buffer.from(s, 'base64');
    if (b.length !== n) { console.error(`\n  ✗ ${label} is ${b.length} bytes, expected ${n}\n`); process.exit(1); }
    return b;
};

const norm = normalizeEmojiName(NAME);
if (!norm.ok) { console.error(`\n  ✗ "${NAME}" is not a name — ${norm.reason}\n`); process.exit(1); }
const canonical  = norm.canonical;
const nameHash   = regNameHash(canonical);
const content    = uriSuffixCell(canonical);
const registrar  = Address.parse(REGISTRAR);
const buyer      = Address.parse(BOUND_SENDER);
const policyHash = BigInt(POLICY_HASH);
const signature  = buf(SIGNATURE, 64, 'SIGNATURE');
const pubkey     = buf(SIGNER_PUBKEY, 32, 'SIGNER_PUBKEY');

// a well-formed address that is definitely not the buyer
const otherSender = new Address(0, Buffer.alloc(32, 0xAB));

const emojiCount = norm.emojiCount;

const V = (over: Partial<Parameters<typeof verifyAttestation>[0]>) => verifyAttestation({
    nameHash, emojiCount, content,
    sigValidUntil: SIG_VALID_UNTIL,
    registrar, boundSender: buyer, policyHash, purpose: PURPOSE,
    signature, signerPublicKey: pubkey,
    ...over,
});

let fail = 0;
const line = (pass: boolean, label: string, detail = '') => {
    console.log(`  ${pass ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${label.padEnd(52)}${detail}`);
    if (!pass) fail++;
};

console.log(`\n  name        ${canonical}   (${emojiCount} emoji)`);
console.log(`  nameHash    0x${nameHash.toString(16)}`);
console.log(`  registrar   ${registrar.toString()}`);
console.log(`  buyer       ${buyer.toString()}`);
console.log(`  policyHash  0x${policyHash.toString(16)}`);
console.log(`  purpose     ${PURPOSE}\n`);

console.log('  \x1b[1m── the signature is spendable ──\x1b[0m');
const good = V({});
line(good, 'verifies as issued', good ? '' : 'THE SIGNER IS WRONG — every Reveal will 402');

if (!good) {
    console.log(`
  \x1b[31mStop here.\x1b[0m The signature does not verify against the inputs it was
  issued for. Before anything else check that the signer includes ALL of:
    · the purpose byte      (R14-1 — omitted, a signer is 100% broken)
    · the policy hash       (V7-29 / R25-L8)
    · boundSender, LAST     (R24-1)
  and that it hashes the CANONICAL name, not what the user typed.\n`);
    process.exit(1);
}

console.log('\n  \x1b[1m── the three invisible bindings (these must FAIL) ──\x1b[0m');

const b1 = V({ boundSender: otherSender });
line(!b1, 'R24-1 · rejects a different payer', b1 ? 'boundSender IS NOT BOUND — any wallet can spend it' : '');

const b2 = V({ policyHash: policyHash === 0n ? 1n : 0n });
line(!b2, 'V7-29/R25-L8 · rejects a different policy hash', b2 ? 'policyHash IS NOT BOUND' : '');

const b3 = V({ purpose: PURPOSE === ATT_PURPOSE.reveal ? ATT_PURPOSE.adminMint : ATT_PURPOSE.reveal });
line(!b3, 'R14-1 · rejects a different purpose byte', b3 ? 'purpose IS NOT BOUND — one door opens all four' : '');

const b4 = V({ registrar: new Address(0, Buffer.alloc(32, 0xCD)) });
line(!b4, 'V7-29 · rejects a different registrar', b4 ? 'registrar IS NOT BOUND' : '');

console.log('\n  \x1b[1m── hygiene ──\x1b[0m');
const now = Math.floor(Date.now() / 1000);
const ttl = SIG_VALID_UNTIL - now;
line(ttl > 0, 'sigValidUntil is in the future', `${ttl}s`);
line(ttl > 0 && ttl < 86400, 'sigValidUntil is short-lived', ttl >= 86400
    ? `${(ttl / 86400).toFixed(1)} days — production signer should issue MINUTES, not days` : '');
line(policyHash !== 0n, 'policyHash is non-zero',
     policyHash === 0n ? 'legitimate ONLY before SetNormalizationPolicy — never after' : '');

console.log(fail === 0
    ? '\n  \x1b[32m✓ Gate 0.3 closed. The signer binds every field the chain checks.\x1b[0m\n'
    : `\n  \x1b[31m✗ ${fail} check(s) failed — do not deploy. Every Reveal would 402 with exit 0.\x1b[0m\n`);
process.exit(fail === 0 ? 0 : 1);
