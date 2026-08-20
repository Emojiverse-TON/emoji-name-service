/**
 * p2-rent-freeze.ts — P2 of the private-network methodology.
 *
 *   npx tsx scripts/p2-rent-freeze.ts --selftest         # model only, no node
 *   npx tsx scripts/p2-rent-freeze.ts                    # auto-picks a live account
 *   P2_ADDRESS=EQ… npx tsx scripts/p2-rent-freeze.ts     # measure a specific one
 *   P2_ADDRESS=EQ… P2_MINUTES=30 npx tsx scripts/p2-rent-freeze.ts
 *
 * THE QUESTION
 * ------------
 * Can an account pay its own storage for the whole term it promised, and what
 * actually happens when it cannot?
 *
 * WHY THE TEST SUITE CANNOT ANSWER IT
 * -----------------------------------
 * @ton/sandbox never charges storage. `bc.now += YEAR` is free. Every lifecycle
 * test in this repo is therefore economically silent, and no account has ever
 * been observed running out. 606 green tests say nothing here.
 *
 * WHAT WRITING THIS SCRIPT CHANGED
 * --------------------------------
 * Both ops-check.ts and rent-model.ts compare the item's 0.05 GRAM reserve
 * against ten years of rent and call it "would freeze" when rent exceeds the
 * reserve. That is WRONG, or at least imprecise, and the imprecision is
 * load-bearing. TON has THREE thresholds, not one:
 *
 *   1. BALANCE EXHAUSTED — balance hits zero. The account is NOT frozen. It keeps
 *      its state, keeps answering get methods, and accrues a storage DEBT.
 *      What it can no longer do is pay for processing its own messages.
 *
 *   2. FROZEN — accumulated debt exceeds `freeze_due_limit` (param 20/21). NOW
 *      the state is replaced by a hash: get methods fail, get_nft_data stops
 *      answering, and marketplaces see the NFT as gone.
 *
 *   3. DELETABLE — debt exceeds `delete_due_limit`. The account may be removed.
 *
 * On the localnet measured in P0 (`freeze_due_limit` 0.1 GRAM), an item holding
 * 0.05 GRAM has 0.15 GRAM of runway before freezing, not 0.05 — so the honest
 * figure is ~17 years on that schedule, not ~5.7. The 5.7 figure is when the
 * balance runs dry, which is a real event with real consequences but is NOT the
 * freeze. Both earlier scripts overstated the severity by conflating them.
 *
 * This script reads the live thresholds and reports all three dates separately.
 *
 * AND A SECOND CORRECTION, FROM THE FIRST LIVE RUN
 * -----------------------------------------------
 * The original version sampled the balance over wall-clock time and divided. That
 * cannot work, and the first real run proved it: the account sat at exactly
 * 0.013976907 GRAM across 1474 seconds — not one nanoton of movement — while the
 * script cheerfully reported a rent figure 1,290,939x the model, because an
 * unrelated transaction early in the window had moved 0.65 GRAM.
 *
 * TON CHARGES STORAGE LAZILY. The storage phase runs when a transaction TOUCHES
 * the account, not continuously. An idle account's balance does not decay; the
 * debt is computed and settled on next contact. So:
 *
 *   · polling an idle account measures NOTHING, forever;
 *   · polling a busy account measures its TRAFFIC, not its rent.
 *
 * The measurement has to come from a transaction's own storage phase, which is
 * where the node records the exact fee for the exact elapsed interval. This
 * version reads `storage_fee` out of transactions via getTransactions and pairs it
 * with the gap since the previous one — an actual observation instead of a
 * subtraction between two unrelated numbers.
 */
import { Cell } from '@ton/core';

const SELFTEST = process.argv.includes('--selftest');
const RAW = process.env.TON_ENDPOINT ?? 'http://localhost:8123/api/v2';
const BASE = RAW.replace(/\/(jsonRPC|jsonrpc)\/?$/, '').replace(/\/$/, '');
const API_KEY = process.env.TON_API_KEY;
let ADDRESS = process.env.P2_ADDRESS;
const MINUTES = Number(process.env.P2_MINUTES ?? 10);
const SAMPLES = Math.max(2, Number(process.env.P2_SAMPLES ?? 5));

const PS = 2 ** 16;
const YEAR = 31_536_000;
const line = (s = '') => console.log(s);
const gram = (n: number | bigint) => (Number(n) / 1e9).toFixed(9);

/** cells x cell_price + bits x bit_price, per 2^16 seconds */
const rentPerSec = (cells: number, bits: number, bitP: number, cellP: number) =>
    (cells * cellP + bits * bitP) / PS;

interface Thresholds { freezeDue: number; deleteDue: number }

/** The three dates, stated separately because conflating them overstates severity. */
function project(balance: number, rps: number, t: Thresholds) {
    const exhausted = rps > 0 ? balance / rps : Infinity;
    const frozen = rps > 0 ? (balance + t.freezeDue) / rps : Infinity;
    const deletable = rps > 0 ? (balance + t.deleteDue) / rps : Infinity;
    return { exhausted, frozen, deletable };
}

function report(label: string, balance: number, cells: number, bits: number,
                bitP: number, cellP: number, t: Thresholds) {
    const rps = rentPerSec(cells, bits, bitP, cellP);
    const p = project(balance, rps, t);
    line(`  ${label}`);
    line(`     state           : ${cells} cells, ${bits} bits`);
    line(`     balance         : ${gram(balance)} GRAM`);
    line(`     rent            : ${rps.toFixed(4)} nanoton/sec = ${gram(rps * YEAR)} GRAM/year`);
    line(`     balance dry at  : ${(p.exhausted / YEAR).toFixed(1)} years  ` +
         `(still answers get methods; cannot fund its own messages)`);
    line(`     FROZEN at       : ${(p.frozen / YEAR).toFixed(1)} years  ` +
         `<-- get methods STOP; the NFT looks gone`);
    line(`     deletable at    : ${(p.deletable / YEAR).toFixed(1)} years`);
    const verdict = p.frozen / YEAR < 10 ? 'FREEZES INSIDE A 10-YEAR TERM' : 'survives a 10-year term';
    line(`     verdict         : ${verdict}`);
    line();
    return p;
}

// ------------------------------------------------------------------ selftest
if (SELFTEST) {
    line('=========================================================');
    line(' P2 MODEL — the three thresholds, on both param-18 rows');
    line('=========================================================');
    line('  Item as measured by rent-model.ts: 22 cells, 7308 bits, 0.05 GRAM reserve.');
    line('  Thresholds from the P0 localnet reading: freeze 0.1, delete 1.0 GRAM.');
    line();
    const t: Thresholds = { freezeDue: 100_000_000, deleteDue: 1_000_000_000 };
    report('OLD schedule (bit 1, cell 500) — sandbox and your localnet',
           50_000_000, 22, 7308, 1, 500, t);
    report('CURRENT mainnet schedule (bit 0, cell 135)',
           50_000_000, 22, 7308, 0, 135, t);
    line('  READING');
    line('  On the old schedule the balance runs dry at ~5.7 years but the account');
    line('  does not FREEZE until ~17. ops-check.ts and rent-model.ts report the 5.7');
    line('  figure and label it "would freeze", which overstates it — the item keeps');
    line('  answering get methods well past that point.');
    line();
    line('  The 5.7-year event is still real and still matters: from then on the item');
    line('  cannot pay to process its own messages, so a transfer or ResyncOwner sent');
    line('  with minimal value may fail. It just is not invisibility.');
    line();
    line('  Nothing above is OBSERVED. Point this at a live account to measure it.');
    process.exit(0);
}

// ------------------------------------------------------------------ live
const headers = API_KEY ? { 'X-API-Key': API_KEY } : {};
const api = async (m: string, q = '') => {
    const r = await fetch(`${BASE}/${m}${q}`, { headers, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`${m} -> HTTP ${r.status}`);
    const j: any = await r.json();
    if (!j.ok) throw new Error(`${m} -> ${JSON.stringify(j).slice(0, 120)}`);
    return j.result;
};

function countCells(root: Cell) {
    const seen = new Set<string>();
    let cells = 0, bits = 0;
    const walk = (c: Cell) => {
        const k = c.hash().toString('hex');
        if (seen.has(k)) return;
        seen.add(k); cells++; bits += c.bits.length;
        c.refs.forEach(walk);
    };
    walk(root);
    return { cells, bits };
}

line('=========================================================');
line(' P2 — RENT, MEASURED');
line('=========================================================');
line(`  endpoint : ${BASE}`);

/** Find a live BASECHAIN account with real state, so P2 needs no argument.
 *
 *  Rent is a function of state size and config, not of the code — so any active
 *  account measures the MECHANISM correctly. Measuring one of our items is a
 *  separate step that needs the stack deployed (P6); this exists so the rent
 *  model can be validated before that. Basechain only, deliberately: the
 *  masterchain has its own price fields and the arithmetic here is basechain. */
async function pickAccount(): Promise<string | null> {
    try {
        const mc: any = await api('getMasterchainInfo');
        const seqno = mc?.last?.seqno;
        if (!seqno) return null;
        const sh: any = await api('shards', `?seqno=${seqno}`);
        const shards: any[] = sh?.shards ?? [];
        for (const s of shards.slice(0, 4)) {
            if (Number(s.workchain) !== 0) continue;
            for (let back = 0; back < 6; back++) {
                const n = Number(s.seqno) - back;
                if (n <= 0) break;
                let txs: any;
                try {
                    txs = await api('getBlockTransactions',
                        `?workchain=0&shard=${encodeURIComponent(s.shard)}&seqno=${n}`);
                } catch { continue; }
                for (const tx of (txs?.transactions ?? [])) {
                    const a = tx?.account;
                    if (typeof a !== 'string' || !a) continue;
                    try {
                        const info: any = await api('getAddressInformation',
                            `?address=${encodeURIComponent(a)}`);
                        if (info.state !== 'active') continue;
                        if (Number(info.balance) < 100_000_000) continue;   // needs runway
                        if (!info.data || String(info.data).length < 16) continue;
                        return a;
                    } catch { /* next */ }
                }
            }
        }
    } catch { /* fall through */ }
    return null;
}

if (!ADDRESS) {
    line('  no P2_ADDRESS given — looking for a live basechain account…');
    const found = await pickAccount();
    if (!found) {
        line();
        line('  Could not find one automatically. Pass an address explicitly:');
        line('      P2_ADDRESS=<EQ…> npx tsx scripts/p2-rent-freeze.ts');
        line();
        line('  Any active basechain account works. Your MyLocalTon faucet (port 88)');
        line('  or blockchain-explorer (8080) will show you one.');
        process.exit(2);
    }
    ADDRESS = found;
    line(`  picked: ${ADDRESS}`);
    line('  (any active account measures the rent MECHANISM; measuring one of OUR');
    line('   items needs the stack deployed first — see P6)');
}
line(`  address  : ${ADDRESS}`);
line(`  sampling : ${SAMPLES} samples over ${MINUTES} minutes`);
line();

// --- live config ---
let bitP = 1, cellP = 500;
let thresholds: Thresholds = { freezeDue: 100_000_000, deleteDue: 1_000_000_000 };
try {
    const p18: any = await api('getConfigParam', '?config_id=18');
    const cell = Cell.fromBase64(p18.config?.bytes ?? p18.bytes);
    const { Dictionary } = await import('@ton/core');
    const d = Dictionary.loadDirect(Dictionary.Keys.Uint(32), {
        serialize: () => { throw new Error('ro'); },
        parse: (s: any) => {
            s.loadUint(8);
            return { u: s.loadUint(32), bit: Number(s.loadUintBig(64)), cell: Number(s.loadUintBig(64)) };
        },
    } as any, cell);
    const now = Math.floor(Date.now() / 1000);
    const rows = [...d.values()].sort((a: any, b: any) => a.u - b.u).filter((r: any) => r.u <= now);
    const active: any = rows[rows.length - 1];
    if (active) { bitP = active.bit; cellP = active.cell; }
    line(`  param 18 active row : bit_price_ps ${bitP}, cell_price_ps ${cellP}`);
} catch (e: any) {
    line(`  param 18 unreadable (${String(e.message).slice(0, 50)}) — assuming bit 1 / cell 500`);
}
try {
    const p21: any = await api('getConfigParam', '?config_id=21');
    const s = Cell.fromBase64(p21.config?.bytes ?? p21.bytes).beginParse();
    let tag = s.loadUint(8);
    if (tag === 0xd1) { s.loadUintBig(64); s.loadUintBig(64); tag = s.loadUint(8); }
    s.loadUintBig(64); s.loadUintBig(64);                 // gas_price, gas_limit
    if (tag === 0xde) s.loadUintBig(64);                  // special_gas_limit
    s.loadUintBig(64); s.loadUintBig(64);                 // gas_credit, block_gas_limit
    thresholds = { freezeDue: Number(s.loadUintBig(64)), deleteDue: Number(s.loadUintBig(64)) };
    line(`  freeze_due_limit    : ${gram(thresholds.freezeDue)} GRAM`);
    line(`  delete_due_limit    : ${gram(thresholds.deleteDue)} GRAM`);
} catch (e: any) {
    line(`  param 21 unreadable (${String(e.message).slice(0, 50)}) — assuming 0.1 / 1.0 GRAM`);
}
line();

// --- account state ---
let cells = 0, bits = 0;
try {
    const info: any = await api('getAddressInformation', `?address=${encodeURIComponent(ADDRESS)}`);
    line(`  account state       : ${info.state}`);
    if (info.state === 'frozen') {
        line();
        line('  THIS ACCOUNT IS ALREADY FROZEN. That is the state P2 exists to observe.');
        line('  Check, in order, and write the answers into the incident runbook:');
        line('    · does an explorer show it as missing / broken?');
        line('    · do its get methods fail? (get_nft_data, get_name_record, get_tier)');
        line('    · does the REGISTRAR still report the correct owner?  (it should)');
        line('    · does the RESOLVER still resolve the name?           (it should)');
        line('    · send it 0.25 GRAM — does it revive and answer again?');
        line('  The asymmetry is the point: the NAME keeps working while its NFT does not.');
        process.exit(0);
    }
    for (const k of ['code', 'data'] as const) {
        const b64 = info[k];
        if (typeof b64 === 'string' && b64.length > 0) {
            const m = countCells(Cell.fromBase64(b64));
            cells += m.cells; bits += m.bits;
        }
    }
    line(`  measured state      : ${cells} cells, ${bits} bits`);
} catch (e: any) {
    line(`  could not read account state: ${e.message}`);
    process.exit(1);
}
line();

// --- read storage_fee out of the account's own transactions ---
//
// This is the ONLY sound way to measure rent. See the header: storage is charged
// lazily, in a transaction's storage phase, so the fee for a known elapsed
// interval is recorded there and nowhere else.
line('  READING storage_fee FROM TRANSACTIONS');
line('  (rent is charged when a tx touches the account, not continuously —');
line('   so this reads the fee the node actually charged, per elapsed interval)');
line();

interface Tx { utime: number; storageFee: number; lt: string }
let txs: Tx[] = [];
try {
    const raw: any[] = await api('getTransactions',
        `?address=${encodeURIComponent(ADDRESS)}&limit=40`);
    txs = raw.map((x: any) => ({
        utime: Number(x.utime),
        storageFee: Number(x.storage_fee ?? x.storageFee ?? 0),
        lt: String(x.transaction_id?.lt ?? x.lt ?? ''),
    })).filter((x) => Number.isFinite(x.utime) && x.utime > 0)
      .sort((a, b) => a.utime - b.utime);
} catch (e: any) {
    line(`  could not read transactions: ${e.message}`);
}

const modelRps = rentPerSec(cells, bits, bitP, cellP);

line('=========================================================');
line(' RESULT');
line('=========================================================');

if (txs.length < 2) {
    line(`  only ${txs.length} transaction(s) available — not enough to measure an interval.`);
    line();
    line('  Rent is only charged when the account is TOUCHED, so an idle account');
    line('  reveals nothing no matter how long you watch it. To force a measurement,');
    line('  send it two small messages a known time apart and re-run:');
    line();
    line('    (from the MyLocalTon faucet on port 88, or any funded wallet)');
    line('    send 0.01 GRAM  ->  wait 10+ minutes  ->  send 0.01 GRAM  ->  re-run');
    line();
    line(`  MODELLED rent : ${modelRps.toFixed(4)} nanoton/sec = ${gram(modelRps * YEAR)} GRAM/year`);
} else {
    line('  interval        storage_fee        implied nanoton/sec   vs model');
    const ratios: number[] = [];
    for (let i = 1; i < txs.length; i++) {
        const dt = txs[i].utime - txs[i - 1].utime;
        const fee = txs[i].storageFee;
        if (dt <= 0) continue;
        const rps = fee / dt;
        const ratio = modelRps > 0 ? rps / modelRps : 0;
        if (fee > 0) ratios.push(ratio);
        line(`  ${String(dt).padStart(8)}s  ${String(fee).padStart(14)}  ` +
             `${rps.toFixed(4).padStart(18)}   ${ratio ? ratio.toFixed(2) + 'x' : '-'}`);
    }
    line();
    line(`  MODELLED rent : ${modelRps.toFixed(4)} nanoton/sec = ${gram(modelRps * YEAR)} GRAM/year`);
    if (ratios.length === 0) {
        line();
        line('  Every storage_fee is 0. Two possible reasons, both worth knowing:');
        line('   · the transactions are close enough together that the fee rounds to zero');
        line('   · this network is not charging basechain storage at all');
        line('  Widen the interval (10+ minutes between two touches) to distinguish them.');
    } else {
        const med = ratios.sort((a, b) => a - b)[Math.floor(ratios.length / 2)];
        line(`  median observed/modelled : ${med.toFixed(2)}x` +
             (Math.abs(med - 1) < 0.25 ? '   MODEL CONFIRMED'
                                       : '   <-- DIVERGES; investigate before trusting any GRAM figure'));
    }
}
line();
const nowBal = Number(await api('getAddressBalance', `?address=${encodeURIComponent(ADDRESS)}`));
report('PROJECTION from the measured state', nowBal, cells, bits, bitP, cellP, thresholds);

line('  TO OBSERVE THE FREEZE ITSELF');
line('  Waiting is not practical even on a compressed schedule. Two options:');
line('   a) MyLocalTon ships a `time-machine` container (port 8083). Advance chain');
line('      time well past the projected freeze date, then re-run this script — it');
line('      detects the frozen state and prints the checklist.');
line('   b) Deploy an account with a deliberately tiny balance so the debt crosses');
line('      freeze_due_limit in minutes rather than years.');
line();
line('  Either way, the thing to record is not the date — it is WHAT BREAKS and in');
line('  what order, and whether a 0.25 GRAM top-up brings it back.');
