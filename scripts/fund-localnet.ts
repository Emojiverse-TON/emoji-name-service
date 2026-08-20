/**
 * fund-localnet.ts — FUND A LOCALNET ADDRESS FROM MyLocalTon'S PRE-LOADED FAUCET WALLET.
 *
 *   TON_ENDPOINT=http://127.0.0.1:8123/api/v2 \
 *   npx tsx scripts/fund-localnet.ts UQ...address 500
 *
 * The web faucet on :88 dispenses FAUCET_SINGLE_GIVEAWAY (default 10 grams) and
 * rate-limits per session for 24h, which is not enough to rehearse an auction —
 * MIN_AUCTION_START_BID alone is 150 GRAM. This talks to a faucet wallet the
 * compose stack pre-loads with ~1,000,000 grams instead.
 *
 * WHICH FAUCET, AND WHY IT MATTERS
 * --------------------------------
 * mylocalton-docker publishes four predefined faucet wallets, two on each chain.
 * MEASURED on a running stack, only the MASTERCHAIN pair is actually funded at
 * genesis — both basechain wallets sit at exactly 0:
 *
 *   -1:22f53b7d…  993,967.269 TON   <- default here
 *   -1:5ee77ced…  994,885.151 TON   (Highload V2, different contract)
 *    0:1da77f02…            0
 *    0:d07625ea…            0
 *
 * So this sends masterchain -> basechain, which is an ordinary TON transfer; the
 * only difference is a higher forward fee, irrelevant at these amounts. Override
 * with FAUCET=basechain if a future image funds the basechain pair instead.
 *
 * LOCALNET ONLY. The keys below are published in mylocalton-docker's README, so
 * they are public by construction and worthless anywhere else. Never point this
 * at testnet or mainnet.
 *
 * Send to the NON-BOUNCEABLE (UQ…) form of an address whose wallet has not been
 * deployed yet. A send to the EQ form of a non-existent account bounces back on a
 * real node — the sandbox never shows you this, and it is the single most common
 * way a localnet rehearsal appears to "lose" its funding.
 */
import { Address, internal, toNano, fromNano, SendMode } from '@ton/core';
import { TonClient, WalletContractV3R2 } from '@ton/ton';
import { mnemonicToPrivateKey } from '@ton/crypto';

// mylocalton-docker predefined wallets. Both V3R2, walletId 42.
const FAUCETS = {
    masterchain: {
        workchain: -1,
        expected: '-1:22f53b7d9aba2cef44755f7078b01614cd4dde2388a1729c2c386cf8f9898afe',
        mnemonic: 'viable model canvas decade neck soap turtle asthma bench crouch bicycle grief '
                + 'history envelope valid intact invest like offer urban adjust popular draft coral',
    },
    basechain: {
        workchain: 0,
        expected: '0:1da77f0269bbbb76c862ea424b257df63bd1acb0d4eb681b68c9aadfbf553b93',
        mnemonic: 'again tired walnut legal case simple gate deer huge version enable special '
                + 'metal collect hurdle merit between salmon elbow pattern initial receive total slender',
    },
} as const;
const WALLET_ID = 42;

const RAW = process.env.TON_ENDPOINT ?? 'http://localhost:8123/api/v2';
const BASE = RAW.replace(/\/jsonRPC\/?$/, '').replace(/\/$/, '');
const WHICH = (process.env.FAUCET ?? 'masterchain') as keyof typeof FAUCETS;

const [dest, amountArg] = process.argv.slice(2);
const die = (m: string) => { console.error(`  x ${m}`); process.exit(1); };

if (!FAUCETS[WHICH]) die(`FAUCET must be 'masterchain' or 'basechain', got '${WHICH}'`);
if (!dest) die('usage: npx tsx scripts/fund-localnet.ts <UQ…address> [amount, default 500]');
const AMOUNT = amountArg ?? '500';

let to: Address;
try { to = Address.parse(dest); } catch { die(`cannot parse address: ${dest}`); process.exit(1); }

const client = new TonClient({ endpoint: `${BASE}/jsonRPC`, apiKey: process.env.TON_API_KEY });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

(async () => {
    const f = FAUCETS[WHICH];
    const kp = await mnemonicToPrivateKey(f.mnemonic.split(/\s+/));
    const faucet = WalletContractV3R2.create({
        workchain: f.workchain, publicKey: kp.publicKey, walletId: WALLET_ID,
    });

    console.log('  endpoint  ', BASE);
    console.log('  faucet    ', faucet.address.toRawString(), `(${WHICH})`);

    if (faucet.address.toRawString() !== f.expected) {
        die(`faucet derived as ${faucet.address.toRawString()}\n`
          + `    expected ${f.expected}\n`
          + `    The stack's predefined wallets have changed — re-read its README.`);
    }

    const opened = client.open(faucet);
    const bal = await opened.getBalance();
    console.log('  balance   ', fromNano(bal), 'TON');
    if (bal < toNano(AMOUNT)) {
        die(`faucet holds ${fromNano(bal)}, cannot send ${AMOUNT}.\n`
          + `    Try the other chain:  FAUCET=${WHICH === 'masterchain' ? 'basechain' : 'masterchain'} …`);
    }

    const before = await client.getBalance(to);
    console.log('  target    ', to.toString({ bounceable: false }), `(${fromNano(before)} TON)`);
    console.log('  sending   ', AMOUNT, 'TON …');

    const seqno = await opened.getSeqno();
    await opened.sendTransfer({
        seqno,
        secretKey: kp.secretKey,
        sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
        messages: [internal({
            to,
            value: toNano(AMOUNT),
            bounce: false,          // the target wallet may not be deployed yet
            body: 'localnet funding',
        })],
    });

    // Real node, real seqno, cross-chain hop — poll rather than assume.
    for (let i = 0; i < 40; i++) {
        await sleep(1500);
        if (await opened.getSeqno() > seqno) break;
    }
    for (let i = 0; i < 60; i++) {
        const now = await client.getBalance(to);
        if (now > before) {
            console.log('  target    ', fromNano(now), 'TON  <- funded');
            return;
        }
        await sleep(1500);
    }
    die('the transfer did not land within 90s. Check `docker ps` and that blocks are advancing.');
})().catch(e => die(e?.message ?? String(e)));
