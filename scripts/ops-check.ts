/**
 * ops-check.ts — the operational readiness probe.
 *
 * Everything in here is a number a DEPLOYER needs and the test suite does not
 * produce: code sizes, deploy costs, how the registry dict grows per name, where
 * the account-state ceiling actually lands, and whether an item's rent floor
 * survives a full ten-year term.
 *
 *   npx tsx scripts/ops-check.ts
 *
 * It asserts nothing and gates nothing. It prints the figures and flags the ones
 * that are close to a limit, because a limit you hit in production at 30,000
 * names is not something a green test suite will ever warn you about.
 */
import { readFileSync } from 'node:fs';
import { Cell, beginCell, Address } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2, defaultSigValidUntil, setAttestationClock,
} from '../wrappers/EmojiRegistrarV4';
import { collectionStorageCell, itemAddress, offchainContentCell, uriPrefixCell } from '../wrappers/EmojiNft';
import { resolverStorageCell } from '../wrappers/EmojiResolverV2';

const code = (n: string) => Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));
const GRAM = (n: number) => BigInt(Math.round(n * 1e9));

/** Walk a cell tree once, counting UNIQUE cells (BoC dedups, and so does the
 *  account-state accounting). */
function measure(root: Cell) {
    const seen = new Set<string>();
    let bits = 0, cells = 0, maxDepth = 0;
    const walk = (c: Cell, d: number) => {
        const k = c.hash().toString('hex');
        if (seen.has(k)) return;
        seen.add(k);
        cells++; bits += c.bits.length;
        maxDepth = Math.max(maxDepth, d);
        for (const r of c.refs) walk(r, d + 1);
    };
    walk(root, 0);
    return { cells, bits, maxDepth, bocBytes: root.toBoc().length };
}

const line = (s = '') => console.log(s);
const warn: string[] = [];
const flag = (cond: boolean, msg: string) => { if (cond) warn.push(msg); return cond ? '  <-- CHECK' : ''; };

// =====================================================================
line('=========================================================');
line(' 1. CODE SIZE AND DEPLOY FOOTPRINT');
line('=========================================================');
line('  A contract is billed rent on its code + data for its entire life, and the');
line('  item code is duplicated into EVERY item account. At registry capacity that');
line('  multiplier is the dominant storage cost in the whole system.');
line();
line('  contract                    cells    bits   depth   BoC bytes');
const CONTRACTS = ['emoji_registrar_v4', 'emoji_nft_collection', 'emoji_nft_item', 'emoji_resolver_v2'];
const sizes: Record<string, ReturnType<typeof measure>> = {};
for (const n of CONTRACTS) {
    const m = measure(code(n));
    sizes[n] = m;
    line(`  ${n.padEnd(26)} ${String(m.cells).padStart(5)} ${String(m.bits).padStart(7)} ${String(m.maxDepth).padStart(7)} ${String(m.bocBytes).padStart(11)}`);
}
line();
line(`  MAX BoC in one message is 65535 bytes; largest here is ` +
     `${Math.max(...Object.values(sizes).map((s) => s.bocBytes))} bytes.` +
     flag(Math.max(...Object.values(sizes).map((s) => s.bocBytes)) > 40000, 'a contract BoC is over 40 KB'));

// =====================================================================
line();
line('=========================================================');
line(' 2. INITIAL STORAGE — the genesis cell each contract deploys with');
line('=========================================================');
const admin = new Address(0, Buffer.alloc(32, 0xab));
const signer = keyPairFromSeed(Buffer.alloc(32, 7));
const regData = registrarV2StorageCell({
    admin,
    config: {
        feeDestination: admin, signerPublicKey: signer.publicKey, nftCollection: null,
        prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
        commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [],
    },
    resolvers: [],
});
const colData = collectionStorageCell({
    admin, minter: admin, itemCode: code('emoji_nft_item'),
    collectionContent: offchainContentCell('https://emojiverse.example/collection.json'),
    commonContent: uriPrefixCell('https://emojiverse.example/item/'),
    royalty: { numerator: 5, denominator: 100, destination: admin },
});
const resData = resolverStorageCell({ admin, registrar: admin });
line('  contract                    cells    bits   depth');
for (const [n, d] of [['registrar', regData], ['collection', colData], ['resolver', resData]] as [string, Cell][]) {
    const m = measure(d);
    line(`  ${n.padEnd(26)} ${String(m.cells).padStart(5)} ${String(m.bits).padStart(7)} ${String(m.maxDepth).padStart(7)}`);
}
line();
line('  ROOT CELL BIT BUDGET (1023 max) — the constraint R7-11 had to design around:');
for (const [n, d] of [['registrar', regData], ['collection', colData], ['resolver', resData]] as [string, Cell][]) {
    const s = d.beginParse();
    line(`  ${n.padEnd(14)} ${String(s.remainingBits).padStart(4)} / 1023 bits, ` +
         `${s.remainingRefs} / 4 refs` +
         flag(s.remainingRefs >= 4, `${n} root is at the 4-ref ceiling — no new top-level field can be added`));
}

// =====================================================================
line();
line('=========================================================');
line(' 3. REGISTRY GROWTH — cells per name, and where the ceiling is');
line('=========================================================');
line('  max_acc_state_cells is 65,536 on basechain. The registrar holds every name');
line('  in one account, so this is the hard capacity of the namespace.');
line();

const bc = await Blockchain.create();
bc.now = 1800000000;
    // R14B1-16: MAX_SIG_WINDOW caps attestations at 3600s — quote this chain's clock
    setAttestationClock(bc);
const adminT = await bc.treasury('opsAdmin', { balance: GRAM(2_000_000) });
const kp = keyPairFromSeed(Buffer.alloc(32, 7));
const regStorage = registrarV2StorageCell({
    admin: adminT.address,
    config: {
        feeDestination: adminT.address, signerPublicKey: kp.publicKey, nftCollection: null,
        prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
        commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [],
    },
    resolvers: [],
});
const { contractAddress } = await import('@ton/core');
const registrar = contractAddress(0, { code: code('emoji_registrar_v4'), data: regStorage });
const { internal } = await import('@ton/sandbox');
await bc.sendMessage(internal({
    from: adminT.address, to: registrar, value: GRAM(500000),
    body: beginCell().endCell(), stateInit: { code: code('emoji_registrar_v4'), data: regStorage },
}));

/** Register N distinct names and measure the account state after each batch. */
const SAMPLES = [1, 10, 50, 150, 300];
const seen: { n: number; cells: number; bits: number; gas: number }[] = [];
let registered = 0;
let salt = 1n;
const EMO = [...'\u{1F600}\u{1F601}\u{1F602}\u{1F603}\u{1F604}\u{1F605}\u{1F606}\u{1F607}\u{1F608}\u{1F609}\u{1F60A}\u{1F60B}\u{1F60C}\u{1F60D}\u{1F60E}\u{1F60F}\u{1F610}\u{1F611}\u{1F612}\u{1F613}'];
const nameFor = (i: number) => EMO[i % EMO.length] + EMO[Math.floor(i / EMO.length) % EMO.length];

for (const target of SAMPLES) {
    let lastGas = 0;
    while (registered < target) {
        const name = nameFor(registered);
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const sl = salt++;
        await adminT.send({ to: registrar, value: GRAM(0.1), body: commitBody(commitmentHash(h, sl, adminT.address)) });
        bc.now! += 120;
        const r = await adminT.send({
            to: registrar, value: GRAM(80),
            body: revealBody({
                nameHash: h, salt: sl, emojiCount: 2, numYears: 1, newOwner: adminT.address, name, content,
                signature: signAttestationV2(h, 2, content, kp.secretKey, defaultSigValidUntil(), registrar, adminT.address),
            }),
        });
        for (const t of r.transactions) {
            if (t.inMessage?.info?.dest?.toString() === registrar.toString()) {
                const cp: any = (t.description as any)?.computePhase;
                if (cp?.gasUsed) lastGas = Number(cp.gasUsed);
            }
        }
        registered++;
    }
    const acct = await bc.getContract(registrar);
    const m = measure((acct.account?.account?.storage?.state as any)?.state?.data ?? beginCell().endCell());
    seen.push({ n: registered, cells: m.cells, bits: m.bits, gas: lastGas });
    line(`  ${String(registered).padStart(4)} names -> ${String(m.cells).padStart(5)} state cells, ` +
         `${String(m.bits).padStart(7)} bits, last reveal gas ${lastGas}`);
}

const first = seen[1], last = seen[seen.length - 1];
const cellsPerName = (last.cells - first.cells) / (last.n - first.n);
const baseCells = last.cells - cellsPerName * last.n;
line();
line(`  marginal cost:      ~${cellsPerName.toFixed(2)} state cells per name`);
line(`  fixed overhead:     ~${Math.round(baseCells)} cells`);
const capacity = Math.floor((65536 - baseCells) / cellsPerName);
line(`  PROJECTED CAPACITY: ~${capacity.toLocaleString()} names before max_acc_state_cells (65,536)`);
line(`  gas drift:          ${seen[0].gas} -> ${last.gas} over ${last.n} names ` +
     `(${(((last.gas - seen[0].gas) / seen[0].gas) * 100).toFixed(1)}%)` +
     flag(last.gas > seen[0].gas * 1.5, 'reveal gas grew >50% over the sample — extrapolate before launch'));
line();
line('  NOTE: this is a LINEAR extrapolation from a few hundred names. Dict depth');
line('  grows logarithmically, so the real curve bends. Treat the capacity figure');
line('  as an order of magnitude and confirm it on a private network with a real');
line('  bulk load — see docs/PRIVATE_NETWORK_TESTING.md, phase P3.');

// =====================================================================
line();
line('=========================================================');
line(' 4. ITEM RENT SURVIVAL — can an item pay for its own maximum term?');
line('=========================================================');
line('  Every name gets its own account holding ITEM_MIN_STORAGE (0.05 GRAM) after');
line('  an excesses sweep. The figure below is when that BALANCE RUNS DRY — which is');
line('  NOT when the account freezes. Freezing needs the storage DEBT to exceed');
line('  freeze_due_limit (0.1 GRAM on a default config), which buys roughly 3x');
line('  longer. scripts/p2-rent-freeze.ts separates the three thresholds properly;');
line('  read that before treating any number here as a deadline.');
line();
const ITEM_MIN_STORAGE = 0.05;
const itemM = measure(code('emoji_nft_item'));
const PS = 2 ** 16;
const tenYears = 10 * 31536000;

// Param 18 is a SCHEDULE, not a constant, and mainnet changed rows at
// utime_since = 1777500000 (2026-04-29). An earlier version of this section
// priced only the old row, reported "headroom 0.5x", and flagged a defect that
// does not exist on the schedule the network actually runs. Both rows are shown
// now, because the contrast is the finding: the same account state is either
// comfortably funded or about to freeze depending purely on config.
//
// scripts/rent-model.ts measures REAL deployed item accounts rather than this
// modelled state. Prefer its numbers; this section exists so the deploy probe
// carries the same warning.
const SCHEDULES = [
    { label: 'sandbox / pre-2026-04-29', bit: 1, cell: 500 },
    { label: 'mainnet today (param 18)', bit: 0, cell: 135 },
];
const itemStateCells = itemM.cells + 4;   // code + a small data cell tree
const itemStateBits = itemM.bits + 900;
line(`  item code:            ${itemM.cells} cells, ${itemM.bits} bits`);
line(`  modelled state:       ~${itemStateCells} cells, ~${itemStateBits} bits`);
line(`  item floor:           ${ITEM_MIN_STORAGE.toFixed(4)} GRAM (fixed, no SETCODE)`);
line();
let anyScheduleFails = false;
for (const s of SCHEDULES) {
    const rentPerSec = (itemStateCells * s.cell + itemStateBits * s.bit) / PS;
    const rentTenYears = (rentPerSec * tenYears) / 1e9;
    const years = ITEM_MIN_STORAGE / (rentTenYears / 10);
    if (years < 10) anyScheduleFails = true;
    line(`  ${s.label.padEnd(26)} 10y rent ~${rentTenYears.toFixed(4)} GRAM -> ` +
         `balance dry at ${years.toFixed(1)} years` +
         (years < 10 ? '   <-- inside a 10y term' : ''));
}
line();
line('  On the schedule mainnet runs TODAY there is ~3.5x headroom over a 10-year');
line('  term even on the strict balance-dry reading. On the previous schedule the');
line('  balance ran dry at ~5.4 years — but the item still answered get methods');
line('  until its debt crossed freeze_due_limit, around 3x later. What it LOST at');
line('  the dry point was the ability to fund processing of its own messages.');
line('  THE STANDING RISK IS THE SCHEDULE, NOT THE NUMBER: if cell_price_ps returns');
line('  above ~472 the reserve stops covering a full term, and it cannot be raised.');
flag(anyScheduleFails, 'item rent depends on config param 18 — put it on the monitoring list');
line();
line('  CAVEAT THAT MATTERS: sandbox does not accrue storage across a bc.now jump at');
line('  all, so this is account state x a price table, not a measurement. Confirm');
line('  against a real validator — P2 in docs/PRIVATE_NETWORK_TESTING.md.');

// =====================================================================
line();
line('=========================================================');
line(' 5. DEPLOY CONFIG — what the genesis cell commits to');
line('=========================================================');
const colM = measure(colData);
line(`  collection genesis:   ${colM.cells} cells / ${colM.bocBytes} BoC bytes`);
line(`  item address derives from: collection address + nameHash`);
const sample = itemAddress(code('emoji_nft_item'), regNameHash('\u{1F680}\u{1F319}'),
                           contractAddress(0, { code: code('emoji_nft_collection'), data: colData }));
line(`  sample item address:  ${sample.toString()}`);
line();
line('  Changing ANY of: item code, collection content, common content, royalty,');
line('  admin, minter, or vanity salt moves the collection address and therefore');
line('  every item address. Mine the vanity salt LAST.');

// =====================================================================
line();
line('=========================================================');
line(' SUMMARY');
line('=========================================================');
if (warn.length === 0) {
    line('  No figure is close to a limit on the default config.');
} else {
    for (const w of warn) line(`  CHECK: ${w}`);
}
line();
line('  What this probe CANNOT tell you, and a private network can:');
line('   · real storage rent accrual over wall-clock time (P2)');
line('   · real gas at 10k+ names, with real dict depth (P3)');
line('   · whether a real wallet resolves the name through a real DNS root (P1)');
line('   · behaviour across shard boundaries and message reordering (P4)');
line('  See docs/PRIVATE_NETWORK_TESTING.md.');
