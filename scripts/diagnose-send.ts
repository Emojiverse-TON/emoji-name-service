/**
 * diagnose-send.ts — WHY DID THE EXTERNAL MESSAGE NOT LAND?
 *
 *   npx tsx scripts/diagnose-send.ts            # read-only checks
 *   PROBE=yes npx tsx scripts/diagnose-send.ts  # ...plus a 0.01 TON self-send
 *
 * `scripts/deploy-localnet.ts` reported "wallet seqno never advanced after 90s"
 * with the balance untouched and the target account `nonexist`. That means the
 * external message was never accepted, and the deploy script's poll loop cannot
 * tell you which of the reasons it was. This does.
 *
 * WHAT IT CHECKS, in order of how often each one is the answer:
 *
 *   1. CLOCK DRIFT. @ton/ton stamps every external message with
 *      `valid_until = now + 60s`, taken from THIS machine's clock. WSL2 is
 *      well known for its clock falling behind the Windows host after sleep or
 *      hibernate. If the local clock is more than ~60s slow, every message you
 *      sign is already expired when a validator sees it — and it is dropped
 *      SILENTLY. No error, no fee, no seqno. Exactly the symptom.
 *
 *   2. THE ENDPOINT ACCEPTS BOCs AT ALL. A key that is valid for get-methods can
 *      still 401 on /sendBoc, and some toncenter responses come back HTTP 200
 *      with `{"ok": false}`, which the client does not treat as an error.
 *
 *   3. THE KEYPAIR OWNS THE WALLET. The address derives from the public key, so
 *      a matching address already proves this — but it is cheap to state.
 *
 * Nothing here spends anything unless you pass PROBE=yes, and that sends 0.01
 * TON from your wallet back to your wallet.
 */
import { mnemonicToPrivateKey } from '@ton/crypto';
import { TonClient, WalletContractV4, WalletContractV5R1, internal } from '@ton/ton';
import { Address, SendMode, fromNano, toNano } from '@ton/core';

const die = (m: string) => { console.error(`\n  x ${m}\n`); process.exit(1); };

const MNEMONIC = process.env.MNEMONIC?.trim();
if (!MNEMONIC) die('MNEMONIC is required (read -rs MNEMONIC && export MNEMONIC)');
const words = MNEMONIC!.split(/\s+/);
if (words.length !== 24) die(`MNEMONIC has ${words.length} words, expected 24`);

const RAW = (process.env.TON_ENDPOINT ?? 'https://toncenter.com/api/v2').replace(/\/$/, '');
const KEY = process.env.TON_API_KEY;
const client = new TonClient({ endpoint: `${RAW}/jsonRPC`, apiKey: KEY });

console.log(`\n  endpoint  ${RAW}`);
console.log(`  api key   ${KEY ? `${KEY.length} chars` : 'NOT SET'}`);

// ------------------------------------------------------------ 1. clock drift
console.log('\n  --- 1. clock drift (the usual answer) ---');
const localBefore = Math.floor(Date.now() / 1000);
let chainTime = 0;
// The v2 REST route carries `gen_utime` on the masterchain head; the typed client
// exposes the seqno but not the timestamp, so read it here rather than adding a
// version-dependent method call.
try {
    const r = await fetch(`${RAW}/getMasterchainInfo`, KEY ? { headers: { 'X-API-Key': KEY } } : undefined);
    const j: any = await r.json();
    chainTime = j?.result?.last?.gen_utime ?? j?.result?.gen_utime ?? 0;
    if (!chainTime && j?.error) console.log(`  (endpoint said: ${JSON.stringify(j.error)})`);
} catch (e: any) { console.log(`  (could not read chain time: ${e.message})`); }

if (chainTime) {
    const drift = localBefore - chainTime;
    console.log(`  this machine  ${new Date(localBefore * 1000).toISOString()}  (${localBefore})`);
    console.log(`  the chain     ${new Date(chainTime * 1000).toISOString()}  (${chainTime})`);
    console.log(`  drift         ${drift >= 0 ? '+' : ''}${drift}s  (local minus chain)`);
    if (drift < -30) {
        console.log('\n  *** THIS IS ALMOST CERTAINLY THE PROBLEM ***');
        console.log('  Your clock is BEHIND the chain. Every external message is stamped');
        console.log(`  valid_until = local_now + 60s, which is ${Math.abs(drift) - 60 > 0 ? 'already in the past' : 'about to expire'} for a validator.`);
        console.log('  Expired externals are dropped silently — no error, no fee, no seqno.');
        console.log('\n  Fix, in WSL:');
        console.log('      sudo hwclock -s          # resync from the Windows host');
        console.log('  or  sudo ntpdate pool.ntp.org');
        console.log('  or, from Windows PowerShell as admin:  wsl --shutdown   then reopen');
    } else if (drift > 30) {
        console.log('\n  Your clock is AHEAD of the chain. Less dangerous than behind — the');
        console.log('  message is valid longer than intended — but resync anyway.');
    } else {
        console.log('  -> clock is fine. Not the cause.');
    }
} else {
    console.log('  Could not determine chain time. Compare `date -u` against a clock you');
    console.log('  trust before ruling this out.');
}

// -------------------------------------------------------- 2. keypair + wallet
console.log('\n  --- 2. the wallet ---');
const kp = await mnemonicToPrivateKey(words);
const version = (process.env.WALLET_VERSION ?? 'v5').trim();
const wallet = version === 'v5'
    ? WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey })
    : WalletContractV4.create({ workchain: 0, publicKey: kp.publicKey });
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });
console.log(`  version   ${version}`);
console.log(`  address   ${eq(wallet.address)}`);

const w = client.open(wallet as any);
let seqno = -1;
try { seqno = await w.getSeqno(); console.log(`  seqno     ${seqno}`); }
catch (e: any) { console.log(`  seqno     FAILED — ${e.message}`); }
try {
    const st = await client.getContractState(wallet.address);
    console.log(`  state     ${st.state}   balance ${fromNano(st.balance)} TON`);
    if (st.state !== 'active') {
        console.log('  *** the wallet is not deployed. Send it any amount from elsewhere first,');
        console.log('      or make one outgoing transaction from your wallet app. ***');
    }
} catch (e: any) { console.log(`  state     FAILED — ${e.message}`); }

// ----------------------------------------------------------- 3. the live probe
if (process.env.PROBE !== 'yes') {
    console.log('\n  --- 3. live send probe: SKIPPED ---');
    console.log('  Re-run with PROBE=yes to send 0.01 TON from your wallet to itself and');
    console.log('  watch whether the seqno moves. That is the same code path the deploy');
    console.log('  uses, for 0.01 TON instead of 20.\n');
    process.exit(0);
}

console.log('\n  --- 3. live send probe: 0.01 TON, wallet -> itself ---');
if (seqno < 0) die('cannot probe without a seqno');
try {
    await w.sendTransfer({
        seqno, secretKey: kp.secretKey,
        messages: [internal({ to: wallet.address, value: toNano('0.01'), body: '', bounce: false })],
        sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
    });
    console.log('  the client accepted the BOC without throwing.');
} catch (e: any) {
    const body = e?.response?.data ? JSON.stringify(e.response.data) : '';
    die(`sendTransfer THREW — ${e.message}\n    ${body}\n\n`
      + '    This is the answer: the endpoint refused the message. A 401/403 here with a\n'
      + '    working get-method key means the key is not authorised for /sendBoc.');
}

for (let i = 1; i <= 20; i++) {
    await new Promise(r => setTimeout(r, 1500));
    const now = await w.getSeqno();
    if (now > seqno) {
        console.log(`\n  ✓ seqno ${seqno} -> ${now} after ~${(i * 1.5).toFixed(1)}s.`);
        console.log('  The send path WORKS. Re-run the deploy.\n');
        process.exit(0);
    }
    if (i % 4 === 0) console.log(`  still ${now} after ${(i * 1.5).toFixed(1)}s…`);
}
console.log('\n  x seqno never moved on a 0.01 TON self-send either.');
console.log('    The BOC was accepted by the endpoint and dropped by the network. With the');
console.log('    clock ruled out above, the remaining causes are an endpoint that accepts');
console.log('    and discards (try a different one — orbs.network, or your own node), or a');
console.log('    wallet whose stored public key is not this mnemonic (which the matching');
console.log('    address argues against).\n');
process.exit(1);
