// R17 · OPERABILITY — mutation harness for the regression suite.
//
// Compiles a DELIBERATELY BROKEN copy of a contract OUTSIDE the repo tree
// (/tmp/mutrepo) and runs the tests that claim to pin the invariant it broke.
// A pin that stays green on a broken build is a finding.
//
//   node audit/round17/ops/mutate.mjs list
//   node audit/round17/ops/mutate.mjs <id>          # patch + compile, print hashes
//   node audit/round17/ops/mutate.mjs reset         # restore pristine + rebuild
//
// Every mutation is an EXACT anchor replacement and the harness FAILS LOUDLY if
// the anchor is missing, if the replacement is a no-op, or if the mutant does not
// compile — a mutation that silently did nothing would report a false "pin held".
import { readFileSync, writeFileSync, cpSync, rmSync } from 'fs';
import { runTolkCompiler } from '@ton/tolk-js';
import { join } from 'path';

const ROOT = process.env.MUT_ROOT || '/tmp/mutrepo';
const PRISTINE = process.env.MUT_PRISTINE || '/tmp/pristine-contracts';
const R = 'emoji_registrar_v4.tolk';
const I = 'emoji_nft_item.tolk';

export const MUTATIONS = {
  'M1-escrow-outbid-short': {
    invariant: 'Escrow solvency — an outbid bidder is refunded IN FULL (F-1/F-3)',
    file: R,
    find: 'val refundAmount = (prevHigh > spare) ? spare : prevHigh;',
    repl: 'val refundAmount = ((prevHigh > spare) ? spare : prevHigh) - 1000000;  // MUTANT: 1 mGRAM short',
    tests: ['tests/EscrowSafety.spec.ts', 'tests/R9EscrowAdversarial.spec.ts',
            'tests/SinglesAuction.spec.ts'],
  },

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

  'M5-r16-1-clamp': {
    invariant: 'R16-1 — SettleAuction\'s abort refund is clamped to the float',
    file: R,
    find: 'val refundS = ((auc.highBid as int) > spareS) ? spareS : (auc.highBid as int);',
    repl: 'val refundS = (auc.highBid as int);   // MUTANT: R16-1 clamp reverted',
    tests: ['audit/round16/fixes/R16_1_clamp.spec.ts'],
  },

  'M6-r16-2-nonce-gate': {
    invariant: 'R16-2 — an UpdateExpiry for a DIFFERENT issuance still wipes records',
    file: I,
    find: 'if ((!msg.authoritative || !sameIssuance) && !storage.isWithinGrace()) {',
    repl: 'if (!msg.authoritative && !storage.isWithinGrace()) {   // MUTANT: R16-2 gate reverted',
    tests: ['audit/round16/fixes/R16_2_nonce_gate.spec.ts'],
  },

  'M7-r16v1-bid-wc': {
    invariant: 'R16V-1 — PlaceBid refuses a non-basechain bidder',
    file: R,
    special: 'M7',
    tests: ['audit/round16/fixes/R16V_1_bid_workchain.spec.ts'],
  },

  'M8-commit-mindelay': {
    invariant: 'Commit–reveal — a reveal before commitMinDelay is refused (front-running)',
    file: R,
    special: 'M8',
    tests: ['tests/CommitReveal.spec.ts'],
  },

  'M9-commit-not-consumed': {
    invariant: 'Commit–reveal — a commitment is single-use',
    file: R,
    find: `            // consume the commitment (single-use)
            auxR.commitments.delete(cmt);`,
    repl: `            // MUTANT: commitment is NOT consumed`,
    tests: ['tests/CommitReveal.spec.ts'],
  },

  'M10-permanence': {
    invariant: 'Permanence is one-way — a permanent name is never re-issuable',
    file: R,
    find: '        assert(!rec.isPermanent) throw ERR_NAME_UNAVAILABLE;        // never re-issuable',
    repl: '        // MUTANT: permanent names are re-issuable',
    tests: ['tests/R7Invariants.spec.ts', 'tests/LapsedLifecycle.spec.ts', 'tests/BusinessFlows.spec.ts'],
  },

  'M11-policy-lock': {
    invariant: 'Normalization freeze — LockNormalizationPolicy is one-way',
    file: R,
    find: '            assert(!polP.policyLocked) throw ERR_POLICY_LOCKED;',
    repl: '            // MUTANT: a locked policy can be re-published',
    tests: ['tests/V7Namespace.spec.ts', 'tests/Normalization.spec.ts'],
  },

  'M12-canonical-name': {
    invariant: 'Namespace floor — assertCanonicalName rejects non-emoji codepoints (R9-2)',
    file: R,
    special: 'M12',
    tests: ['tests/V7AntiSpoof.spec.ts', 'tests/Normalization.spec.ts', 'tests/R9NamespaceFloor.spec.ts'],
  },

  'M13-attestation-registrar': {
    invariant: 'Attestation binds the registrar address (V7-29, cross-deployment replay)',
    file: R,
    find: '        .storeAddress(contract.getAddress())\n        .storeUint(policyHash, 256)',
    repl: '        .storeUint(policyHash, 256)   // MUTANT: registrar unbound from the preimage',
    tests: ['tests/V7Contracts.spec.ts', 'tests/SecurityAudit.spec.ts'],
  },

  'M14-grace-offbyone': {
    invariant: 'The 90-day grace boundary is exact to the second',
    file: R,
    find: 'const GRACE: int = 7776000;    // 90 days (ENS parity)',
    repl: 'const GRACE: int = 7776001;    // MUTANT: +1 second',
    tests: ['tests/LapsedLifecycle.spec.ts', 'tests/R7Invariants.spec.ts'],
  },

  'M15-reserved-transferable': {
    invariant: 'A reserved single is non-transferable (R7-5)',
    file: I,
    find: '            assert (!storage.isReserved) throw ERR_RESERVED;',
    repl: '            // MUTANT: reserved singles are transferable',
    tests: ['tests/R7SeizureChain.spec.ts', 'tests/R7NftIntegrity.spec.ts', 'tests/R8NftLayer.spec.ts'],
  },

  // ------------------------------------------------------------------
  // PRECONDITION-DISARM probes. These are NOT vulnerabilities — they are the
  // R16 near-miss shape reproduced deliberately: a change elsewhere in the
  // system makes a paid op refuse BEFORE it begins. `refundAndStop` returns
  // compute exit 0, so any pin whose only success assertion is `exit === 0`
  // stays GREEN while the behaviour it claims to pin never executes.
  // A file that stays green here has pins that are not load-bearing.
  // ------------------------------------------------------------------
  'P1-ops-budget-raised': {
    invariant: 'PRECONDITION: every Reveal underpays and is silently refunded (exit 0)',
    file: R,
    find: 'const REGISTER_COMPUTE_PER_BYTE: int = 2000000;   // 0.002 GRAM/byte',
    repl: 'const REGISTER_COMPUTE_PER_BYTE: int = 2000000000;   // PROBE: 1000x',
    tests: ['tests/CommitReveal.spec.ts', 'tests/BusinessFlows.spec.ts', 'tests/SinglesAuction.spec.ts',
            'tests/R7UserJourneys.spec.ts', 'tests/ReferralTraction.spec.ts', 'tests/V7TierBinding.spec.ts',
            'tests/AsyncRaces.spec.ts', 'tests/DnsResolution.spec.ts'],
  },

  'P2-commit-floor-raised': {
    invariant: 'PRECONDITION: every Commit is refused at the floor (refundAndStop, exit 0)',
    file: R,
    find: 'const COMMIT_MIN_VALUE: int = 50000000;   // 0.05 GRAM',
    repl: 'const COMMIT_MIN_VALUE: int = 5000000000;   // PROBE: 5 GRAM',
    tests: ['tests/CommitReveal.spec.ts', 'tests/BusinessFlows.spec.ts', 'tests/R7UserJourneys.spec.ts',
            'tests/AsyncRaces.spec.ts'],
  },

  'M16-sig-window': {
    invariant: 'MAX_SIG_WINDOW bounds an attestation above (R14B1-16, harvested-coupon replay)',
    file: R,
    special: 'M16',
    tests: ['tests/V7Contracts.spec.ts', 'tests/SecurityAudit.spec.ts', 'tests/R14Batch1Fixes.spec.ts'],
  },
};

// The CI-GATE experiment: apply, together, the four things `npm run ci` is
// believed not to cover — the V7-18 admin check on SetNftCollection, and reverts
// of R16-1, R16-2 and R16V-1 (the three fixes whose regression pins live under
// audit/round16/fixes/, which vitest.config.ts does not include).
MUTATIONS['X1-ci-gate'] = {
  invariant: 'Does `npm run ci` (tests/** only) catch V7-18 + reverts of R16-1 / R16-2 / R16V-1?',
  compose: ['M2-authz-setnftcollection', 'M5-r16-1-clamp', 'M7-r16v1-bid-wc', 'M6-r16-2-nonce-gate'],
  tests: ['ALL'],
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
    // disarm the min-delay gate by making the comparison unsatisfiable
    const m = src.match(/if \(nowTime < \(?committedAt[^\n]*\n[^\n]*ERR_COMMIT_TOO_NEW\)/);
    if (m) {
      return src.replace(m[0], m[0].replace('nowTime <', 'false && nowTime <'));
    }
    // fall back: find the guard by its error constant, walk back to the `if`
    const t = src.indexOf('ERR_COMMIT_TOO_NEW);');
    if (t < 0) return null;
    const head = src.lastIndexOf('if (', t);
    return src.slice(0, head) + 'if (false' + src.slice(src.indexOf('(', head) + 1);
  }
  if (id === 'M12') {
    if (!src.includes('ERR_NOT_EMOJI_CODEPOINT;')) return null;
    return src.split('return ERR_NOT_EMOJI_CODEPOINT;').join('return 0;  /* MUTANT */');
  }
  if (id === 'M16') {
    const a = 'assert(msg.sigValidUntil <= nowTime + MAX_SIG_WINDOW) throw ERR_SIG_EXPIRED;';
    if (!src.includes(a)) return null;
    return src.split(a).join('/* MUTANT: sig window unbounded above */');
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
} else if (arg === 'reset') {
  resetContracts();
  console.log(JSON.stringify(await buildAll()));
} else if (arg) {
  resetContracts();
  const cfg = MUTATIONS[arg];
  if (cfg.compose) {
    // Apply several mutations at once. Each is computed against the PRISTINE
    // source, so they must touch disjoint anchors; the harness verifies that by
    // re-checking every anchor survives in the accumulated text.
    const byFile = {};
    for (const id of cfg.compose) {
      const c = MUTATIONS[id];
      byFile[c.file] = byFile[c.file] || readFileSync(join(PRISTINE, c.file), 'utf8');
      const before = byFile[c.file];
      const patched = c.special ? applySpecial(c.special, before)
                                : (before.includes(c.find) ? before.split(c.find).join(c.repl) : null);
      if (patched === null || patched === before) throw new Error(`compose ${arg}: ${id} did not apply`);
      byFile[c.file] = patched;
    }
    for (const [f, txt] of Object.entries(byFile)) writeFileSync(join(ROOT, 'contracts', f), txt);
  } else {
    writeFileSync(join(ROOT, 'contracts', cfg.file), mutateSource(arg));
  }
  const hashes = await buildAll();
  console.log(JSON.stringify({ id: arg, invariant: MUTATIONS[arg].invariant,
                               tests: MUTATIONS[arg].tests, hashes }));
}
