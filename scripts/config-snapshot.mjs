#!/usr/bin/env node
/**
 * TON blockchain-config drift check.
 *
 *   node scripts/config-snapshot.mjs > docs/config-baseline.txt     # before
 *   node scripts/config-snapshot.mjs > /tmp/after.txt               # after an update
 *   diff docs/config-baseline.txt /tmp/after.txt && echo "NO DRIFT"
 *
 * WHY THIS EXISTS
 *
 * Every funding constant in this repo is calibrated against blockchain config
 * parameters. Those parameters change — basechain gas and forward fees were cut
 * 6x on 2026-04-29, and this repo's test harness did not notice for four months
 * (see R23 in R21_R22_FINAL_AUDIT.md). The contracts are immutable once deployed,
 * so a silent config move is the one class of change that can invalidate a
 * calibration after the fact.
 *
 * A BOC is deterministic for a given value, so comparing the base64 answers
 * "did anything move?" with zero TL-B parsing and zero schema-drift risk. The
 * decoded view below is a convenience; the base64 line is the actual assertion.
 *
 * THREE THINGS TO LOOK AT FIRST, in order:
 *
 *   1. param8  — the global version. Contract-visible TVM/transaction semantics
 *      are gated on THIS, not on node software version. A node release that does
 *      not bump param 8 cannot change what a contract observes. If param8 is
 *      unchanged you can usually stop reading.
 *   2. param43 — the first data byte is the SizeLimitsConfig constructor tag.
 *      Mainnet is currently `02`. `crypto/block/block.tlb` already defines an
 *      unused `size_limits_config_v3#03` adding max_total_msg_bits/cells. A flip
 *      from 02 to 03 is the leading indicator of the announced "increase the
 *      maximum block size and other network limits" work landing in config.
 *   3. param18 — storage prices are a Hashmap keyed by utime_since, so a
 *      SCHEDULED change is visible BEFORE it activates. The check below warns if
 *      any row is in the future. Right now the newest row is 2026-04-29 (past),
 *      so nothing is pending.
 */

const API = process.env.TON_API ?? 'https://toncenter.com/api/v2';
const KEY = process.env.TON_API_KEY ?? '';

/** Params this project's constants actually depend on. */
const PARAMS = [
  [8,  'global version + capabilities  <- THE TRIPWIRE'],
  [18, 'storage prices (rent)          <- ITEM_FULL_RENT, RENT_RESERVE_PER_NAME'],
  [20, 'masterchain gas'],
  [21, 'basechain gas                  <- every funding assert'],
  [22, 'masterchain block limits'],
  [23, 'basechain block limits'],
  [24, 'masterchain forward fees'],
  [25, 'basechain forward fees         <- transfer floor, relay budgets'],
  [43, 'size limits                    <- the ~32,627-name account cell wall'],
  [44, 'suspended addresses            <- if we ever land here, we are frozen'],
  [45, 'precompiled contracts'],
];

async function fetchParam(id) {
  const url = `${API}/getConfigParam?config_id=${id}${KEY ? `&api_key=${KEY}` : ''}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (r.status === 429) { await sleep(2000 * (attempt + 1)); continue; }
      if (!r.ok) return `HTTP_${r.status}`;
      const j = await r.json();
      return j?.result?.config?.bytes ?? 'ABSENT';
    } catch (e) {
      if (attempt === 2) return `ERROR_${e.name}`;
      await sleep(1000);
    }
  }
  return 'UNAVAILABLE';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// --check <file> — DID SOMEBODY EDIT A SNAPSHOT AND DROP HALF OF IT?
// ---------------------------------------------------------------------------
// This is not hypothetical. `docs/config-baseline.txt` — the file this script
// exists to produce — currently contains exactly TWO of the eleven params in
// PARAMS (18 and 43). The others were dropped when the file was hand-written
// around a decode, and nothing noticed, because a snapshot with holes in it looks
// exactly like a snapshot. `tests/_chainfees.ts` reads param 21 out of that
// baseline and the main suite is red as a direct result.
//
// So the snapshot now ends with a manifest line naming every param captured, and
// this mode re-reads a saved file and compares it against PARAMS. Cheap, offline,
// and it makes the specific way this file has already failed a loud failure.
//
//   node scripts/config-snapshot.mjs --check docs/config-baseline.txt
const checkIdx = process.argv.indexOf('--check');
if (checkIdx !== -1) {
  const path = process.argv[checkIdx + 1];
  if (!path) { console.error('usage: node scripts/config-snapshot.mjs --check <snapshot file>'); process.exit(2); }
  const { readFileSync } = await import('node:fs');
  let text;
  try { text = readFileSync(path, 'utf8'); }
  catch (e) { console.error(`cannot read ${path}: ${e.message}`); process.exit(2); }
  const present = new Set([...text.matchAll(/^param(\d+)\s+(\S+)/gm)]
    .filter((m) => /^[A-Za-z0-9+/=]+$/.test(m[2]))       // a value, not HTTP_429 / ABSENT
    .map((m) => Number(m[1])));
  const missing = PARAMS.map(([id]) => id).filter((id) => !present.has(id));
  const manifest = /^# params captured:\s*(.*)$/m.exec(text);
  console.log(`\n  ${path}`);
  console.log(`  params with a usable value : ${[...present].sort((a, b) => a - b).join(', ') || '(none)'}`);
  console.log(`  params this project needs  : ${PARAMS.map(([id]) => id).join(', ')}`);
  console.log(`  manifest line              : ${manifest ? manifest[1] : '(absent — written before this check existed, or hand-edited)'}`);
  if (missing.length) {
    console.log(`\n  !! MISSING: ${missing.join(', ')}`);
    for (const id of missing) {
      const note = PARAMS.find(([p]) => p === id)[1];
      console.log(`     param${String(id).padEnd(3)} ${note}`);
    }
    console.log(`\n  Re-capture with: node scripts/config-snapshot.mjs > ${path}`);
    process.exit(1);
  }
  console.log('\n  complete — every param this project depends on is present.\n');
  process.exit(0);
}

const out = [];
out.push(`# TON config snapshot — ${new Date().toISOString()}`);
out.push(`# endpoint: ${API}`);
out.push('');

const boc = {};
for (const [id, note] of PARAMS) {
  const b = await fetchParam(id);
  boc[id] = b;
  out.push(`param${String(id).padEnd(3)} ${b}`);
  await sleep(350); // unauthenticated toncenter rate-limits hard
}

out.push('');
out.push('# --- decoded, for humans. The base64 above is the assertion. ---');

// Decoding is best-effort and deliberately optional: if @ton/core is missing or
// a TL-B shape changes, the base64 comparison above still works.
try {
  const { Cell } = await import('@ton/core');

  // param 8 — the tripwire
  if (/^[A-Za-z0-9+/=]+$/.test(boc[8] ?? '')) {
    const s = Cell.fromBase64(boc[8]).beginParse();
    s.loadUint(8);
    out.push(`global_version      ${s.loadUint(32)}   <- TVM semantics are gated on this`);
    out.push(`capabilities        ${s.loadUintBig(64)}`);
  }

  // param 21 / 25 — the two that fund everything
  for (const [id, label] of [[21, 'basechain gas'], [25, 'basechain forward']]) {
    if (!/^[A-Za-z0-9+/=]+$/.test(boc[id] ?? '')) continue;
    const s = Cell.fromBase64(boc[id]).beginParse();
    if (id === 21) {
      const t1 = s.loadUint(8);            // 0xd1 gas_flat_pfx
      const flatLimit = s.loadUintBig(64);
      const flatPrice = s.loadUintBig(64);
      if (t1 === 0xd1) s.loadUint(8);      // nested 0xde gas_prices_ext
      const gasPrice = s.loadUintBig(64);
      out.push(`${label}: flat_gas_limit ${flatLimit}, flat_gas_price ${flatPrice}`);
      out.push(`${label}: gas_price ${gasPrice} => ${Number(gasPrice) / 65536} nanoton/gas`);
      out.push(`  (canonical legacy value was 400/gas; basechain was cut 6x on 2026-04-29)`);
    } else {
      s.loadUint(8);
      const lump = s.loadUintBig(64), bit = s.loadUintBig(64), cell = s.loadUintBig(64);
      out.push(`${label}: lump ${lump}, bit ${Number(bit) / 65536}, cell ${Number(cell) / 65536}`);
    }
  }

  // param 43 — constructor tag is the leading indicator
  //
  // THIS DECODE WAS WRONG BY ONE FIELD, AND THE FIELD IT GOT WRONG IS THE ONE THIS
  // WHOLE PARAM IS READ FOR.
  //
  // `size_limits_config_v2` is
  //     max_msg_bits:uint32  max_msg_cells:uint32  max_library_cells:uint32
  //     max_vm_data_depth:uint16                       <- SIXTEEN
  //     max_ext_msg_size:uint32  max_ext_msg_depth:uint16   <- SIXTEEN
  //     max_acc_state_cells:uint32  max_acc_state_bits:uint32 ...
  //
  // The old code loaded six uint32s after the tag — 192 bits where the header is
  // 160 — so it started reading 32 bits late and printed `max_acc_state_bits`
  // (2,048) under the label `max_acc_state_cells`, on a line annotated "<- the
  // name-capacity wall derives from this". Mainnet's real value is 65,536.
  // Believing the printed line puts the registry ceiling near 1,000 names instead
  // of 30,208: a 30x error on the core capacity number, from a tool whose entire
  // job is to be the authority on that number. docs/config-baseline.txt documents
  // the bug in its own footer; scripts/decode-config.mjs has always had it right.
  // Both values are printed now, so the two can never again be confused for each
  // other by a reader.
  if (/^[A-Za-z0-9+/=]+$/.test(boc[43] ?? '')) {
    const s = Cell.fromBase64(boc[43]).beginParse();
    const tag = s.loadUint(8);
    s.loadUint(32);                     // max_msg_bits
    s.loadUint(32);                     // max_msg_cells
    s.loadUint(32);                     // max_library_cells
    s.loadUint(16);                     // max_vm_data_depth
    s.loadUint(32);                     // max_ext_msg_size
    s.loadUint(16);                     // max_ext_msg_depth
    const maxAccStateCells = tag >= 0x02 ? s.loadUint(32) : null;
    const maxAccStateBits = tag >= 0x02 ? s.loadUint(32) : null;
    out.push(`size_limits tag     0x${tag.toString(16).padStart(2, '0')}   ` +
             `<- 0x03 would mean the announced limits change landed`);
    out.push(`max_acc_state_cells ${maxAccStateCells}   <- the name-capacity wall derives from this`);
    out.push(`max_acc_state_bits  ${maxAccStateBits}   (NOT the wall — the field this tool used to print)`);
    if (maxAccStateCells !== 65536) {
      out.push(`*** max_acc_state_cells is ${maxAccStateCells}, not 65536 — stateBudget()'s hardWall`
             + ` and every capacity number in the docs are computed from 65536. RE-DERIVE THEM. ***`);
    }
  }

  // param 44 — THE ADDRESSES THAT CANNOT BE INITIALIZED
  //
  // R26-2. This param has been in PARAMS since the file was written, annotated
  // "if we ever land here, we are frozen", and nothing decoded it — so a capture
  // recorded the BOC and no human reading of it ever existed. The registrar, the
  // collection and every item address in this system are deterministic and known
  // before the deploy, so a collision is checkable in advance and catastrophic if
  // it is not: the deploy succeeds at the sending wallet and the account never
  // initializes.
  //
  //   suspended_address_list#00 addresses:(HashmapE 288 Unit)
  //                             suspended_until:uint32 = SuspendedAddressList;
  //
  // THIS IS THE HUMAN VIEW ONLY — count and window. The MEMBERSHIP TEST is
  // preflight M-1 (scripts/preflightCore.ts::decodeSuspendedAddresses +
  // suspendedHit), and it is deliberately not duplicated here: R21-I5 is the
  // finding about second copies of a load-bearing derivation. Run
  // `npx tsx scripts/preflight-check.ts` to ask whether OUR addresses are on it.
  if (/^[A-Za-z0-9+/=]+$/.test(boc[44] ?? '')) {
    const { Dictionary } = await import('@ton/core');
    try {
      const s = Cell.fromBase64(boc[44]).beginParse();
      const tag = s.loadUint(8);
      if (tag !== 0x00) throw new Error(`constructor tag 0x${tag.toString(16)}, expected 0x00`);
      const d = s.loadDict(Dictionary.Keys.BigUint(288), { serialize() {}, parse: () => null });
      const until = s.loadUint(32);
      const lapsed = until <= Math.floor(Date.now() / 1000);
      out.push(`suspended addresses ${d.size} entries, until ${until} `
             + `(${new Date(until * 1000).toISOString()})${lapsed ? '   <- window has LAPSED' : ''}`);
      out.push(`  (membership is preflight M-1, not this line — see scripts/preflightCore.ts)`);
    } catch (e) {
      out.push(`*** param44 DID NOT DECODE (${e.message}) — preflight M-1 will FAIL loud on this,`
             + ` which is correct: an unreadable suspended list is not an empty one. ***`);
    }
  }

  // param 18 — a scheduled change is visible before it activates
  //
  // R31-C1. THIS BLOCK USED A REF-WALKING HEURISTIC AND IT DECODED NOTHING.
  //
  // It descended the BOC looking for a cell whose first 8 bits are the 0xcc
  // StoragePrices tag. In a Hashmap the value is preceded by the key's LABEL, so
  // the leaf never starts with 0xcc and the walker matched zero cells on real
  // mainnet bytes. It then printed `(none decoded)` on one line and
  // `no scheduled storage price change pending` on the next — a reassuring
  // all-clear derived from having parsed nothing at all.
  //
  // That is the worst possible failure for this particular check. Every funding
  // constant in this repo is calibrated against param 18, the contracts are
  // immutable, and a SCHEDULED row is the one form of config change that is
  // visible before it bites. The item's dry horizon is 75.4 years on the row in
  // force and 9.47 years on row 0 — inside MAX_TOTAL_TERM. A pending revert is
  // precisely what this line exists to catch, and it would have said "pending:
  // none".
  //
  // Parsed as the Hashmap it is. Zero rows is now a LOUD failure, because param
  // 18 always has at least the genesis row.
  if (/^[A-Za-z0-9+/=]+$/.test(boc[18] ?? '')) {
    const { Dictionary } = await import('@ton/core');
    const now = Math.floor(Date.now() / 1000);
    // _#cc utime_since:uint32 bit_price_ps:uint64 cell_price_ps:uint64
    //      mc_bit_price_ps:uint64 mc_cell_price_ps:uint64 = StoragePrices;
    // utime_since is BOTH the dict key and a field of the value.
    const SP = {
      serialize() { throw new Error('read-only'); },
      parse(sl) {
        return {
          tag: sl.loadUint(8), utime: sl.loadUint(32),
          bit: sl.loadUintBig(64), cell: sl.loadUintBig(64),
          mcBit: sl.loadUintBig(64), mcCell: sl.loadUintBig(64),
        };
      },
    };
    let dict = null, err = null;
    try { dict = Dictionary.loadDirect(Dictionary.Keys.Uint(32), SP, Cell.fromBase64(boc[18])); }
    catch (e) { err = e.message; }
    const keys = dict ? dict.keys().sort((a, b) => a - b) : [];
    if (!keys.length) {
      out.push(`*** param18 DECODE FAILED — ${err ?? 'zero rows'}. `
             + `This check is NOT a pass. Decode it by hand before deploying. ***`);
    } else {
      out.push(`storage_price rows  ${keys.map((u) => `${u} (${new Date(u * 1000).toISOString().slice(0, 10)})`).join(', ')}`);
      for (const k of keys) {
        const v = dict.get(k);
        out.push(`  ${new Date(k * 1000).toISOString().slice(0, 10)}  `
               + `bit_price_ps ${v.bit}  cell_price_ps ${v.cell}`
               + `  mc_bit ${v.mcBit}  mc_cell ${v.mcCell}`
               + (k > now ? '   <- NOT YET ACTIVE' : ''));
      }
      const active = keys.filter((u) => u <= now);
      const future = keys.filter((u) => u > now);
      const cur = active.length ? dict.get(Math.max(...active)) : null;
      if (cur) {
        // basechain rent per year for a given (cells, bits), for reference:
        //   (bits*bit_price_ps + cells*cell_price_ps) / 2^16 nanoton/sec
        const perYr = (cells, bits) =>
          Number((BigInt(bits) * cur.bit + BigInt(cells) * cur.cell) * 31536000n / 65536n) / 1e9;
        out.push(`  ACTIVE row ${new Date(Math.max(...active) * 1000).toISOString().slice(0, 10)}`
               + ` -> worst-case item (98 cells / 55787 bits) ${perYr(98, 55787).toFixed(7)} GRAM/yr`
               + `, dry horizon at ITEM_FULL_RENT 0.48 = ${(0.48 / perYr(98, 55787)).toFixed(2)} y`);
      }
      out.push(future.length
        ? `*** SCHEDULED storage price change at ${future.map((u) => new Date(u * 1000).toISOString()).join(', ')} ***`
        : `no scheduled storage price change pending`);
    }
  }
} catch (e) {
  out.push(`# (decode skipped: ${e.message})`);
}

// ---------------------------------------------------------------------------
// THE MANIFEST. A HAND-EDIT CANNOT SILENTLY DROP A PARAM ANY MORE.
// ---------------------------------------------------------------------------
// `docs/config-baseline.txt` was written from a run of this script and ended up
// holding two params out of eleven. Nothing could tell, because the output had no
// statement of what a complete capture contains — a truncated snapshot and a
// complete one were the same shape. These two lines are that statement: the set
// PARAMS declares, and the ones that actually came back with a value. `--check`
// re-reads them, and a param that went missing is now a diff and an exit code
// rather than an absence nobody looks for.
const captured = PARAMS.map(([id]) => id).filter((id) => /^[A-Za-z0-9+/=]+$/.test(boc[id] ?? ''));
const unavailable = PARAMS.map(([id]) => id).filter((id) => !captured.includes(id));
out.push('');
if (unavailable.length) {
  out.push(`# !! INCOMPLETE CAPTURE — no value for: `
         + unavailable.map((id) => `param${id} (${boc[id]})`).join(', '));
  out.push('# !! Do NOT diff this against a baseline as if it were clean; re-run it.');
}
out.push(`# params required: ${PARAMS.map(([id]) => id).join(',')}`);
out.push(`# params captured: ${captured.join(',')}`);
out.push('# verify with: node scripts/config-snapshot.mjs --check <this file>');

console.log(out.join('\n'));
