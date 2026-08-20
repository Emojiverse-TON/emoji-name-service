/**
 * net-config.ts — P0 of the private-network methodology.
 *
 * Read the config params that PRICE everything off a live network, DECODE them,
 * and compare against what the test suite assumes.
 *
 *   TON_ENDPOINT=http://localhost:8123/api/v2 npx tsx scripts/net-config.ts
 *   TON_ENDPOINT=https://toncenter.com/api/v2 TON_API_KEY=... npx tsx scripts/net-config.ts
 *   npx tsx scripts/net-config.ts --selftest    # prove the decoders, no node needed
 *
 * Point TON_ENDPOINT at the API BASE (…/api/v2). A trailing /jsonRPC is accepted
 * and stripped.
 *
 * WHY THIS IS THE FIRST THING YOU RUN
 * -----------------------------------
 * Every GRAM figure this repository produces — gas benchmarks, rent projections,
 * the ops budget, the trapped-resolver-capital table in V7_FINDINGS.md — is
 * account state multiplied by a price table. The tests get that table from
 * @ton/sandbox, which carries a snapshot. Your network has its own, and mainnet's
 * has already moved once:
 *
 *   param 18, row utime_since=0            bit 1, cell 500
 *   param 18, row utime_since=1777500000   bit 0, cell 135   (live since 2026-04-29)
 *
 * Under the first row a 0.05 GRAM item reserve buys 5.7 years and the NFT layer
 * has a real defect. Under the second it buys 35 years and there is nothing
 * wrong. Record the table before trusting any number.
 *
 * IMPLEMENTATION NOTE
 * -------------------
 * This talks to the toncenter v2 REST endpoint `getConfigParam` with plain fetch
 * rather than going through TonClient's helper. The helper's method name has
 * moved across client versions, and probing for it silently reported every param
 * as "unreadable" against a perfectly healthy node — which is a worse failure
 * than an error, because it looks like the network's fault.
 */
import { Cell, Dictionary, Slice } from '@ton/core';

const RAW = process.env.TON_ENDPOINT ?? 'http://localhost:8123/api/v2';
const BASE = RAW.replace(/\/(jsonRPC|jsonrpc)\/?$/, '').replace(/\/$/, '');
const API_KEY = process.env.TON_API_KEY;
const SELFTEST = process.argv.includes('--selftest');

// ---------------------------------------------------------------- decoders

/** ConfigParam 18 = Hashmap 32 StoragePrices
 *  _#cc utime_since:uint32 bit_price_ps:uint64 cell_price_ps:uint64
 *       mc_bit_price_ps:uint64 mc_cell_price_ps:uint64 */
interface StorageRow {
    utimeSince: number; bitPricePs: bigint; cellPricePs: bigint;
    mcBitPricePs: bigint; mcCellPricePs: bigint;
}
function decodeP18(root: Cell): StorageRow[] {
    const d = Dictionary.loadDirect(Dictionary.Keys.Uint(32), {
        serialize: () => { throw new Error('read-only'); },
        parse: (s: Slice): StorageRow => {
            const tag = s.loadUint(8);              // 0xcc
            if (tag !== 0xcc) throw new Error(`unexpected StoragePrices tag 0x${tag.toString(16)}`);
            return {
                utimeSince: s.loadUint(32),
                bitPricePs: s.loadUintBig(64),
                cellPricePs: s.loadUintBig(64),
                mcBitPricePs: s.loadUintBig(64),
                mcCellPricePs: s.loadUintBig(64),
            };
        },
    }, root);
    return [...d.values()].sort((a, b) => a.utimeSince - b.utimeSince);
}

/** gas_prices_ext#de gas_price:uint64 gas_limit:uint64 special_gas_limit:uint64
 *      gas_credit:uint64 block_gas_limit:uint64 freeze_due_limit:uint64
 *      delete_due_limit:uint64
 *  gas_prices#dd is the same without special_gas_limit.
 *  A 0xd1 flat-prefix wrapper may precede either. */
function decodeGas(root: Cell) {
    let s = root.beginParse();
    let flat: { flatGasLimit: bigint; flatGasPrice: bigint } | null = null;
    let tag = s.loadUint(8);
    if (tag === 0xd1) {
        flat = { flatGasLimit: s.loadUintBig(64), flatGasPrice: s.loadUintBig(64) };
        tag = s.loadUint(8);
    }
    const gasPrice = s.loadUintBig(64);
    const gasLimit = s.loadUintBig(64);
    const specialGasLimit = tag === 0xde ? s.loadUintBig(64) : null;
    const gasCredit = s.loadUintBig(64);
    const blockGasLimit = s.loadUintBig(64);
    const freezeDueLimit = s.loadUintBig(64);
    const deleteDueLimit = s.loadUintBig(64);
    return { flat, gasPrice, gasLimit, specialGasLimit, gasCredit, blockGasLimit, freezeDueLimit, deleteDueLimit };
}

/** msg_forward_prices#ea lump_price:uint64 bit_price:uint64 cell_price:uint64
 *      ihr_price_factor:uint32 first_frac:uint16 next_frac:uint16 */
function decodeFwd(root: Cell) {
    const s = root.beginParse();
    const tag = s.loadUint(8);
    if (tag !== 0xea) throw new Error(`unexpected MsgForwardPrices tag 0x${tag.toString(16)}`);
    return {
        lumpPrice: s.loadUintBig(64),
        bitPrice: s.loadUintBig(64),
        cellPrice: s.loadUintBig(64),
        ihrPriceFactor: s.loadUint(32),
        firstFrac: s.loadUint(16),
        nextFrac: s.loadUint(16),
    };
}

/** size_limits_config#01 … / size_limits_config_v2#02 … max_acc_state_cells */
interface SizeLimits {
    tag: number;
    maxMsgBits: number; maxMsgCells: number; maxLibraryCells: number;
    maxVmDataDepth: number; maxExtMsgSize: number; maxExtMsgDepth: number;
    maxAccStateCells?: number; maxAccStateBits?: number;
}
function decodeP43(root: Cell): SizeLimits {
    const s = root.beginParse();
    const tag = s.loadUint(8);
    const o: SizeLimits = {
        tag,
        maxMsgBits: s.loadUint(32),
        maxMsgCells: s.loadUint(32),
        maxLibraryCells: s.loadUint(32),
        maxVmDataDepth: s.loadUint(16),
        maxExtMsgSize: s.loadUint(32),
        maxExtMsgDepth: s.loadUint(16),
    };
    if (tag >= 0x02 && s.remainingBits >= 64) {
        o.maxAccStateCells = s.loadUint(32);
        o.maxAccStateBits = s.loadUint(32);
    }
    return o;
}

// ---------------------------------------------------------------- self-test

if (SELFTEST) {
    const { beginCell } = await import('@ton/core');
    // StoragePrices sits INLINE in the dict leaf, so the self-test has to build
    // it that way — a ref-valued dict decodes fine and would prove nothing about
    // the real layout.
    type Row = { u: number; bit: number; cell: number };
    const inlineRow = {
        serialize: (v: Row, b: any) => {
            b.storeUint(0xcc, 8).storeUint(v.u, 32)
             .storeUint(v.bit, 64).storeUint(v.cell, 64)
             .storeUint(1000, 64).storeUint(500000, 64);
        },
        parse: (): Row => { throw new Error('write-only'); },
    };
    const d = Dictionary.empty<number, Row>(Dictionary.Keys.Uint(32), inlineRow as any);
    d.set(0, { u: 0, bit: 1, cell: 500 });
    d.set(1777500000, { u: 1777500000, bit: 0, cell: 135 });
    const p18 = beginCell().storeDictDirect(d).endCell();
    const rows = decodeP18(p18);
    console.log('param 18 decode:', rows.map(r =>
        `utime ${r.utimeSince} bit ${r.bitPricePs} cell ${r.cellPricePs}`).join(' | '));
    if (rows.length !== 2 || rows[1].cellPricePs !== 135n) throw new Error('P18 SELFTEST FAILED');

    const gas = beginCell().storeUint(0xde, 8)
        .storeUint(26214400, 64).storeUint(1000000, 64).storeUint(100000000, 64)
        .storeUint(10000, 64).storeUint(10000000, 64)
        .storeUint(100000000, 64).storeUint(1000000000, 64).endCell();
    const g = decodeGas(gas);
    console.log('param 21 decode: gas_price', g.gasPrice.toString(), 'block_gas_limit', g.blockGasLimit.toString());
    if (g.gasPrice !== 26214400n) throw new Error('GAS SELFTEST FAILED');

    const fwd = beginCell().storeUint(0xea, 8)
        .storeUint(400000, 64).storeUint(26214400, 64).storeUint(2621440000, 64)
        .storeUint(98304, 32).storeUint(21845, 16).storeUint(21845, 16).endCell();
    const f = decodeFwd(fwd);
    console.log('param 25 decode: lump', f.lumpPrice.toString(), 'bit', f.bitPrice.toString());
    if (f.lumpPrice !== 400000n) throw new Error('FWD SELFTEST FAILED');

    const sz = beginCell().storeUint(0x02, 8)
        .storeUint(1 << 21, 32).storeUint(1 << 13, 32).storeUint(1000, 32)
        .storeUint(512, 16).storeUint(65535, 32).storeUint(512, 16)
        .storeUint(65536, 32).storeUint(1 << 20, 32).endCell();
    const z = decodeP43(sz);
    console.log('param 43 decode: max_acc_state_cells', z.maxAccStateCells);
    if (z.maxAccStateCells !== 65536) throw new Error('P43 SELFTEST FAILED');

    console.log('\nALL DECODERS PASS.');
    process.exit(0);
}

// ---------------------------------------------------------------- fetch

async function getParam(id: number): Promise<Cell | null> {
    const url = `${BASE}/getConfigParam?config_id=${id}`;
    try {
        const r = await fetch(url, {
            headers: API_KEY ? { 'X-API-Key': API_KEY } : {},
            signal: AbortSignal.timeout(20000),
        });
        if (!r.ok) return null;
        const j: any = await r.json();
        const b64 = j?.result?.config?.bytes ?? j?.result?.bytes ?? j?.result?.config;
        if (typeof b64 !== 'string') return null;
        return Cell.fromBase64(b64);
    } catch {
        return null;
    }
}

/** ITEM_MIN_STORAGE is 0.05 GRAM; a deployed item is ~22 cells / ~7308 bits
 *  (measured by scripts/rent-model.ts). */
const ITEM_CELLS = 22, ITEM_BITS = 7308, RESERVE = 50_000_000, TEN_Y = 315_360_000;
const itemYears = (bit: number, cell: number) =>
    RESERVE / ((ITEM_CELLS * cell + ITEM_BITS * bit) / 65536) / 31_536_000;
/** cell price at which the reserve stops covering ten years (bit_price 0) */
const DANGER_CELL = Math.floor(((RESERVE / TEN_Y) * 65536) / ITEM_CELLS);

console.log(`endpoint: ${BASE}`);
try {
    const r = await fetch(`${BASE}/getMasterchainInfo`, {
        headers: API_KEY ? { 'X-API-Key': API_KEY } : {},
        signal: AbortSignal.timeout(15000),
    });
    const j: any = await r.json();
    console.log(`masterchain seqno: ${j?.result?.last?.seqno ?? '?'}\n`);
} catch (e: any) {
    console.error(`Could not reach the node: ${e.message}`);
    console.error(`Check TON_ENDPOINT points at the API BASE, e.g. http://localhost:8123/api/v2`);
    process.exit(1);
}

let sawAny = false;

// ---- 18 ----
console.log('=== param 18 — STORAGE PRICES ===');
const p18 = await getParam(18);
let liveBit: number | null = null, liveCell: number | null = null;
if (!p18) {
    console.log('  could not read. Fallback: lite-client -C <cfg> -c "getconfig 18"');
} else {
    sawAny = true;
    try {
        const rows = decodeP18(p18);
        const now = Math.floor(Number(process.env.NOW_OVERRIDE ?? Date.now() / 1000));
        console.log('  utime_since   bit_price_ps   cell_price_ps   mc_bit   mc_cell');
        for (const r of rows) {
            const active = rows.filter(x => x.utimeSince <= now).slice(-1)[0] === r;
            console.log(`  ${String(r.utimeSince).padStart(11)} ${String(r.bitPricePs).padStart(14)} ` +
                        `${String(r.cellPricePs).padStart(15)} ${String(r.mcBitPricePs).padStart(8)} ` +
                        `${String(r.mcCellPricePs).padStart(9)}` + (active ? '   <== ACTIVE NOW' : ''));
            if (active) { liveBit = Number(r.bitPricePs); liveCell = Number(r.cellPricePs); }
        }
    } catch (e: any) {
        console.log(`  decode failed (${e.message}); raw: ${p18.toBoc().toString('base64').slice(0, 64)}…`);
    }
}
console.log();
console.log(`  TEST SUITE assumes: bit_price_ps 1, cell_price_ps 500`);
console.log('  (a snapshot carried by @ton/sandbox; NOT a fact about any live network)');
console.log();
console.log('  ITEM RENT SENSITIVITY — the reserve is 0.05 GRAM, fixed, no SETCODE:');
const probes: [number, number, string][] = [
    [1, 500, 'sandbox / pre-2026-04-29'],
    [0, 135, 'mainnet since 2026-04-29'],
    [0, DANGER_CELL, 'the break-even point'],
];
if (liveCell !== null) probes.push([liveBit!, liveCell, 'THIS NETWORK']);
for (const [bit, cell, label] of probes) {
    const y = itemYears(bit, cell);
    console.log(`    bit ${bit}, cell ${String(cell).padStart(4)}  ->  ${y.toFixed(1).padStart(6)} years   ${label}` +
                (y < 10 ? '   <-- WOULD FREEZE' : ''));
}
console.log();
console.log(`  TRIGGER TO CARE: cell_price_ps above ~${DANGER_CELL} (with bit_price_ps 0).`);
console.log('  Add param 18 to the monitoring list — it is governance-settable, it has');
console.log('  already moved once, and ITEM_MIN_STORAGE cannot be raised afterwards.');

// ---- 20 / 21 ----
console.log();
console.log('=== params 20 / 21 — GAS PRICES ===');
for (const [id, what] of [[20, 'masterchain'], [21, 'basechain']] as [number, string][]) {
    const p = await getParam(id);
    if (!p) { console.log(`  param ${id} (${what}): unreadable`); continue; }
    sawAny = true;
    try {
        const g = decodeGas(p);
        console.log(`  param ${id} (${what}):`);
        console.log(`     gas_price        ${g.gasPrice}  (nanoton per 2^16 gas units)`);
        console.log(`     gas_limit        ${g.gasLimit}`);
        if (g.specialGasLimit !== null) console.log(`     special_gas_limit ${g.specialGasLimit}`);
        console.log(`     block_gas_limit  ${g.blockGasLimit}`);
        console.log(`     freeze_due_limit ${g.freezeDueLimit}`);
        console.log(`     delete_due_limit ${g.deleteDueLimit}`);
        if (id === 21) {
            const perUnit = Number(g.gasPrice) / 65536;
            console.log(`     -> ~${perUnit.toFixed(1)} nanoton per gas unit`);
            console.log(`     A 52k-gas Reveal costs ~${((52000 * perUnit) / 1e9).toFixed(6)} GRAM in compute here.`);
            console.log(`     Reveal gas grows with registry size (ops-check: +12.4% over 300 names);`);
            console.log(`     block_gas_limit ${g.blockGasLimit} is the wall P3 extrapolates toward.`);
        }
    } catch (e: any) {
        console.log(`  param ${id}: decode failed (${e.message})`);
    }
}

// ---- 24 / 25 ----
console.log();
console.log('=== params 24 / 25 — MESSAGE FORWARD PRICES ===');
for (const [id, what] of [[24, 'masterchain'], [25, 'basechain']] as [number, string][]) {
    const p = await getParam(id);
    if (!p) { console.log(`  param ${id} (${what}): unreadable`); continue; }
    sawAny = true;
    try {
        const f = decodeFwd(p);
        console.log(`  param ${id} (${what}): lump ${f.lumpPrice}, bit ${f.bitPrice}, cell ${f.cellPrice}`);
        if (id === 25) {
            console.log(`     -> a minimal message costs ~${(Number(f.lumpPrice) / 1e9).toFixed(6)} GRAM to forward.`);
            console.log(`     That is what the contract eats per referral/partner payout`);
            console.log(`     (PAY_FEES_SEPARATELY) and what a refund recipient eats (R7-18).`);
        }
    } catch (e: any) {
        console.log(`  param ${id}: decode failed (${e.message})`);
    }
}

// ---- 43 ----
console.log();
console.log('=== param 43 — ACCOUNT / MESSAGE SIZE LIMITS ===');
const p43 = await getParam(43);
if (!p43) {
    console.log('  unreadable — network defaults apply (max_acc_state_cells 65536)');
} else {
    sawAny = true;
    try {
        const z = decodeP43(p43);
        console.log(`  max_msg_bits          ${z.maxMsgBits}`);
        console.log(`  max_msg_cells         ${z.maxMsgCells}`);
        console.log(`  max_ext_msg_size      ${z.maxExtMsgSize}`);
        if (z.maxAccStateCells !== undefined) {
            console.log(`  max_acc_state_cells   ${z.maxAccStateCells}   <== the namespace ceiling`);
            console.log(`  max_acc_state_bits    ${z.maxAccStateBits}`);
            const cap = Math.floor((z.maxAccStateCells - 3) / 2);
            console.log();
            console.log(`  At ~2.00 state cells per name (ops-check), that is ~${cap.toLocaleString()} names.`);
            console.log('  Confirm with a real bulk load — dict depth bends the curve (P3).');
        } else {
            console.log('  (v1 layout — no explicit account-state limits; defaults apply)');
        }
    } catch (e: any) {
        console.log(`  decode failed (${e.message})`);
    }
}

console.log();
console.log('WHAT TO DO WITH THIS');
console.log('  1. This output is your artifacts/p0-config-<network>.txt.');
console.log('  2. Run it against MAINNET before deploy and diff the two:');
console.log('       TON_ENDPOINT=https://toncenter.com/api/v2 TON_API_KEY=... npx tsx scripts/net-config.ts');
console.log('  3. Any doc figure in GRAM that disagrees with the mainnet table is wrong,');
console.log('     and should be restated in gas units / cell counts instead.');
if (!sawAny) {
    console.log();
    console.log('  NOTE: nothing decoded. The node answered getMasterchainInfo but not');
    console.log('  getConfigParam — some builds disable it. Use lite-client instead:');
    console.log('       for n in 18 20 21 24 25 43; do lite-client -C <cfg> -c "getconfig $n"; done');
    process.exit(2);
}
