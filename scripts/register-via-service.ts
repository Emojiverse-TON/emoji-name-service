/**
 * register-via-service.ts — CLOSE GATE 0.3.
 *
 * =============================================================================
 * THE SEAM THIS EXISTS TO TEST
 * =============================================================================
 * `localnet-name.ts` signs in-process with SIGNER_SEED. That proves the chain
 * accepts the key. It does NOT prove the SERVICE works, because the signature
 * never leaves the process.
 *
 * This script never sees a seed. It asks the running signer over HTTP, takes
 * the hex signature out of the JSON, and spends it. Every encoding boundary a
 * real front end crosses — JSON, hex, address string round-trip — is crossed
 * here too.
 *
 * The proof is NOT the exit code. `Reveal` is a paid path: a wrong binding is
 * 402 with COMPUTE EXIT 0 and a refund. The proof is that an NFT item ACCOUNT
 * EXISTS at the derived address afterwards. That is the only thing this script
 * treats as success.
 *
 *   source ~/emj/localnet-env.sh
 *   npx tsx scripts/register-via-service.ts 🚀🌙
 */
import { Address, Cell, toNano } from '@ton/core';
import { TonClient, WalletContractV4, internal, SendMode } from '@ton/ton';
import { mnemonicToPrivateKey } from '@ton/crypto';
import { readFileSync, existsSync } from 'node:fs';
import {
    commitBody, commitmentHash, revealBody, regNameHash, uriSuffixCell,
} from '../wrappers/EmojiRegistrarV4';
import { itemAddress } from '../wrappers/EmojiNft';
import { normalizeEmojiName } from '../wrappers/normalization';

const SIGNER = process.env.SIGNER_URL ?? 'http://localhost:8787';
const DEP    = process.env.OUT ?? 'deploy-localnet.json';
const NAME   = process.argv[2] ?? '🚀🌙';
const YEARS  = Number(process.env.YEARS ?? 1);

if (!existsSync(DEP)) { console.error(`\n  ✗ ${DEP} not found\n`); process.exit(1); }
const D = JSON.parse(readFileSync(DEP, 'utf8'));
const MNEMONIC = process.env.MNEMONIC;
if (!MNEMONIC) { console.error('\n  ✗ set MNEMONIC (source ~/emj/localnet-env.sh)\n'); process.exit(1); }

const norm = normalizeEmojiName(NAME);
if (!norm.ok) { console.error(`\n  ✗ "${NAME}" — ${norm.reason}\n`); process.exit(1); }
const canonical = norm.canonical;

const client = new TonClient({
    endpoint: (process.env.TON_ENDPOINT ?? D.endpoint).replace(/\/$/, '') + '/jsonRPC',
});
const registrar  = Address.parse(D.registrar);
const collection = Address.parse(D.collection);

const kp = await mnemonicToPrivateKey(MNEMONIC.trim().split(/\s+/));
const wallet = client.open(WalletContractV4.create({ workchain: 0, publicKey: kp.publicKey }));
const me = wallet.address;

const send = async (to: Address, value: string, body: any) => {
    const seqno = await wallet.getSeqno();
    await wallet.sendTransfer({
        secretKey: kp.secretKey, seqno, sendMode: SendMode.PAY_GAS_SEPARATELY,
        messages: [internal({ to, value, bounce: true, body })],
    });
    for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 1500));
        if (await wallet.getSeqno() > seqno) return;
    }
    throw new Error('wallet seqno never advanced');
};

const nameHash = regNameHash(canonical);
const content  = uriSuffixCell(canonical);
// The item address derives from (itemCode, index, collection) — the same
// derivation preflight E-1 proves the chain agrees with.
const itemCode = Cell.fromBase64(readFileSync('build/emoji_nft_item.boc.b64', 'utf8').trim());
const item     = itemAddress(itemCode, nameHash, collection);

console.log(`
  name        ${canonical}   (${norm.emojiCount} emoji)
  registrar   ${registrar.toString()}
  buyer       ${me.toString()}
  item (derived)
              ${item.toString()}
`);

// ── 0 · the item must not exist yet, or this proves nothing ────────────────
const before = await client.getContractState(item);
if (before.state === 'active') {
    console.error(`  ✗ ${canonical} already has an item. Pick an unregistered name.\n`);
    process.exit(1);
}
console.log(`  item state before   ${before.state}\n`);

// ── 1 · commit ──────────────────────────────────────────────────────────────
const salt = BigInt('0x' + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex'));
console.log('  ── commit ──');
await send(registrar, '0.1', commitBody(commitmentHash(nameHash, salt, me)));
console.log('  ✓ committed');

const [delayS] = await (async () => {
    const r = await client.runMethod(registrar, 'commitTiming');
    return [r.stack.readNumber(), r.stack.readNumber()];
})();
console.log(`  waiting out commitMinDelay (${delayS}s) …`);
await new Promise(r => setTimeout(r, (delayS + 6) * 1000));

// ── 2 · the attestation, OVER HTTP. No seed in this process. ───────────────
console.log('\n  ── attestation, from the service ──');
const res = await fetch(`${SIGNER}/attest`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: NAME, boundSender: me.toString(), purpose: 1 }),
});
if (!res.ok) { console.error(`  ✗ signer ${res.status}: ${await res.text()}\n`); process.exit(1); }
const att = await res.json() as any;
console.log(`  canonical      ${att.canonical}`);
console.log(`  policyHash     ${att.policyHash}`);
console.log(`  boundSender    ${att.boundSender}`);
console.log(`  sigValidUntil  ${att.sigValidUntil}  (${att.sigValidUntil - Math.floor(Date.now()/1000)}s left)`);
console.log(`  signature      ${att.signature.slice(0, 32)}…`);

// cross-check the service against our own derivation before spending anything
if (att.canonical !== canonical) { console.error('\n  ✗ service canonical != ours\n'); process.exit(1); }
if (BigInt(att.nameHash) !== nameHash) { console.error('\n  ✗ service nameHash != ours\n'); process.exit(1); }
if (att.boundSender !== me.toString()) { console.error('\n  ✗ service bound a different payer\n'); process.exit(1); }

// ── 3 · reveal, spending the service's signature ───────────────────────────
const price = await (async () => {
    const r = await client.runMethod(registrar, 'priceRegister',
        [{ type: 'int', value: BigInt(norm.emojiCount) } as any,
         { type: 'int', value: BigInt(YEARS) } as any]);
    return r.stack.readBigNumber();
})();
const ops = await (async () => {
    const r = await client.runMethod(registrar, 'registerOpsBudget',
        [{ type: 'int', value: BigInt(Buffer.from(canonical, 'utf8').length) } as any]);
    return r.stack.readBigNumber();
})();
const value = price + ops + toNano('0.5');   // err high; overpayment is refunded
console.log(`\n  ── reveal ──`);
console.log(`  price ${Number(price)/1e9}  ops ${Number(ops)/1e9}  sending ${Number(value)/1e9} GRAM`);

await send(registrar, value.toString(), revealBody({
    nameHash, salt, emojiCount: norm.emojiCount, numYears: YEARS,
    sigValidUntil: att.sigValidUntil, newOwner: me, name: canonical,
    content, signature: Buffer.from(att.signature, 'hex'),
}));

// ── 4 · THE PROOF. Not the exit code — the account. ────────────────────────
console.log('\n  ── proof ──');
let state = 'uninit';
for (let i = 0; i < 20; i++) {
    await new Promise(r => setTimeout(r, 2000));
    state = (await client.getContractState(item)).state;
    if (state === 'active') break;
}
const owner = await (async () => {
    try {
        const r = await client.runMethod(registrar, 'ownerOf',
            [{ type: 'int', value: nameHash } as any]);
        return r.stack.readAddressOpt()?.toString() ?? null;
    } catch { return null; }
})();

console.log(`  item account   ${state}`);
console.log(`  registrar owner ${owner ?? 'null'}`);

if (state === 'active' && owner === me.toString()) {
    console.log(`
  \x1b[32m✓ GATE 0.3 CLOSED.\x1b[0m

  An NFT item exists at the derived address and the registry agrees on the
  owner. The signature that bought it came out of the signer service over
  HTTP — this process never held a seed.

  That is the whole of what "the production signer works" means, and it is
  now demonstrated rather than assumed.
`);
    process.exit(0);
}

console.error(`
  \x1b[31m✗ no item.\x1b[0m The reveal was refused and refunded — almost certainly
  402, which the compute phase reports as exit 0.

  Read the RejectedRefund reason off the node:
      docker compose -f ~/mylocalton/docker-compose.yaml logs --tail 200 genesis

  402 means a binding disagreed: boundSender, policyHash, purpose or registrar.
  Run scripts/check-signer.ts against this same attestation to find which.
`);
process.exit(1);
