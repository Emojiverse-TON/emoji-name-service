// R21 · REGRESSION-INTEGRITY META-AUDIT — mutation harness.
//
// Descendant of audit/round17/ops/mutate.mjs (that agent was cut off mid-run and
// its anchor set has since drifted: M5's R16-1 clamp anchor no longer exists,
// R17-13 rewrote that site into an assert). This version is re-anchored against
// the R21 tree and adds the R17/R18/R19/R20 properties the old harness predates.
//
// Compiles a DELIBERATELY BROKEN copy of a contract OUTSIDE the repo tree
// (/tmp/r21int/mutrepo) and runs the tests that claim to pin the invariant it
// broke. A pin that stays green on a broken build is a finding.
//
//   node audit/round21/integrity/mutate.mjs list
//   node audit/round21/integrity/mutate.mjs <id>     # patch + compile, print hashes
//   node audit/round21/integrity/mutate.mjs reset    # restore pristine + rebuild
//
// Every mutation is an EXACT anchor replacement and the harness FAILS LOUDLY if
// the anchor is missing, if the replacement is a no-op, or if the mutant does not
// compile — a mutation that silently did nothing would report a false "pin held".
//
// PRISTINE is a SNAPSHOT taken at 2026-08-12T02:46:33Z, because another agent is
// concurrently editing contracts/. Source sha256 of that snapshot:
//   emoji_registrar_v4.tolk    403299b001120a2ef88c46b8dc0d612f55d0cefb60e304a87b7bde9c18edb85a
//   emoji_nft_item.tolk        340c5eaa2ad109369ba4d3a82387338eb792a4d3e84ee9f6f22332f1880eb2ca
//   emoji_nft_collection.tolk  7b74f71423bc20dd795e35d9bb4905ffc270f4c84771e7d2b80b17485686f08d
// Baseline code hashes compiled from it (Tolk 1.4.2):
//   registrar DF6B8A11047069C7  collection FAFF3635BB85F94E  item 9E9F0B3791770749
//   resolver  80F5745235B51CAD  mock 0757DA1A01A23C83
import { readFileSync, writeFileSync, cpSync, rmSync } from 'fs';
import { runTolkCompiler } from '@ton/tolk-js';
import { join } from 'path';

const ROOT = process.env.MUT_ROOT || '/tmp/r21int/mutrepo';
const PRISTINE = process.env.MUT_PRISTINE || '/tmp/r21int/pristine-contracts';
const R = 'emoji_registrar_v4.tolk';
const I = 'emoji_nft_item.tolk';

export const MUTATIONS = {
  // ---------------- escrow solvency ----------------
  'M1-escrow-outbid-short': {
    invariant: 'Escrow solvency — an outbid bidder is refunded IN FULL (F-1/F-3)',
    file: R,
    find: 'val refundAmount = (prevHigh > spare) ? spare : prevHigh;',
    repl: 'val refundAmount = ((prevHigh > spare) ? spare : prevHigh) - 1000000;  // MUTANT: 1 mGRAM short',
    tests: ['tests/EscrowSafety.spec.ts', 'tests/R9EscrowAdversarial.spec.ts', 'tests/SinglesAuction.spec.ts'],
  },

  'M1b-withdraw-ignores-escrow': {
    invariant: 'WithdrawFees refuses a withdrawal that dips into bidder escrow (449)',
    file: R,
    find: 'assert((msg.amount as int) <= freeBal) throw ERR_WITHDRAW_EXCEEDS_FREE;',
    repl: '// MUTANT: 449 escrow guard removed — admin may withdraw escrowed bids',
    tests: ['tests/EscrowSafety.spec.ts', 'tests/R9EscrowAdversarial.spec.ts',
            'tests/R7ValueSafety.spec.ts', 'audit/round18/registrar/A_escrow_counters.spec.ts'],
  },

  // ---------------- authority matrix ----------------
  'M2-authz-setnftcollection': {
    invariant: 'Authority matrix — SetNftCollection is admin-only (V7-18, "steal any name")',
    file: R,
    find: `        SetNftCollection => {
            assert(in.senderAddress == st.admin) throw ERR_NOT_ADMIN;`,
    repl: `        SetNftCollection => {
            // MUTANT: admin check removed`,
    tests: ['tests/R9AdminBounds.spec.ts', 'tests/R7AdminBounds.spec.ts', 'tests/RedTeam.spec.ts'],
  },

  'M3-authz-withdrawfees': {
    invariant: 'Authority matrix — WithdrawFees is admin-only',
    file: R,
    find: `        WithdrawFees => {
            assert(in.senderAddress == st.admin) throw ERR_NOT_ADMIN;`,
    repl: `        WithdrawFees => {
            // MUTANT: admin check removed`,
    tests: ['tests/R9AdminBounds.spec.ts', 'tests/R7AdminBounds.spec.ts', 'tests/R7ValueSafety.spec.ts'],
  },

  // ---------------- wipe-on-transfer ----------------
  'M4-wipe-on-transfer': {
    invariant: 'Wipe-on-transfer — a sold name never resolves to the seller (R12)',
    file: I,
    find: `            if (ownerChanged) {
                storage.records = null;
                storage.recordCount = 0;
            }`,
    repl: `            // MUTANT: records survive the sale`,
    tests: ['tests/R12ItemRecords.spec.ts', 'tests/R12ItemRecordsAdversarial.spec.ts',
            'tests/DnsResolution.spec.ts'],
  },

  // ---------------- R16-1 / R17-13 abort refund ----------------
  'M5-r17-13-abort-clamp': {
    invariant: 'R17-13 — SettleAuction cannot abandon a lot without paying the winner in full (469)',
    file: R,
    find: 'assert(spareS >= (auc.highBid as int)) throw ERR_ABORT_REFUND_SHORT;',
    repl: '// MUTANT: R17-13 assert removed — abort refund may be short',
    tests: ['audit/round16/fixes/R16_1_clamp.spec.ts', 'tests/R14Batch2Fixes.spec.ts',
            'audit/round17/econ/D_escrowfuzz.spec.ts', 'audit/round18/registrar/A_escrow_counters.spec.ts'],
  },

  // ---------------- syncNonce gates ----------------
  'M6-r16-2-nonce-gate': {
    invariant: 'R16-2 — an UpdateExpiry for a DIFFERENT issuance still wipes records',
    file: I,
    find: 'if ((!msg.authoritative || !sameIssuance) && !storage.isWithinGrace()) {',
    repl: 'if (!msg.authoritative && !storage.isWithinGrace()) {   // MUTANT: R16-2 gate reverted',
    tests: ['audit/round16/fixes/R16_2_nonce_gate.spec.ts', 'tests/R12ItemRecordsAdversarial.spec.ts'],
  },

  'M6b-r17-3-nonce0-transfer': {
    invariant: 'R17-3 — a nonce-0 item (not from any issuance) must not trade (423)',
    file: I,
    find: 'assert (storage.syncNonce != 0) throw ERR_NOT_IN_SYNC;',
    repl: '// MUTANT: R17-3 removed — a nonce-0 item is transferable again',
    tests: ['audit/round18/item/A_adopt_and_nonce.spec.ts', 'tests/R8NftLayer.spec.ts',
            'tests/R12ItemRecordsAdversarial.spec.ts', 'tests/EmojiNft.spec.ts'],
  },

  // ---------------- R16V-1 basechain bid guard ----------------
  'M7-r16v1-bid-wc': {
    invariant: 'R16V-1 — PlaceBid refuses a non-basechain bidder',
    file: R,
    special: 'M7',
    tests: ['audit/round16/fixes/R16V_1_bid_workchain.spec.ts', 'tests/SinglesAuction.spec.ts'],
  },

  // ---------------- commit–reveal window ----------------
  'M8-commit-mindelay': {
    invariant: 'Commit–reveal — a reveal before commitMinDelay is refused (front-running)',
    file: R,
    special: 'M8',
    // audit/round16/authz/C_commitreveal.spec.ts is UNRUNNABLE (dead vitest root) — R21-I3
    tests: ['tests/CommitReveal.spec.ts', 'audit/round17/refute-econ/C5_commit_timing.spec.ts'],
  },

  'M9-commit-not-consumed': {
    invariant: 'Commit–reveal — a commitment is single-use',
    file: R,
    find: `            // consume the commitment (single-use)
            auxR.commitments.delete(cmt);`,
    repl: `            // MUTANT: commitment is NOT consumed`,
    // audit/round16/authz/C_commitreveal.spec.ts is UNRUNNABLE (dead vitest root) — R21-I3
    tests: ['tests/CommitReveal.spec.ts'],
  },

  // ---------------- permanence ----------------
  'M10-permanence': {
    invariant: 'Permanence is one-way — a permanent name is never re-issuable',
    file: R,
    find: '        assert(!rec.isPermanent) throw ERR_NAME_UNAVAILABLE;        // never re-issuable',
    repl: '        // MUTANT: permanent names are re-issuable',
    tests: ['tests/R7Invariants.spec.ts', 'tests/LapsedLifecycle.spec.ts', 'tests/BusinessFlows.spec.ts'],
  },

  // ---------------- normalization freeze / policy hash ----------------
  'M11-policy-lock': {
    invariant: 'Normalization freeze — LockNormalizationPolicy is one-way',
    file: R,
    find: '            assert(!polP.policyLocked) throw ERR_POLICY_LOCKED;',
    repl: '            // MUTANT: a locked policy can be re-published',
    tests: ['tests/V7Namespace.spec.ts', 'tests/Normalization.spec.ts'],
  },

  'M12-canonical-name': {
    invariant: 'Namespace floor — checkCanonicalName rejects non-emoji codepoints (R9-2)',
    file: R,
    special: 'M12',
    tests: ['tests/V7AntiSpoof.spec.ts', 'tests/Normalization.spec.ts', 'tests/R9NamespaceFloor.spec.ts'],
  },

  // ---------------- R17-6 incremental counters ----------------
  'M13-r17-6-escrow-counter': {
    invariant: 'R17-6 — escrowedTotal tracks SUM(live high bids) exactly (c4 counter)',
    file: R,
    special: 'M13',
    tests: ['audit/round18/registrar/A_escrow_counters.spec.ts', 'tests/EscrowSafety.spec.ts',
            'audit/round17/econ/D_escrowfuzz.spec.ts', 'tests/R9EscrowAdversarial.spec.ts'],
  },

  'M13b-r17-6-livelots-counter': {
    invariant: 'R17-6 — liveLots tracks COUNT(auctions) exactly (c4 counter)',
    file: R,
    find: `            st.liveLots += 1;`,
    repl: `            // MUTANT: liveLots increment dropped`,
    tests: ['audit/round18/registrar/A_escrow_counters.spec.ts', 'tests/EscrowSafety.spec.ts',
            'audit/round17/econ/D_escrowfuzz.spec.ts'],
  },

  // ---------------- R17-1 adopt-branch first-init ----------------
  'M14-r17-1-adopt-firstinit': {
    invariant: 'R17-1 — AdoptItem first-inits a never-minted item (orphan repair)',
    file: I,
    find: `                val prevOwner = storage.owner;
                if (prevOwner != null) {`,
    repl: `                assert (storage.owner != null) throw ERR_NOT_INIT;   // MUTANT: R17-1 reverted
                val prevOwner = storage.owner;
                if (prevOwner != null) {`,
    tests: ['audit/round18/item/A_adopt_and_nonce.spec.ts', 'tests/EmojiNft.spec.ts',
            'tests/R12FalloutAudit.spec.ts'],
  },

  // ---------------- R20 wallet compatibility ----------------
  'M15-r20-3-dns-alias': {
    invariant: 'R20-3 — change_dns_record#4eb1f0f9 is an alias onto the SetRecord write path',
    file: I,
    special: 'M15',
    tests: ['audit/round19/conformance/T3b_change_dns_record_prototype.spec.ts',
            'audit/round19/conformance/T3_tep81_dns.spec.ts',
            'audit/round20/wallets/W1_acceptance.spec.ts', 'tests/R12ItemRecords.spec.ts'],
  },

  'M16-r20-1-transfer-floor': {
    invariant: 'R20-1 — the transfer floor is 0.04 GRAM so Tonkeeper (0.05) clears it',
    file: I,
    find: 'const MIN_TRANSFER_GAS = 20000000;   // 0.02 GRAM headroom for transfer processing',
    repl: 'const MIN_TRANSFER_GAS = 50000000;   // MUTANT: R20-1 reverted (pre-R20 0.05)',
    tests: ['audit/round20/wallets/W1_acceptance.spec.ts', 'audit/round20/item/M1_mint_funding_and_rent.spec.ts',
            'tests/EmojiNft.spec.ts', 'tests/R8NftLayer.spec.ts'],
  },

  // ---------------- TEP-62 addr_none ----------------
  'M17-addr-none': {
    invariant: 'R17-1/TEP-62 — get_nft_data answers addr_none, not a TVM null, for an uninit owner',
    file: I,
    // FIRST ATTEMPT `(null as any_address)` DID NOT COMPILE — Tolk 1.4.2 rejects
    // `type null can not be cast to any_address`. The harness failed loudly, but
    // that is exactly why the revert has to change the SIGNATURE, the way the
    // pre-R17-1 code was written: an `address?` return slot is what puts a TVM
    // null on the stack and makes a strict reader throw "Not a cell: null".
    special: 'M17',
    tests: ['audit/round19/conformance/T5_null_getters.spec.ts',
            'audit/round19/conformance/T1_tep62_item.spec.ts',
            'audit/round18/item/B_tonapi_stack_and_dns.spec.ts', 'tests/R7NftConformance.spec.ts'],
  },

  // ---------------- reserved singles ----------------
  'M18-reserved-transferable': {
    invariant: 'A reserved single is non-transferable (R7-5)',
    file: I,
    find: '            assert (!storage.isReserved) throw ERR_RESERVED;',
    repl: '            // MUTANT: reserved singles are transferable',
    tests: ['tests/R7SeizureChain.spec.ts', 'tests/R7NftIntegrity.spec.ts', 'tests/R8NftLayer.spec.ts'],
  },

  // ------------------------------------------------------------------
  // PRECONDITION-DISARM probes. NOT vulnerabilities — the R16 near-miss shape
  // reproduced deliberately: a change elsewhere makes a paid op refuse BEFORE it
  // begins. `refundAndStop` returns compute exit 0, so any pin whose only success
  // assertion is `exit === 0` stays GREEN while the behaviour it claims to pin
  // never executes. A file that stays green here has pins that are not
  // load-bearing.
  // ------------------------------------------------------------------
  'P1-ops-budget-raised': {
    invariant: 'PRECONDITION: every Reveal underpays and is silently refunded (exit 0)',
    file: R,
    find: 'const REGISTER_COMPUTE_PER_BYTE: int = 2000000;   // 0.002 GRAM/byte',
    repl: 'const REGISTER_COMPUTE_PER_BYTE: int = 2000000000;   // PROBE: 1000x',
    tests: ['tests/CommitReveal.spec.ts', 'tests/BusinessFlows.spec.ts', 'tests/R7UserJourneys.spec.ts',
            'tests/ReferralTraction.spec.ts', 'tests/V7TierBinding.spec.ts', 'tests/AsyncRaces.spec.ts',
            'tests/DnsResolution.spec.ts'],
  },

  'P2-commit-floor-raised': {
    invariant: 'PRECONDITION: every Commit is refused at the floor (refundAndStop, exit 0)',
    file: R,
    find: 'const COMMIT_MIN_VALUE: int = 50000000;   // 0.05 GRAM',
    repl: 'const COMMIT_MIN_VALUE: int = 5000000000;   // PROBE: 5 GRAM',
    tests: ['tests/CommitReveal.spec.ts', 'tests/BusinessFlows.spec.ts', 'tests/R7UserJourneys.spec.ts',
            'tests/AsyncRaces.spec.ts'],
  },

  'P3-bid-floor-raised': {
    invariant: 'PRECONDITION: every PlaceBid is refused at the floor (refundAndStop, exit 0) — the exact R16V-1 near-miss shape',
    file: R,
    special: 'P3',
    tests: ['tests/SinglesAuction.spec.ts', 'tests/AuctionDeep.spec.ts', 'tests/EscrowSafety.spec.ts',
            'audit/round16/fixes/R16_1_clamp.spec.ts'],
  },
};


// ------------------------------------------------------------------
// RE-RUNS with the COMPLETE pin set. The first pass picked test files by
// plausibility; these pick them by grep — every tests/ file that actually
// drives the op. A "nothing went red" verdict is only worth reporting once the
// files that could plausibly have caught it have all been driven.
// ------------------------------------------------------------------
MUTATIONS['M3b-authz-withdrawfees-widened'] = {
  ...MUTATIONS['M3-authz-withdrawfees'],
  invariant: 'WithdrawFees is admin-only — widened to RedTeam, which DOES send it from a stranger',
  tests: ['tests/RedTeam.spec.ts', 'tests/BusinessFlows.spec.ts', 'tests/R10RefundBlackhat.spec.ts'],
};

MUTATIONS['M11b-policy-lock-widened'] = {
  ...MUTATIONS['M11-policy-lock'],
  invariant: 'LockNormalizationPolicy is one-way — widened to every file that locks the policy',
  tests: ['tests/R14Batch1Fixes.spec.ts', 'tests/V7Attestation.spec.ts',
          'tests/SinglesAuction.spec.ts', 'tests/R14Batch2Fixes.spec.ts'],
};

MUTATIONS['M2b-authz-setnftcollection-matrix'] = {
  ...MUTATIONS['M2-authz-setnftcollection'],
  invariant: 'SetNftCollection is admin-only — driven against the OUT-OF-CI R17 authority matrix',
  tests: ['audit/round17/authz/A_registrar_matrix.spec.ts'],
};

MUTATIONS['M18b-reserved-transferable-widened'] = {
  ...MUTATIONS['M18-reserved-transferable'],
  invariant: 'A reserved single is non-transferable — widened to EmojiNft.spec.ts:271, which is the actual pin',
  tests: ['tests/EmojiNft.spec.ts', 'tests/Hardening.spec.ts'],
};

MUTATIONS['M17b-addr-none-widened'] = {
  ...MUTATIONS['M17-addr-none'],
  invariant: 'get_nft_data answers addr_none — widened to every TEP-62 reader spec',
  tests: ['tests/R7NftConformance.spec.ts', 'tests/EmojiNft.spec.ts', 'tests/R11ReadSurface.spec.ts',
          'audit/round19/conformance/T0_states.spec.ts'],
};

// P4 is the SHARPEST form of the R16 near-miss: not "raise a floor so the op
// underpays" (which the suite can dodge by over-funding, as P1 showed for three
// files) but "refuse the op outright, via refundAndStop, which returns compute
// exit 0". Any file whose registrations silently become no-ops and which still
// passes has pins that are not load-bearing on the issuance path.
MUTATIONS['P4-reveal-always-refused'] = {
  invariant: 'PRECONDITION: EVERY Reveal is refused before it does anything (refundAndStop, exit 0)',
  file: R,
  special: 'P4',
  tests: ['tests/BusinessFlows.spec.ts', 'tests/DnsResolution.spec.ts', 'tests/AsyncRaces.spec.ts',
          'tests/V7TierBinding.spec.ts', 'tests/LapsedLifecycle.spec.ts', 'tests/R12ItemRecords.spec.ts',
          'tests/R7Invariants.spec.ts', 'tests/R7UserJourneys.spec.ts', 'tests/EscrowSafety.spec.ts',
          'tests/ReferralTraction.spec.ts'],
};

function applySpecial(id, src) {
  if (id === 'M7') {
    const a = '            val (bidWc, _bidHash) = in.senderAddress.getWorkchainAndHash();';
    if (!src.includes(a)) return null;
    const i = src.indexOf(a);
    const ret = src.indexOf('return;', i);
    const end = src.indexOf('}', ret) + 1;
    return src.slice(0, i) + '            // MUTANT: PlaceBid basechain guard removed' + src.slice(end);
  }
  if (id === 'M8') {
    const t = src.indexOf('ERR_COMMIT_TOO_NEW);');
    if (t < 0) return null;
    const head = src.lastIndexOf('if (', t);
    if (head < 0) return null;
    // `if (X) { ... ERR_COMMIT_TOO_NEW); }`  ->  `if (false && X) { ... }`
    return src.slice(0, head) + 'if (false && ' + src.slice(head + 4);
  }
  if (id === 'M12') {
    if (!src.includes('ERR_NOT_EMOJI_CODEPOINT;')) return null;
    return src.split('return ERR_NOT_EMOJI_CODEPOINT;').join('return 0;  /* MUTANT */');
  }
  if (id === 'M13') {
    // Drop the escrowedTotal ADD on PlaceBid, leaving the SUBTRACT intact — the
    // exact shape a careless refactor produces, and what R17-6's differential
    // fuzz claims to catch.
    const t = src.indexOf('st.escrowedTotal = ((st.escrowedTotal as int) + bid');
    if (t < 0) return null;
    const semi = src.indexOf(';', t);
    return src.slice(0, t) + '/* MUTANT: escrowedTotal increment dropped */' + src.slice(semi + 1);
  }
  if (id === 'M15') {
    // Move the alias opcode. A wallet's real change_dns_record#4eb1f0f9 body no
    // longer matches the union arm and falls through to R17-34's unknown-op
    // refund — exactly what "R20-3 regressed" looks like from outside.
    const a = 'struct (0x4eb1f0f9) ChangeDnsRecord {';
    if (!src.includes(a)) return null;
    return src.split(a).join('struct (0x4eb1f0fa) ChangeDnsRecord {  // MUTANT: alias opcode moved');
  }
  if (id === 'M17') {
    // Revert R17-1's TEP-62 half: both getters return the raw nullable owner in
    // an `address?` slot instead of `any_address`+addr_none.
    let out = src;
    const a1 = 'get fun get_nft_data(): (bool, uint256, address, any_address, cell) {';
    const a2 = 'get fun get_name_data(): (int, any_address, int, int, bool) {';
    if (!out.includes(a1) || !out.includes(a2)) return null;
    out = out.split(a1).join('get fun get_nft_data(): (bool, uint256, address, address?, cell) {  // MUTANT');
    out = out.split(a2).join('get fun get_name_data(): (int, address?, int, int, bool) {  // MUTANT');
    out = out.split('ownerOrNone(storage.owner)').join('storage.owner  /* MUTANT: raw TVM null */');
    out = out.split('ownerOrNone(st.owner)').join('st.owner  /* MUTANT: raw TVM null */');
    if (out === src) return null;
    return out;
  }
  if (id === 'P4') {
    const a = `            if (!found.isFound) {
                refundAndStop(in.senderAddress, msg.queryId, ERR_NO_COMMITMENT);
                return;
            }`;
    if (!src.includes(a)) return null;
    return src.split(a).join(`            if (true) {   // PROBE: every Reveal refused, compute exit 0
                refundAndStop(in.senderAddress, msg.queryId, ERR_NO_COMMITMENT);
                return;
            }`);
  }
  if (id === 'P3') {
    // The exact R16V-1 near-miss shape: every PlaceBid is refused BEFORE it does
    // anything, via refundAndStop — which returns compute exit 0.
    const a = `            if (bid < required) {
                refundAndStop(in.senderAddress, msg.queryId, ERR_BID_TOO_LOW);`;
    if (!src.includes(a)) return null;
    return src.split(a).join(`            if (true) {   // PROBE: every bid refused, exit 0
                refundAndStop(in.senderAddress, msg.queryId, ERR_BID_TOO_LOW);`);
  }
  return null;
}

export function mutateSource(id) {
  const cfg = MUTATIONS[id];
  if (!cfg) throw new Error(`unknown mutation ${id}`);
  const src = readFileSync(join(PRISTINE, cfg.file), 'utf8');
  let out;
  if (cfg.special) {
    out = applySpecial(cfg.special, src);
    if (out === null) throw new Error(`MUTATION ${id}: anchor not found in ${cfg.file}`);
  } else {
    if (!src.includes(cfg.find)) throw new Error(`MUTATION ${id}: anchor not found in ${cfg.file}`);
    out = src.split(cfg.find).join(cfg.repl);
  }
  if (out === src) throw new Error(`MUTATION ${id}: replacement was a no-op`);
  return out;
}

const TARGETS = ['emoji_registrar_v4', 'emoji_resolver_v2', 'emoji_nft_collection',
                 'emoji_nft_item', 'mock_registrar', 'dns_probe', 'dns_parent'];

export async function buildAll() {
  const hashes = {};
  for (const t of TARGETS) {
    const res = await runTolkCompiler({
      entrypointFileName: `${ROOT}/contracts/${t}.tolk`,
      fsReadCallback: (p) => {
        const q = p.startsWith('@stdlib/')
          ? join(ROOT, 'node_modules/@ton/tolk-js/dist/tolk-stdlib', p.slice(8) + (p.endsWith('.tolk') ? '' : '.tolk'))
          : p;
        return readFileSync(q, 'utf-8');
      },
    });
    if (res.status !== 'ok') throw new Error(`COMPILE FAIL ${t}: ${res.message}`);
    writeFileSync(join(ROOT, `build/${t}.boc.b64`), res.codeBoc64);
    hashes[t] = res.codeHashHex.slice(0, 16);
  }
  return hashes;
}

export function resetContracts() {
  rmSync(join(ROOT, 'contracts'), { recursive: true, force: true });
  cpSync(PRISTINE, join(ROOT, 'contracts'), { recursive: true });
}

const arg = process.argv[2];
if (arg === 'list') {
  for (const [k, v] of Object.entries(MUTATIONS)) console.log(`${k}\t${v.tests.join(' ')}`);
} else if (arg === 'tests') {
  console.log(MUTATIONS[process.argv[3]].tests.join('\n'));
} else if (arg === 'alltests') {
  const s = new Set();
  for (const m of Object.values(MUTATIONS)) m.tests.forEach(t => s.add(t));
  console.log([...s].join('\n'));
} else if (arg === 'reset') {
  resetContracts();
  console.log(JSON.stringify(await buildAll()));
} else if (arg) {
  resetContracts();
  writeFileSync(join(ROOT, 'contracts', MUTATIONS[arg].file), mutateSource(arg));
  const hashes = await buildAll();
  console.log(JSON.stringify({ id: arg, invariant: MUTATIONS[arg].invariant,
                               tests: MUTATIONS[arg].tests, hashes }));
}
