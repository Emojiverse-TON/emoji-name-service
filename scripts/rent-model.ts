/**
 * rent-model.ts — can an NFT item pay its own storage rent for a full term?
 *
 *   npx tsx scripts/rent-model.ts
 *
 * WHY THIS SCRIPT EXISTS SEPARATELY FROM THE TEST SUITE
 * ----------------------------------------------------
 * `@ton/sandbox` never charges storage. `bc.now += YEAR` is free, so every
 * lifecycle test in this repo is economically silent — 606 green tests say
 * nothing at all about whether an account can survive its own term.
 *
 * THE TRAP THIS SCRIPT EXISTS TO DOCUMENT
 * ---------------------------------------
 * Config param 18 is a SCHEDULE, not a constant, and mainnet changed rows at
 * utime_since = 1777500000 (2026-04-29):
 *
 *   row              bit_price_ps   cell_price_ps   0.05 GRAM lasts
 *   utime 0          1              500             5.7 years   <- sandbox
 *   utime 1777500000 0              135             35 years    <- mainnet today
 *
 * IMPORTANT, and corrected after writing scripts/p2-rent-freeze.ts: the figures
 * below are when the BALANCE RUNS DRY, not when the account FREEZES. An account
 * with no balance keeps its state, keeps answering get methods, and accrues a
 * storage debt; it freezes only once that debt exceeds freeze_due_limit. On a
 * default config that is roughly 3x further out, so a swept item survives a
 * 10-year term on BOTH rows.
 *
 * The dry point is still a real event: from then on the item cannot pay to
 * process its own messages, so a minimally-funded transfer or ResyncOwner may
 * fail. It is just not the same as the NFT disappearing.
 *
 * Same contract, same account state, same arithmetic, opposite conclusion. Both
 * rows are printed below on purpose. The lesson is not the number — it is that a
 * figure derived from an emulator's price table is not a fact about the network.
 *
 * ===========================================================================
 * R30-C1. THIS SCRIPT REPORTED THE SAME ACCOUNT SIZE FOR ALL FOUR CASES,
 * INCLUDING THE ONE LABELLED "WORST CASE", BECAUSE IT NEVER WROTE A RECORD.
 * ===========================================================================
 * Cases A-D varied the BALANCE (mint / swept / renewed) and nothing else, so
 * every row printed an identical `49 cells, 18266 bits` and the "worst case"
 * measured a bare item — while the state a real holder can put on an item is
 * roughly TRIPLE that. Rent is (cells x cell_price + bits x bit_price), so a
 * model that never grows `cells` is a model of the wrong contract.
 *
 * Three things were needed to make the worst case real, and each one matters:
 *
 *   1. THE 110-BYTE NAME. `label` is stored in the item (R20), so the byte-heaviest
 *      label the normalizer accepts is part of the account. `MAX_NAME_BYTES` is
 *      110 and it is reachable: three tag-sequence flags (28 B each) plus two
 *      more units.
 *   2. EIGHT MAXIMUM RECORDS. `MAX_CATEGORIES_PER_NAME` is 8 and each record may
 *      be 4 cells / 4,092 bits (`MAX_RECORD_CELLS` / `MAX_RECORD_TOTAL_BITS`).
 *   3. THE RECORDS MUST BE DISTINCT. This is the trap that would have made a
 *      "fixed" model wrong in the same direction: cells are content-addressed, so
 *      eight copies of one record deduplicate to FOUR cells in the account, not
 *      thirty-two. Filling eight categories with the same payload understates the
 *      worst case by 28 cells. Every record below carries its category in its
 *      first 256 bits precisely so no two share a hash.
 *   4. SWEPT BY A SELF-TRANSFER. A transfer to a NEW owner wipes the records
 *      (`keptRecords = ownerChanged ? 0 : recordCount`), so the only way to hold
 *      eight records AND a swept-to-reserve balance is a transfer to yourself.
 *
 * THE STANDING RISK
 * -----------------
 * Param 18 is governance-settable and has moved once already. ITEM_MIN_STORAGE
 * is 0.05 GRAM, fixed, with no SETCODE to raise it. If cell_price_ps returns
 * above ~472 (with bit_price_ps 0), a swept item stops covering a 10-year term.
 * Monitor param 18. `scripts/net-config.ts` prints the exact trigger.
 */
import { readFileSync } from 'node:fs';
import { Cell, beginCell, contractAddress } from '@ton/core';
import { Blockchain, internal } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2, defaultSigValidUntil, setAttestationClock,
    setNftCollectionBody, addResolverBody, renewV2Body,
} from '../wrappers/EmojiRegistrarV4';
import {
    collectionStorageCell, itemAddress, offchainContentCell, uriPrefixCell, transferBody,
    announceMinterBody, itemSetRecordBody } from '../wrappers/EmojiNft';
import { resolverStorageCell } from '../wrappers/EmojiResolverV2';
import { normalizeEmojiName } from '../wrappers/normalization';
import { createHash } from 'node:crypto';

const code = (n: string) => Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));
const G = (n: number) => BigInt(Math.round(n * 1e9));

/** Both rows of param 18. Do not delete the first one — the contrast IS the result. */
const SCHEDULES = [
    { label: 'sandbox / pre-2026-04-29', bit: 1, cell: 500 },
    { label: 'mainnet today (param 18)', bit: 0, cell: 135 },
];
const PS = 2 ** 16;
const YEAR = 31536000;
/**
 * `freeze_due_limit` (config param 21), in nanograms. 0.1 GRAM on the localnet
 * P0 measured; `scripts/p2-rent-freeze.ts` reads it from the live config. It is
 * here so the DRY horizon and the FREEZE horizon are printed side by side —
 * quoting one as the other is R30-C1's second half.
 */
const FREEZE_DUE_LIMIT = 0.1 * 1e9;

const bc = await Blockchain.create();
bc.now = 1800000000;
    // R14B1-16: MAX_SIG_WINDOW caps attestations at 3600s — quote this chain's clock
    setAttestationClock(bc);
const admin = await bc.treasury('a', { balance: G(500000) });
const kp = keyPairFromSeed(Buffer.alloc(32, 7));

const regData = registrarV2StorageCell({
    admin: admin.address,
    config: {
        feeDestination: admin.address, signerPublicKey: kp.publicKey, nftCollection: null,
        prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
        commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [],
    },
    resolvers: [],
});
const registrar = contractAddress(0, { code: code('emoji_registrar_v4'), data: regData });
const colData = collectionStorageCell({
    admin: admin.address, minter: registrar, itemCode: code('emoji_nft_item'),
    collectionContent: offchainContentCell('https://e.example/c.json'),
    commonContent: uriPrefixCell('https://e.example/i/'),
    royalty: { numerator: 5, denominator: 100, destination: admin.address },
});
const collection = contractAddress(0, { code: code('emoji_nft_collection'), data: colData });
const resData = resolverStorageCell({ admin: admin.address, registrar });
const resolver = contractAddress(0, { code: code('emoji_resolver_v2'), data: resData });

for (const [addr, c, d] of [[registrar, 'emoji_registrar_v4', regData],
                            [collection, 'emoji_nft_collection', colData],
                            [resolver, 'emoji_resolver_v2', resData]] as any[]) {
    await bc.sendMessage(internal({
        from: admin.address, to: addr, value: G(50),
        body: beginCell().endCell(), stateInit: { code: code(c), data: d },
    }));
}
await admin.send({ to: registrar, value: G(0.2), body: setNftCollectionBody(collection) });
// R24-4: staging is only half the wiring — the collection must acknowledge.
await admin.send({ to: collection, value: G(0.2), body: announceMinterBody() });
await admin.send({ to: registrar, value: G(0.2), body: addResolverBody(resolver) });

async function buy(name: string, salt: bigint, years: number) {
    // R30-C1: emojiCount was hard-coded to 2, which silently limited this script
    // to two-unit names — the 110-byte case below is five units and would have
    // been refused 445 by `assertCanonicalName`. Derive it from the normalizer,
    // which is the same source the contract's own walk agrees with.
    const norm = normalizeEmojiName(name);
    if (!norm.ok) throw new Error(`"${name}" is not registrable: ${norm.reason}`);
    const canonical = norm.canonical;
    const h = regNameHash(canonical), content = uriSuffixCell(canonical);
    await admin.send({ to: registrar, value: G(0.1), body: commitBody(commitmentHash(h, salt, admin.address)) });
    bc.now! += 120;
    await admin.send({
        to: registrar, value: G(300),
        body: revealBody({
            nameHash: h, salt, emojiCount: norm.emojiCount, numYears: years, newOwner: admin.address,
            name: canonical, content,
            signature: signAttestationV2(h, norm.emojiCount, content, kp.secretKey,
                                         defaultSigValidUntil(), registrar, admin.address),
        }),
    });
    return h;
}

/**
 * THE BYTE-HEAVIEST LABEL THE NORMALIZER ACCEPTS: exactly `MAX_NAME_BYTES`.
 *
 * Three England tag-sequence flags at 28 bytes each (8 code points: base +
 * 6 tags + terminator, all 4 bytes) plus 🏃‍♀️‍➡️ (22) plus 🀄 (4) = 110 in five
 * units, inside `MAX_EMOJI_COUNT` 7. Found by an exhaustive walk of the frozen
 * table rather than guessed; `scripts/rent-model.ts --name` prints it.
 */
const MAX_BYTE_NAME =
    '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'.repeat(3)
    + '\u{1F3C3}\u{200D}\u{2640}\u{FE0F}\u{200D}\u{27A1}\u{FE0F}'
    + '\u{1F004}';

/**
 * A record at the exact contract bound: 4 cells / 4,092 bits
 * (`MAX_RECORD_CELLS` / `MAX_RECORD_TOTAL_BITS`), i.e. a 1,023-bit root with
 * three 1,023-bit refs.
 *
 * `seed` is written into the first 256 bits of every cell so that records for
 * different categories are DIFFERENT CELLS. Without that, the account
 * deduplicates: eight identical records occupy 4 cells, not 32, and the model
 * understates the worst case by 28 cells. That is not a hypothetical — it is what
 * the obvious implementation of this helper does.
 */
function maxRecord(seed: bigint): Cell {
    const leaf = (n: number) => {
        const b = beginCell().storeUint(seed, 256).storeUint(BigInt(n), 8);
        while (b.bits + 64 <= 1023) b.storeUint(0xA5A5A5A5A5A5A5A5n, 64);
        while (b.bits < 1023) b.storeUint(0, 1);
        return b.endCell();
    };
    const root = beginCell().storeUint(seed, 256).storeUint(0xFFn, 8);
    while (root.bits + 64 <= 1023) root.storeUint(0x5A5A5A5A5A5A5A5An, 64);
    while (root.bits < 1023) root.storeUint(0, 1);
    return root.storeRef(leaf(1)).storeRef(leaf(2)).storeRef(leaf(3)).endCell();
}

const catOf = (s: string) => BigInt('0x' + createHash('sha256').update(s, 'utf8').digest('hex'));
const CATEGORIES = ['wallet', 'site', 'storage', 'c4', 'c5', 'c6', 'c7', 'c8'].map(catOf);

/**
 * Fill `n` of the item's 8 record slots with maximum-size records.
 * `distinct: false` writes the SAME payload to every slot, which is the
 * deduplicating case kept as a control.
 */
async function fillRecords(h: bigint, n: number, distinct = true) {
    const item = itemAddress(code('emoji_nft_item'), h, collection);
    for (let i = 0; i < n; i++) {
        const r = await admin.send({
            to: item, value: G(2),
            body: itemSetRecordBody({ category: CATEGORIES[i], record: maxRecord(distinct ? BigInt(i + 1) : 1n) }),
        });
        const tx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(item));
        const exit = (tx?.description as any)?.computePhase?.exitCode;
        if (exit !== 0) throw new Error(`SetRecord ${i} failed: exit ${exit} — the model is not measuring what it claims`);
    }
}

/** Sweep the item to its reserve WITHOUT wiping the records: transfer to self. */
async function selfTransferSweep(h: bigint) {
    await admin.send({
        to: itemAddress(code('emoji_nft_item'), h, collection), value: G(1),
        body: transferBody({ newOwner: admin.address, responseDestination: admin.address, forwardTonAmount: 0n }),
    });
}

function measure(root: Cell, seen = new Set<string>()) {
    let bits = 0, cells = 0;
    const walk = (c: Cell) => {
        const k = c.hash().toString('hex'); if (seen.has(k)) return;
        seen.add(k); cells++; bits += c.bits.length; c.refs.forEach(walk);
    };
    walk(root); return { cells, bits };
}

async function report(label: string, h: bigint) {
    const addr = itemAddress(code('emoji_nft_item'), h, collection);
    const acct = await bc.getContract(addr);
    const st: any = (acct.account?.account?.storage?.state as any)?.state;
    // R30-C1: code and data are measured with a SHARED `seen` set. Measured
    // separately they were 49 cells; the item's code and data share no cells
    // today, but a data cell that happens to equal a code cell would have been
    // counted twice, and the point of this script is that dedup is real.
    const seen = new Set<string>();
    const cm = measure(st?.code ?? beginCell().endCell(), seen);
    const dm = measure(st?.data ?? beginCell().endCell(), seen);
    const cells = cm.cells + dm.cells, bits = cm.bits + dm.bits;
    const bal = acct.balance;
    console.log(`  ${label}`);
    console.log(`     account state : ${cells} cells, ${bits} bits ` +
                `(code ${cm.cells}c/${cm.bits}b + data ${dm.cells}c/${dm.bits}b)`);
    console.log(`     balance       : ${(Number(bal) / 1e9).toFixed(6)} GRAM`);
    const out: Record<string, number> = {};
    const frozen: Record<string, number> = {};
    for (const s of SCHEDULES) {
        const rps = (cells * s.cell + bits * s.bit) / PS;
        const years = Number(bal) / rps / YEAR;
        // R30-C1: the FREEZE horizon, printed next to the dry one so the two can
        // never again be quoted as each other. `freeze_due_limit` is 0.1 GRAM on
        // the P0 localnet reading (param 21); scripts/p2-rent-freeze.ts reads it.
        const freeze = (Number(bal) + FREEZE_DUE_LIMIT) / rps / YEAR;
        out[s.label] = years; frozen[s.label] = freeze;
        console.log(`     ${s.label.padEnd(26)} ${((rps * YEAR) / 1e9).toFixed(6)} GRAM/yr -> ` +
                    `dry at ${years.toFixed(2)} y, frozen at ${freeze.toFixed(2)} y` +
                    (years < 10 ? '   <-- DRY inside a 10y term' : '') +
                    (freeze < 10 ? '   <-- FROZEN inside a 10y term' : ''));
    }
    console.log();
    return { bal, cells, bits, years: out, freeze: frozen };
}

console.log('ITEM RENT — measured on real deployed item accounts, priced on BOTH param-18 rows\n');

// MAX_YEARS is 5 per registration; a 10-year horizon is reached by renewing.
const h1 = await buy('\u{1F680}\u{1F319}', 1n, 5);
await report('A. freshly minted, 5-year term, never touched', h1);

// A transfer that names a response destination sweeps the item to its reserve.
// This is what every wallet and marketplace does, so it is the normal case.
const bob = await bc.treasury('bob');
await admin.send({
    to: itemAddress(code('emoji_nft_item'), h1, collection), value: G(1),
    body: transferBody({ newOwner: bob.address, responseDestination: admin.address, forwardTonAmount: 0n }),
});
await report('B. after ONE transfer naming a response destination (swept to reserve)', h1);

// A renewal pushes EXPIRY_VALUE to the collection, which forwards to the item.
const h2 = await buy('\u{1F525}\u{1F40D}', 2n, 1);
await admin.send({ to: registrar, value: G(60), body: renewV2Body({ nameHash: h2, numYears: 1 }) });
await report('C. 1-year term, after one renewal (the top-up path)', h2);

// D. A short name with a full 10-year horizon, swept by a transfer to a NEW
// owner. This wipes the records, which is why it is NOT the worst case — the
// case that used to be labelled "WORST CASE" is this one.
const h3 = await buy('\u{1F48E}\u{1F31F}', 3n, 5);
await admin.send({ to: registrar, value: G(120), body: renewV2Body({ nameHash: h3, numYears: 5 }) });
await admin.send({
    to: itemAddress(code('emoji_nft_item'), h3, collection), value: G(1),
    body: transferBody({ newOwner: bob.address, responseDestination: admin.address, forwardTonAmount: 0n }),
});
await report('D. 10-year horizon, then a SALE (records wiped by the owner change)', h3);

// ---------------------------------------------------------------------------
// E-G. THE CASES R30-C1 ADDED. Everything above holds 0 records; a holder can
// legally put eight maximum records and a 110-byte label on an item, and rent is
// charged on that state, not on the state a bare mint happens to have.
// ---------------------------------------------------------------------------
const h4 = await buy(MAX_BYTE_NAME, 4n, 5);
await report('E. the 110-byte name, freshly minted, no records', h4);

await fillRecords(h4, 8, true);
await report('F. + EIGHT DISTINCT maximum records (8 x 4 cells / 4,092 bits)', h4);

await selfTransferSweep(h4);
const worst = await report('G. WORST CASE: 110-byte name, 8 max records, swept to the reserve', h4);

// The control that proves the DISTINCTNESS in F is load-bearing rather than
// decorative. Both rows below carry the SAME two-emoji label and the same eight
// filled slots, so the ONLY difference is whether the eight payloads are equal —
// which isolates the dedup effect at exactly 8x4 - 4 = 28 cells. (Comparing H
// against G instead would fold in the label difference and read 30, which is the
// kind of near-miss that makes a number look measured when it is not.)
const h5 = await buy('\u{1F984}\u{1F438}', 5n, 5);
await fillRecords(h5, 8, true);
const ctlDistinct = await report('H1. CONTROL, 2-emoji label + eight DISTINCT max records', h5);

const h6 = await buy('\u{1F436}\u{1F431}', 6n, 5);
await fillRecords(h6, 8, false);
const ctlSame = await report('H2. CONTROL, 2-emoji label + eight IDENTICAL max records', h6);

// ---------------------------------------------------------------------------
// I. AND DOES THE SANDBOX CHARGE ANY OF IT? MEASURED, NOT ASSERTED.
// ---------------------------------------------------------------------------
// This script used to close by saying "Sandbox does NOT charge storage across a
// bc.now jump, so nothing above is OBSERVED". Half of that is false: the sandbox
// DOES run a storage phase, and it uses the config-18 row in `bc.config`. What
// it does not do is charge for wall-clock time that passes without a transaction
// — the debt is settled the next time a message reaches the account. So a jump
// followed by a poke is charged, and that is measurable right here.
console.log('  I. the sandbox\'s own storage phase, over a 10-year clock jump');
bc.now! += 10 * YEAR;
for (const [what, h, predicted] of [
    ['bare item  (case B)', h1, 0.003183 * 10],
    ['worst case (case G)', h4, worst.years['mainnet today (param 18)'] > 0
        ? Number(worst.bal) / 1e9 / worst.years['mainnet today (param 18)'] * 10 : 0],
] as [string, bigint, number][]) {
    const probe = itemAddress(code('emoji_nft_item'), h, collection);
    const before = (await bc.getContract(probe)).balance;
    const poke = await admin.send({ to: probe, value: G(0.05), body: beginCell().endCell() });
    const tx: any = poke.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(probe));
    const charged = tx?.description?.storagePhase?.storageFeesCollected ?? 0n;
    console.log(`     ${what}  storage_fees_collected ${(Number(charged) / 1e9).toFixed(6)} GRAM`
              + `  (model predicts ${predicted.toFixed(6)})`);
    console.log(`     ${' '.repeat(what.length)}  balance ${(Number(before) / 1e9).toFixed(6)} -> `
              + `${(Number((await bc.getContract(probe)).balance) / 1e9).toFixed(6)}`
              + ` (the 0.05 poke is included)`);
}
console.log();

console.log('READING');
console.log(`  The worst case is G, not D: a 110-byte label with eight maximum records,`);
console.log(`  swept to its ${(Number(worst.bal) / 1e9).toFixed(4)} GRAM reserve by a transfer to ITSELF — a sale to`);
console.log(`  anyone else wipes the records and drops the state back to D's.`);
console.log(`    G   ${worst.cells} cells / ${worst.bits} bits`);
console.log(`    H1  ${ctlDistinct.cells} cells / ${ctlDistinct.bits} bits   eight DISTINCT records, 2-emoji label`);
console.log(`    H2  ${ctlSame.cells} cells / ${ctlSame.bits} bits   the SAME eight slots, IDENTICAL payloads`);
console.log(`        Content-addressing deduplicates them: ${ctlDistinct.cells - ctlSame.cells} cells of difference`);
console.log(`        (8 records x 4 cells = 32, deduplicated to 4). A model that fills all`);
console.log(`        eight slots with one payload understates the worst case by exactly that.`);
console.log();
for (const s of SCHEDULES) {
    console.log(`  ${s.label.padEnd(26)} G dry at ${worst.years[s.label].toFixed(2)} y, `
              + `frozen at ${worst.freeze[s.label].toFixed(2)} y`);
}
console.log();
console.log('  THE TWO HORIZONS ARE NOT THE SAME NUMBER AND MUST NOT BE QUOTED AS EACH');
console.log('  OTHER. On the row mainnet runs today the worst case is decades clear of a');
console.log('  10-year term. On a param-18 REVERT to row 0 the balance runs DRY inside the');
console.log('  term — from that point the item cannot pay to process its own messages, so a');
console.log('  minimally-funded transfer or ResyncOwner may fail — while the account itself');
console.log('  survives, because FREEZING needs the debt to exceed freeze_due_limit (0.1');
console.log('  GRAM) and that is a further ~2 years out. Run scripts/p2-rent-freeze.ts');
console.log('  --selftest for the three thresholds read from a live config.');
console.log();
console.log('  AUDIT_R25_BROAD_SWEEP quoted the FREEZE horizon of a bare item as if it were');
console.log('  the dry horizon of the worst case. Both halves of that were wrong.');
console.log();
console.log('  SO THE STANDING RISK IS THE SCHEDULE, NOT THE NUMBER.');
console.log('  Param 18 is governance-settable and has moved once. If cell_price_ps returns');
console.log('  above ~472, a 0.05 GRAM reserve stops covering a 10-year term and there is NO');
console.log('  SETCODE to raise it. Put param 18 on the monitoring list.');
console.log();
console.log('  What the sandbox gives you is a REAL storage phase on a real price table');
console.log('  (section I above measures it), not a real network: no validator ever votes');
console.log('  param 18 here, and nothing accrues without a transaction to settle it. P2 in');
console.log('  docs/PRIVATE_NETWORK_TESTING.md measures it against a real validator.');
