/**
 * which-wallet.ts — WHICH WALLET VERSION IS MY MNEMONIC, AND WHICH ONE HAS THE MONEY?
 *
 *   read -rs MNEMONIC && export MNEMONIC
 *   TON_ENDPOINT=https://toncenter.com/api/v2 npx tsx scripts/which-wallet.ts
 *
 * WHY THIS EXISTS
 *
 * `admin` is derived from (MNEMONIC, WALLET_VERSION) and is hashed into BOTH
 * genesis cells, so it is one of the 22 inputs that fix the collection address.
 * `scripts/mine-vanity-address.ts` and `scripts/deploy-localnet.ts` both default
 * to **v4**, while Tonkeeper and MyTonWallet have created **v5R1** by default for
 * some time. Same 24 words, different address, different collection.
 *
 * Mining as v4 when the funds are in v5 fails SAFELY — the deployer checks the
 * balance of the address it derived and dies — but the mined salt is dead and the
 * search has to be run again. Minutes to an hour, for a question answerable in
 * two seconds.
 *
 * So: run this first, see which row holds the balance, and pass that version to
 * BOTH scripts. Nothing is sent; this only reads.
 *
 * The mnemonic is read from the environment and never written anywhere.
 */
import { mnemonicToPrivateKey } from '@ton/crypto';
import { TonClient, WalletContractV4, WalletContractV5R1, WalletContractV3R2 } from '@ton/ton';
import { fromNano } from '@ton/core';

const MNEMONIC = process.env.MNEMONIC?.trim();
if (!MNEMONIC) {
    console.error('\n  MNEMONIC is required.\n'
        + '      read -rs MNEMONIC && export MNEMONIC\n'
        + '      npx tsx scripts/which-wallet.ts\n');
    process.exit(1);
}
const words = MNEMONIC.split(/\s+/);
if (words.length !== 24) {
    console.error(`\n  MNEMONIC has ${words.length} words, expected 24.\n`);
    process.exit(1);
}

const RAW = (process.env.TON_ENDPOINT ?? 'https://toncenter.com/api/v2').replace(/\/$/, '');
const client = new TonClient({ endpoint: `${RAW}/jsonRPC`, apiKey: process.env.TON_API_KEY });

const kp = await mnemonicToPrivateKey(words);
const eq = (a: any) => a.toString({ bounceable: false, urlSafe: true });

const candidates = [
    { version: 'v4',   w: WalletContractV4.create({ workchain: 0, publicKey: kp.publicKey }) },
    { version: 'v5',   w: WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey }) },
    { version: 'v3r2', w: WalletContractV3R2.create({ workchain: 0, publicKey: kp.publicKey }) },
];

// R31-W1. DERIVE AND PRINT BEFORE TOUCHING THE NETWORK.
//
// The first cut queried balances inside the print loop, so a slow or unauthenticated
// toncenter meant the operator sat looking at a blank terminal — measured at five
// minutes with no output and no way to tell whether it was working. The addresses
// are computed locally and instantly; the balance is a convenience on top. Print
// the thing that always works first, then try to enrich it, with a hard timeout so
// this can never hang again.
console.log('\n  Addresses this mnemonic produces (computed locally, no network):\n');
for (const c of candidates) console.log(`  ${c.version.padEnd(5)} ${eq(c.w.address)}`);
console.log('\n  ^ If you already know which address holds your funds, you have your answer.');
console.log('    Checking balances now (8s timeout each)...\n');

const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T> =>
    Promise.race([p, new Promise<T>((_, rej) =>
        setTimeout(() => rej(new Error(`timed out after ${ms / 1000}s`)), ms).unref())]);

let best: { version: string; bal: bigint } | null = null;
let queried = 0;
for (const c of candidates) {
    let bal = -1n;
    try { bal = await withTimeout(client.getBalance(c.w.address), 8000); } catch (e: any) {
        const why = e?.response?.status ? `HTTP ${e.response.status}` : e.message;
        console.log(`  ${c.version.padEnd(5)} balance unavailable — ${why}`);
        continue;
    }
    queried++;
    const note = bal > 0n ? '  <-- HAS FUNDS' : '';
    console.log(`  ${c.version.padEnd(5)} ${fromNano(bal)} TON${note}`);
    if (!best || bal > best.bal) best = { version: c.version, bal };
}

console.log('');
// A failed query is NOT the same answer as a zero balance, and conflating the two
// would send an operator to re-mine over a missing API key. Say which happened.
if (queried === 0) {
    console.log('  Could not reach the endpoint for ANY of them, so this says nothing about');
    console.log('  where your funds are. Set TON_API_KEY (free, from @tonapibot on Telegram)');
    console.log('  and re-run — or just compare the three addresses above against the one');
    console.log('  your wallet app shows. The version whose address matches is your answer.\n');
    process.exit(2);
}
if (!best || best.bal <= 0n) {
    console.log('  Every address queried came back empty. Either this is the wrong mnemonic,');
    console.log('  or the funds are in a version not listed here. Compare the addresses above');
    console.log('  against the one your wallet app shows before mining.\n');
    process.exit(1);
}
if (best.version === 'v4') {
    console.log('  -> v4 is the default. Pass nothing; both scripts already use it.\n');
} else if (best.version === 'v5') {
    console.log('  -> Pass WALLET_VERSION=v5 to BOTH mine-vanity-address.ts AND');
    console.log('     deploy-localnet.ts. The miner records it in deploy-config.json and the');
    console.log('     deployer re-derives from that file, so passing it once at mine time is');
    console.log('     what binds it — but pass it to both and let the digest check agree.\n');
} else {
    console.log(`  -> The funds are in ${best.version}, which the deploy scripts do NOT support`);
    console.log('     (they accept v4 and v5 only). Move the balance and the .ton NFT to a v4');
    console.log('     or v5 wallet before deploying.\n');
    process.exit(1);
}
