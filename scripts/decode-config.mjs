/**
 * decode-config.mjs — CORRECT decoder for config params 18 and 43.
 *
 * scripts/config-snapshot.mjs mis-reads param 43 by ONE FIELD. It prints the
 * value of `max_acc_state_bits` under the label `max_acc_state_cells`, and
 * annotates that line "<- the name-capacity wall derives from this".
 *
 *   what it printed   max_acc_state_cells 2048
 *   what it is        max_acc_state_cells 65536      (bits is the 2048)
 *
 * Believing the printed line puts the registry ceiling near 1,000 names instead
 * of 30,208 — a 30x error on the core capacity number, on a line that reads as
 * authoritative. The BOC in the snapshot is right; only the pretty-print is not.
 *
 *   node decode-config.mjs <param18-base64> <param43-base64>
 */
import { Cell, Dictionary } from '@ton/core';

const YEAR = 31_536_000n, SCALE = 65536n;
const hex = n => '0x' + n.toString(16).padStart(64, '0');

function p43(b64) {
    const s = Cell.fromBase64(b64).beginParse();
    const tag = s.loadUint(8);
    const o = { tag: '0x0' + tag.toString(16),
        max_msg_bits: s.loadUint(32), max_msg_cells: s.loadUint(32),
        max_library_cells: s.loadUint(32), max_vm_data_depth: s.loadUint(16),
        max_ext_msg_size: s.loadUint(32), max_ext_msg_depth: s.loadUint(16) };
    if (tag >= 0x02) {
        o.max_acc_state_cells = s.loadUint(32);   // <- THE ONE THAT MATTERS
        o.max_acc_state_bits  = s.loadUint(32);
        if (s.remainingBits >= 32) o.max_acc_public_libraries = s.loadUint(32);
        if (s.remainingBits >= 32) o.defer_out_queue_size_limit = s.loadUint(32);
    }
    o._unparsed_bits = s.remainingBits;
    return o;
}

const SP = { serialize() {}, parse(s) {
    s.loadUint(8);
    return { utime_since: s.loadUint(32), bit_price_ps: s.loadUintBig(64),
             cell_price_ps: s.loadUintBig(64), mc_bit_price_ps: s.loadUintBig(64),
             mc_cell_price_ps: s.loadUintBig(64) }; } };

function p18(b64) {
    const d = Dictionary.loadDirect(Dictionary.Keys.Uint(32), SP, Cell.fromBase64(b64));
    return [...d.keys()].sort((a, b) => a - b).map(k => d.get(k));
}

const [a18, a43] = process.argv.slice(2);
if (!a18 || !a43) { console.error('usage: node decode-config.mjs <p18-b64> <p43-b64>'); process.exit(1); }

console.log('\n=== param 43 · size limits ===');
const L = p43(a43);
for (const [k, v] of Object.entries(L)) console.log(`  ${k.padEnd(28)} ${typeof v === 'number' ? v.toLocaleString() : v}`);
console.log(L.tag === '0x02'
    ? '\n  tag 0x02 — the announced limits change has NOT landed.'
    : `\n  !! tag ${L.tag} — the 0x02->0x03 tripwire HAS FIRED. Re-check every cell budget.`);
if (L.max_acc_state_cells !== 65536)
    console.log(`  !! max_acc_state_cells is ${L.max_acc_state_cells}, not 65536 — stateBudget()'s hardWall is wrong.`);

console.log('\n=== param 18 · storage prices (basechain) ===');
const rows = p18(a18), now = Math.floor(Date.now() / 1000);
let live = rows[0];
for (const r of rows) {
    const active = r.utime_since <= now;
    if (active) live = r;
    console.log(`  since ${new Date(r.utime_since * 1000).toISOString().slice(0, 10)}`
        + `  bit ${String(r.bit_price_ps).padStart(6)}  cell ${String(r.cell_price_ps).padStart(6)}`
        + (active ? '   <- in force' : '   (SCHEDULED — future change pending)'));
}
const pending = rows.filter(r => r.utime_since > now);
console.log(pending.length ? `\n  !! ${pending.length} FUTURE row(s). Rent sizing must survive them.`
                           : '\n  no scheduled change pending.');

const rent = (cells, bits) =>
    Number((BigInt(cells) * live.cell_price_ps + BigInt(bits) * live.bit_price_ps) * YEAR / SCALE) / 1e9;
console.log('\n  rent per year at the rate in force:');
for (const [l, c, b] of [['bare item (25 cells)', 25, 906],
                         ['max-loaded item (72)', 72, 58458],
                         ['registrar @ ceiling', 61440, 0]])
    console.log(`    ${l.padEnd(24)} ${rent(c, b).toFixed(6)} GRAM/yr`);
const mx = rent(72, 58458);
console.log(`\n    ITEM_MIN_STORAGE 0.05  -> ${(0.05 / mx).toFixed(1)} years at max state`);
console.log(`    ITEM_FULL_RENT   0.48  -> ${(0.48 / mx).toFixed(1)} years at max state\n`);
