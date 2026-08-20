/**
 * signer-request.ts — BUILD THE EXACT REQUEST THE SIGNER MUST SIGN
 *
 * Reads the live registrar, derives every field of the attestation preimage, and
 * prints two blocks:
 *
 *   BLOCK 1 — hand to whoever runs the signer service. These are the inputs.
 *   BLOCK 2 — the env line you paste back here once they return a signature,
 *             to run scripts/check-signer.ts.
 *
 * Sends nothing. Needs no mnemonic. Read-only get-methods.
 *
 *   npx tsx scripts/signer-request.ts 🚀🌙
 *   NAME=🚀🌙 BUYER=EQ… npx tsx scripts/signer-request.ts
 */
import { Address, TonClient } from '@ton/ton';
import { readFileSync, existsSync } from 'node:fs';
import { uriSuffixCell, ATT_PURPOSE, regNameHash } from '../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName, policyHash as buildPolicyHash } from '../wrappers/normalization';

const DEP = process.env.OUT ?? 'deploy-localnet.json';
if (!existsSync(DEP)) { console.error(`\n  ✗ ${DEP} not found\n`); process.exit(1); }
const D = JSON.parse(readFileSync(DEP, 'utf8'));

const NAME = process.argv[2] ?? process.env.NAME ?? '🚀🌙';
const norm = normalizeEmojiName(NAME);
if (!norm.ok) { console.error(`\n  ✗ "${NAME}" is not a name — ${norm.reason}\n`); process.exit(1); }
const canonical = norm.canonical;

const BUYER = process.env.BUYER ?? D.deployer;
const TTL   = Number(process.env.TTL ?? 900);          // seconds; production should be minutes
const PURPOSE = Number(process.env.PURPOSE ?? ATT_PURPOSE.reveal);

const client = new TonClient({
    endpoint: (process.env.TON_ENDPOINT ?? D.endpoint).replace(/\/$/, '') + '/jsonRPC',
});
const registrar = Address.parse(D.registrar);

// ── read the chain ──────────────────────────────────────────────────────────
let onChainPolicy = 0n, locked = false, onChainKey = 0n;
try {
    const r = await client.runMethod(registrar, 'normalizationPolicy');
    onChainPolicy = r.stack.readBigNumber();
    locked = r.stack.readBoolean();
} catch (e: any) {
    console.error(`\n  ✗ normalizationPolicy() failed — ${e.message}`);
    console.error(`    exit 6 on every getter means config param 8 version < 12 at genesis.\n`);
    process.exit(1);
}
try {
    onChainKey = (await client.runMethod(registrar, 'signerKey')).stack.readBigNumber();
} catch { /* leave 0 */ }

const nameHash    = regNameHash(canonical);
const content     = uriSuffixCell(canonical);
const contentHash = content.hash().toString('hex');
const validUntil  = Math.floor(Date.now() / 1000) + TTL;
const buildPol    = buildPolicyHash();

const hex = (b: bigint) => '0x' + b.toString(16).padStart(64, '0');

console.log(`
╔════════════════════════════════════════════════════════════════════════════╗
║  BLOCK 1 — give these to the signer service. Ask for ONE attestation.      ║
╚════════════════════════════════════════════════════════════════════════════╝

  The preimage is, exactly:

    domain  = ATTESTATION_DOMAIN(0x454e5303, 32b)
            ‖ registrar   (MsgAddressInt, storeAddress)
            ‖ policyHash  (256b)
            ‖ purpose     (8b)
            ‖ boundSender (MsgAddressInt, storeAddress)   <- LAST. R24-1.

    body    = nameHash(256b) ‖ emojiCount(16b) ‖ contentHash(256b)
            ‖ sigValidUntil(64b) ‖ ref(domain)

    sign ed25519 over  body.hash()

  ── the values ──────────────────────────────────────────────────────────────

    name (CANONICAL)   ${canonical}
    nameHash           ${hex(nameHash)}
    emojiCount         ${norm.emojiCount}
    contentHash        0x${contentHash}
    sigValidUntil      ${validUntil}
    registrar          ${registrar.toString()}
    boundSender        ${BUYER}
    policyHash         ${hex(onChainPolicy)}
    purpose            ${PURPOSE}   (1=reveal 2=startAuction 3=adminMint 4=adminImport)

  ── what to return ──────────────────────────────────────────────────────────

    signature          64 bytes, hex or base64
    publicKey          32 bytes hex — the PRODUCTION signer's key

  Hash the CANONICAL string above, not what a user typed. If the service
  recomputes the name itself, its normalizer must be byte-identical to ours.
`);

console.log(`
╔════════════════════════════════════════════════════════════════════════════╗
║  BLOCK 2 — paste back with their answer, then run the checker              ║
╚════════════════════════════════════════════════════════════════════════════╝

NAME='${canonical}' \\
REGISTRAR=${registrar.toString()} \\
BOUND_SENDER=${BUYER} \\
POLICY_HASH=${hex(onChainPolicy)} \\
PURPOSE=${PURPOSE} \\
SIG_VALID_UNTIL=${validUntil} \\
SIGNATURE=<their 64-byte signature> \\
SIGNER_PUBKEY=<their 32-byte public key> \\
npx tsx scripts/check-signer.ts
`);

// ── state of this deployment ────────────────────────────────────────────────
console.log('  ── this deployment ─────────────────────────────────────────────────────────\n');
const line = (s: string, l: string, d = '') =>
    console.log(`  ${s} ${l.padEnd(46)}${d}`);

if (onChainPolicy === 0n) {
    line('\x1b[33m!\x1b[0m', 'normalizationPolicy() is 0',
         'SetNormalizationPolicy never sent on this deployment');
    console.log(`
     That is legitimate pre-issuance, and the signer MUST then sign policyHash=0
     to match. But it also means this localnet has not exercised the policy
     binding at all. Send SetNormalizationPolicy(${hex(buildPolicyHash())})
     here first if you want the check to prove that half too.
`);
} else if (onChainPolicy === buildPol) {
    line('\x1b[32m✓\x1b[0m', 'normalizationPolicy() matches this build', 'H-9 green');
} else {
    line('\x1b[31m✗\x1b[0m', 'normalizationPolicy() DISAGREES with the build',
         'H-9 would fail');
    console.log(`       chain ${hex(onChainPolicy)}\n       build ${hex(buildPol)}`);
}
line(locked ? '\x1b[32m✓\x1b[0m' : '\x1b[33m!\x1b[0m',
     `policyLocked = ${locked}`, locked ? 'one-way, already pulled' : 'still unlocked');

const recorded = BigInt('0x' + (D.signerPublicKey ?? '0'));
if (onChainKey !== 0n) {
    line(onChainKey === recorded ? '\x1b[32m✓\x1b[0m' : '\x1b[33m!\x1b[0m',
         'signerKey() on chain', hex(onChainKey).slice(0, 20) + '…');
    console.log(`
     \x1b[1mThis is yesterday's throwaway key.\x1b[0m The production signer has a
     different one, so a production-signed attestation will NOT be spendable on
     THIS deployment — it fails 402 on the key, before the bindings are reached.
     That is expected and fine: check-signer.ts verifies the PREIMAGE against
     whatever public key you hand it, which is the thing under test.

     For a live end-to-end Reveal you would redeploy localnet with
     SIGNER_PUBKEY=<production key>. UpdateSigner is 48h timelocked, so rotating
     this one is not an option today.
`);
}
