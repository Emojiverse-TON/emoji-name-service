/**
 * set-policy.ts — PUBLISH THE NORMALIZATION POLICY (runbook Phase 4)
 *
 * Sends ONE `SetNormalizationPolicy` carrying `wrappers/normalization.policyHash()`
 * — the fingerprint of the frozen table plus the behavioural witness (V7-21c).
 *
 *   MNEMONIC="…24 words…" npx tsx scripts/set-policy.ts
 *   MNEMONIC="…" OUT=deploy-mainnet.json CONFIRM=yes npx tsx scripts/set-policy.ts
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS OP CAN AND CANNOT DO  (R25-L9, registrar :6111)
 *
 * Three guards, and only three:
 *   1. sender == admin                      -> ERR_NOT_ADMIN
 *   2. policyHash != 0                      -> 466 ERR_BAD_POLICY_HASH
 *   3. !policyLocked                        -> ERR_POLICY_LOCKED
 *
 * There is NO "already set" guard. While unlocked the value can be moved
 * forward freely. It can never be moved back to 0 — that is what makes it
 * write-once-NONZERO rather than write-once.
 *
 * And nothing on chain can tell a real digest from a wrong one. `0x99` is as
 * acceptable to the contract as the true hash. Preflight H-9 is the only thing
 * that compares the chain against the build, and after `LockNormalizationPolicy`
 * there is no remedy but redeploying the registrar and migrating the registry.
 *
 * So: run this, then preflight, THEN lock. Never lock on an unverified value.
 * ---------------------------------------------------------------------------
 */
import { Address, TonClient, WalletContractV4, internal, SendMode } from '@ton/ton';
import { mnemonicToPrivateKey } from '@ton/crypto';
import { readFileSync, existsSync } from 'node:fs';
import { setNormalizationPolicyBody } from '../wrappers/EmojiRegistrarV4';
import { policyHash, frozenTableFingerprint } from '../wrappers/normalization';

const DEP = process.env.OUT ?? 'deploy-localnet.json';
if (!existsSync(DEP)) { console.error(`\n  ✗ ${DEP} not found\n`); process.exit(1); }
const D = JSON.parse(readFileSync(DEP, 'utf8'));

const ENDPOINT = (process.env.TON_ENDPOINT ?? D.endpoint).replace(/\/$/, '');
const isLocal  = /127\.0\.0\.1|localhost|::1/.test(ENDPOINT);
const client   = new TonClient({ endpoint: ENDPOINT + '/jsonRPC' });
const registrar = Address.parse(D.registrar);

const want = policyHash();
const fp   = frozenTableFingerprint();
const hex  = (b: bigint) => '0x' + b.toString(16).padStart(64, '0');

console.log(`
  endpoint    ${ENDPOINT}${isLocal ? '   (local)' : '   \x1b[1;31m*** NOT LOCAL ***\x1b[0m'}
  registrar   ${registrar.toString()}

  table       ${fp.sha256}
              ${fp.codepoints} codepoints + ${fp.sequences} sequences = ${fp.codepoints + fp.sequences} units
  policyHash  ${hex(want)}
`);

// ── read the chain first ────────────────────────────────────────────────────
let current = 0n, locked = false;
try {
    const r = await client.runMethod(registrar, 'normalizationPolicy');
    current = r.stack.readBigNumber();
    locked  = r.stack.readBoolean();
} catch (e: any) {
    console.error(`  ✗ normalizationPolicy() failed — ${e.message}\n`); process.exit(1);
}

console.log(`  on chain    ${hex(current)}${current === 0n ? '   (the 0 sentinel — never published)' : ''}`);
console.log(`  locked      ${locked}\n`);

if (locked) {
    console.error(`  \x1b[31m✗ policyLocked is TRUE. Nothing can change this value, on any path.\x1b[0m`);
    console.error(current === want
        ? `    It is locked to the correct digest. Nothing to do.\n`
        : `    It is locked to a value that is NOT this build's.\n`
          + `    There is no remedy but redeploying the registrar.\n`);
    process.exit(current === want ? 0 : 1);
}
if (current === want) {
    console.log(`  \x1b[32m✓ Already correct. H-9 would be green. Nothing to send.\x1b[0m\n`);
    process.exit(0);
}

// ── guards ──────────────────────────────────────────────────────────────────
if (!isLocal && process.env.CONFIRM !== 'yes') {
    console.error(`  \x1b[31m✗ Refusing to send to a non-local endpoint without CONFIRM=yes.\x1b[0m`);
    console.error(`    This op is one-way in the sense that matters: you can move it forward,`);
    console.error(`    but never back to 0, and after LockNormalizationPolicy not at all.\n`);
    process.exit(1);
}
const MNEMONIC = process.env.MNEMONIC;
if (!MNEMONIC) { console.error(`  ✗ set MNEMONIC (the ADMIN wallet: ${D.admin})\n`); process.exit(1); }

const kp = await mnemonicToPrivateKey(MNEMONIC.trim().split(/\s+/));
const wallet = WalletContractV4.create({ workchain: 0, publicKey: kp.publicKey });
if (!wallet.address.equals(Address.parse(D.admin))) {
    console.error(`  \x1b[31m✗ This mnemonic is not the admin.\x1b[0m`);
    console.error(`      mnemonic -> ${wallet.address.toString()}`);
    console.error(`      admin    -> ${D.admin}\n`);
    process.exit(1);
}

// ── send ────────────────────────────────────────────────────────────────────
const w = client.open(wallet);
const before = await w.getSeqno();
console.log(`  sending SetNormalizationPolicy from ${wallet.address.toString()} …`);
await w.sendTransfer({
    secretKey: kp.secretKey,
    seqno: before,
    sendMode: SendMode.PAY_GAS_SEPARATELY,
    messages: [internal({
        to: registrar,
        value: '0.05',
        bounce: true,
        body: setNormalizationPolicyBody(want),
    })],
});

for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 1500));
    if (await w.getSeqno() > before) break;
}

// ── confirm on chain, not from the send ─────────────────────────────────────
let after = 0n;
for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 2000));
    try {
        const r = await client.runMethod(registrar, 'normalizationPolicy');
        after = r.stack.readBigNumber();
        if (after === want) break;
    } catch { /* node still catching up */ }
}

if (after === want) {
    console.log(`
  \x1b[32m✓ published.\x1b[0m  normalizationPolicy() = ${hex(after)}

  Next:
    npx tsx scripts/preflight-check.ts        # H-9 must now be GREEN, 33 checks
    npx tsx scripts/signer-request.ts 🚀🌙     # re-issue Block 1 with the real value

  Do NOT send LockNormalizationPolicy until preflight is green.
`);
} else {
    console.error(`
  \x1b[31m✗ chain still reads ${hex(after)}\x1b[0m
    A 466 here means policyHash was 0; anything else, check the admin wallet
    balance and the node log. Nothing was locked, so this is safe to retry.
`);
    process.exit(1);
}
