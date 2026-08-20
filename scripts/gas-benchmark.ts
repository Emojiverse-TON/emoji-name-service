// gas-benchmark.ts — WHAT DOES EACH HANDLER ACTUALLY COST, AND HAS IT MOVED?
//
//   npx tsx scripts/gas-benchmark.ts            # measure, print, WRITE the snapshot
//   npx tsx scripts/gas-benchmark.ts --check     # measure and DIFF against the snapshot
//   npm run bench:gas   /   npm run bench:gas:check
//
// The original job of this file was one number: assertCanonicalName walks every
// byte of the name twice (skin-tone pattern, then the 13 blocked-confusable
// ranges), so registration cost is O(bytes) and the worst case is a name at
// MAX_NAME_BYTES (110 since R24-3). That measurement is still here and still
// printed.
//
// ===========================================================================
// R26-3. THE SNAPSHOT, AND WHY MEASURING WITHOUT COMMITTING WAS NOT ENOUGH.
// ===========================================================================
//
// `npm run bench:gas` existed and nothing kept its output. So the numbers were
// re-derived by whoever happened to run it, compared against nothing, and
// forgotten. That is a gap with a specific shape:
//
//   EVERY FUNDING CONSTANT IS BAKED INTO AN IMMUTABLE CONTRACT. MINT_HOP_GAS,
//   PUSH_TERM_GAS, REGISTER_COMPUTE_PER_BYTE, ADMIN_COMPUTE_BUDGET,
//   MIN_TRANSFER_GAS — none of them can be changed after deploy, and each one
//   was sized against a gas figure measured once.
//
//   The specs that guard them assert per-case bounds with slack in them
//   (audit/round23/calibration/C1_funding_census.spec.ts asserts "the mint hop
//   cost LESS than MINT_HOP_GAS", not "cost this"). Slack is correct for a
//   single assertion and useless against a UNIFORM move: a @ton/tolk-js bump
//   that makes every handler 10-20 % more expensive slides under all of them at
//   once, because each one individually still fits. Nothing anywhere would print
//   a number that changed.
//
// So: a committed per-handler snapshot, and a `--check` mode that diffs against
// it. Same shape as the two gates this repo already trusts — `verify:hashes`
// (fresh compile vs the published table) and `check:table` (the frozen emoji
// enumeration vs what this runner's ICU produces).
//
// ---------------------------------------------------------------------------
// THE STALE-SNAPSHOT REFUSAL, COPIED FROM scripts/tsa-gate.mjs (R22-2).
// ---------------------------------------------------------------------------
// A ratchet measured against a different build is not a loose ratchet, it is an
// UNVERIFIED one, and passing it is a green tick that means nothing. tsa-gate
// learned that the hard way — R22 moved two of four code hashes for two integer
// literals and the committed ceilings kept passing — and its answer is to record
// the code hash each number was measured against and REFUSE when they differ.
//
// This file does the same, on two axes, with two different remedies:
//
//   CODE HASHES differ  the contracts changed. The deltas below are meaningless
//                       (they compare two different programs). Re-measure and
//                       commit, deliberately, alongside the contract change.
//   ENVIRONMENT differs @ton/tolk-js, @ton/sandbox, @ton/core or the emulator's
//                       config cell moved. THIS IS THE EVENT THE SNAPSHOT EXISTS
//                       FOR. Re-measure and commit — and read the diff first,
//                       because a toolchain bump that moves gas is a change to
//                       the funding headroom of contracts that cannot be
//                       redeployed.
//
// Neither refusal ever re-baselines silently. `--check` only ever reads.
//
// ---------------------------------------------------------------------------
// THE THRESHOLD: 1 %, WITH A 100-GAS FLOOR.
// ---------------------------------------------------------------------------
// Sandbox gas is DETERMINISTIC for a fixed (bytecode, emulator, config) triple —
// it is a VM step count, not a fee — so the honest tolerance is near zero and
// the only reason for any band at all is emulator-internal churn that carries no
// signal. Two things fix the numbers:
//
//   * the salt below is derived from the name, not from Math.random(). It used
//     to be random, and that alone made consecutive runs of THIS FILE differ by
//     100 gas on three of the five rows — the commitment is a dictionary key, so
//     a random key changes the trie path DICTSET takes. A benchmark that cannot
//     reproduce itself cannot be a baseline.
//   * `bc.now` is pinned, so nothing depends on wall-clock.
//
// 1 % is an order of magnitude below the 10-20 % uniform drift this exists to
// catch, and comfortably above nothing. The 100-gas absolute floor exists for
// the small handlers: the smallest row measured here is the item's mint hop at
// 3,485 gas, where 1 % is 35 gas and one extra VM step would flap the gate. The
// floor gives that row ~2.9 % and leaves the largest (639,557, the 100-byte
// registrar walk) at a flat 1 % — i.e. ~6,400 gas, against the ~64,000 a 10 %
// toolchain drift would move it. Verified reproducible: two consecutive runs of
// this file produce byte-identical `handlers` and `derived` blocks.
//
//   · re-run this after ANY change to assertCanonicalName, and commit the diff.

import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, beginCell, Cell, contractAddress, toNano } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    signAttestationV2, defaultSigValidUntil, setAttestationClock, regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    renewV2Body, setNftCollectionBody, addResolverBody, MAX_NAME_BYTES,
} from '../wrappers/EmojiRegistrarV4';
import { collectionStorageCell, offchainContentCell, uriPrefixCell, announceMinterBody,
         itemAddress, transferBody, itemSetRecordBody } from '../wrappers/EmojiNft';
import { resolverStorageCell, CATEGORY_WALLET, walletRecordCell } from '../wrappers/EmojiResolverV2';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
// GAS_SNAPSHOT points this at another file. The ONLY reason it exists is so the
// negative controls in audit/round16/offchain/deployTrust.spec.ts can drive the
// three refusals against a perturbed COPY — a gate nobody has watched refuse is
// not a gate, and watching this one refuse must not mean editing the committed
// baseline. CI never sets it.
const SNAPSHOT = process.env.GAS_SNAPSHOT ?? join(REPO, 'audit/round26/gas-snapshot.json');
const CHECK = process.argv.includes('--check');

/** the four artifacts whose bytecode every number below is a property of */
const CONTRACTS = ['emoji_registrar_v4', 'emoji_nft_collection',
                   'emoji_nft_item', 'emoji_resolver_v2'] as const;

const code = (n: string) => Cell.fromBase64(readFileSync(join(REPO, `build/${n}.boc.b64`), 'utf-8'));
/** 16 hex chars, upper case — the form README_BACKEND.md and deployPlan quote. */
const shortHash = (c: Cell) => c.hash().toString('hex').slice(0, 16).toUpperCase();
/** the version actually INSTALLED, not the range package.json asks for. */
const installed = (pkg: string) => {
    try { return JSON.parse(readFileSync(join(REPO, 'node_modules', pkg, 'package.json'), 'utf8')).version; }
    catch { return '(not installed)'; }
};

/** Total compute gas burned by every VM phase in a transaction tree. */
function gasOf(res: any): bigint {
    let g = 0n;
    for (const tx of res.transactions) {
        const c = (tx.description as any)?.computePhase;
        if (c?.type === 'vm') g += BigInt(c.gasUsed ?? 0);
    }
    return g;
}
/** Gas burned by ONE address's compute phases inside a transaction tree.
 *  This is the per-handler number: the tree is the scenario, the address is the
 *  handler that ran, and summing the two separately is what makes a hop that got
 *  more expensive visible instead of averaged away. */
function gasAt(res: any, addr: Address): bigint {
    let g = 0n;
    for (const tx of res.transactions) {
        if (tx.inMessage?.info?.dest?.toString() !== addr.toString()) continue;
        const c = (tx.description as any)?.computePhase;
        if (c?.type === 'vm') g += BigInt(c.gasUsed ?? 0);
    }
    return g;
}
function feesOf(res: any): bigint {
    let f = 0n;
    for (const tx of res.transactions) f += tx.totalFees.coins;
    return f;
}

interface Measurement {
    /** handler id -> compute gas. THE SNAPSHOT. */
    handlers: Record<string, number>;
    /** numbers derived from the handlers, checked with the same threshold */
    derived: Record<string, number>;
    codeHashes: Record<string, string>;
    environment: Record<string, string>;
    /** rows for the human table, not part of the diff */
    print: string[];
}

async function measure(): Promise<Measurement> {
    const handlers: Record<string, number> = {};
    const print: string[] = [];
    const bc = await Blockchain.create();
    bc.now = 1800000000;
    // R14B1-16: MAX_SIG_WINDOW caps attestations at 3600s — quote this chain's clock
    setAttestationClock(bc);
    const admin = await bc.treasury('admin');
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));

    const regData = registrarV2StorageCell({
        admin: admin.address,
        config: {
            feeDestination: admin.address, signerPublicKey: signer.publicKey,
            nftCollection: null, prices: DEFAULT_PRICES,
            commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
        },
        resolvers: [],
    });
    const registrar = contractAddress(0, { code: code('emoji_registrar_v4'), data: regData });
    const colData = collectionStorageCell({
        admin: admin.address, minter: registrar, itemCode: code('emoji_nft_item'),
        // R9-4: the constructor now enforces what SetContent enforces — a non-empty,
        // byte-aligned commonContent ending in '/'. `uriSuffixCell('i')` has been
        // rejected since that landed, which is why `npm run bench:gas` threw on
        // startup instead of benchmarking anything.
        collectionContent: offchainContentCell('https://bench.example/c.json'),
        commonContent: uriPrefixCell('https://bench.example/i/'),
        royalty: { numerator: 5, denominator: 100, destination: admin.address },
    });
    const collection = contractAddress(0, { code: code('emoji_nft_collection'), data: colData });
    const resData = resolverStorageCell({ admin: admin.address, registrar });
    const resolver = contractAddress(0, { code: code('emoji_resolver_v2'), data: resData });

    for (const [addr, c, d] of [[registrar, code('emoji_registrar_v4'), regData],
                                [collection, code('emoji_nft_collection'), colData],
                                [resolver, code('emoji_resolver_v2'), resData]] as const) {
        await bc.sendMessage(internal({ from: admin.address, to: addr as Address, value: toNano('50'),
            body: beginCell().endCell(), stateInit: { code: c as Cell, data: d as Cell } }));
    }
    await admin.send({ to: registrar, value: toNano('0.2'), body: setNftCollectionBody(collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await admin.send({ to: collection, value: toNano('0.2'), body: announceMinterBody() });
    // The LEGACY resolver, wired on purpose. Preflight D-1 requires
    // resolverCount()==0 in production (R12 moved records into each name's item),
    // so the `*.resolver` rows below are NOT a production path — they are the
    // PushTerm hop, which is what PUSH_TERM_GAS funds and the only place in this
    // benchmark where that constant is exercised at all. Keeping it wired is the
    // difference between snapshotting that constant and not.
    await admin.send({ to: registrar, value: toNano('0.2'), body: addResolverBody(resolver) });

    async function register(buyer: SandboxContract<TreasuryContract>, name: string, count: number) {
        const nameHash = regNameHash(name);
        // R26-3: DETERMINISTIC. This was `Math.random()`, and the commitment is a
        // dictionary key, so a random salt sent DICTSET down a different trie path
        // and moved three of the five registration rows by 100 gas between two
        // consecutive runs of this file. A baseline that cannot reproduce itself
        // is not a baseline.
        const salt = BigInt('0x' + Buffer.from('bench:' + name).toString('hex').slice(0, 32));
        // R26-3. THIS FILE WAS BENCHMARKING A REFUSAL.
        //
        // It was `uriSuffixCell('x')`, with the comment "constant, so only the NAME
        // length varies". That was true when it was written and stopped being true
        // at R17-4, which binds the metadata URI to the name being issued: a
        // content cell that is not this name's suffix is refused with 472
        // ERR_CONTENT_NOT_BOUND. The refusal is a RejectedRefund, so the reveal
        // returns EXIT 0 and the benchmark printed a number, and nothing looked at
        // the transaction tree — which had three transactions in it, not six.
        //
        // MEASURED, on the 8-byte case: the refused path burns 45,654 gas at the
        // registrar and touches nothing else; the real registration burns 82,620
        // (+81 %) and then runs the collection (5,646), the item (3,485) and the
        // resolver push (3,247). So the old table understated registration by
        // nearly half and covered NONE of the hops MINT_HOP_GAS and PUSH_TERM_GAS
        // fund. Using the real suffix means the content cell now grows with the
        // name too — which is what production does, so the slope below is the
        // per-byte cost of a REGISTRATION rather than of one loop in isolation.
        const content = uriSuffixCell(name);
        const commit = await buyer.send({ to: registrar, value: toNano('0.1'),
            body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
        bc.now! += 120;
        const res = await buyer.send({ to: registrar, value: toNano('120'),
            body: revealBody({ nameHash, salt, emojiCount: count, numYears: 1,
                newOwner: buyer.address, name, content,
                signature: signAttestationV2(nameHash, count, content, signer.secretKey, defaultSigValidUntil(), registrar, buyer.address) }) });
        const exit = (() => {
            let e; for (const t of res.transactions)
                if (t.inMessage?.info?.dest?.toString() === registrar.toString())
                    e = (t.description as any)?.computePhase?.exitCode;
            return e;
        })();
        return { res, commit, nameHash, exit };
    }

    const cases: [string, string, string, number][] = [
        ['8B',   '2 plain    (8B)',   '\u{1F680}\u{1F319}', 2],
        ['28B',  '7 plain    (28B)',  '\u{1F680}'.repeat(7), 7],
        ['42B',  '7 VS-16    (42B)',  '\u{2764}\u{FE0F}'.repeat(7), 7],
        ['56B',  '7 flags    (56B)',  '\u{1F1EE}\u{1F1F9}'.repeat(7), 7],
        ['100B', '4 ZWJ fam  (100B)', '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}'.repeat(4), 4],
    ];

    print.push('REGISTRATION — compute gas by name length, split by the contract that ran\n');
    print.push('  case'.padEnd(22) + 'bytes'.padStart(7) + 'registrar'.padStart(11)
             + 'collection'.padStart(12) + 'item'.padStart(9) + 'resolver'.padStart(10)
             + 'tree'.padStart(11) + 'fees'.padStart(12));
    const rows: { bytes: number; reg: bigint }[] = [];
    for (const [id, label, name, count] of cases) {
        const buyer = await bc.treasury('b' + id);
        const { res, commit, nameHash, exit } = await register(buyer, name, count);
        const bytes = Buffer.from(name, 'utf8').length;
        const item = itemAddress(code('emoji_nft_item'), nameHash, collection);
        const reg = gasAt(res, registrar);
        // A mint that did not happen is the failure mode this file already had
        // once (see the content-binding note in `register`), and it costs nothing
        // to make it impossible a second time: if the item did not go active, the
        // numbers below are the cost of a refusal and must not be snapshotted.
        const state = (await bc.getContract(item)).accountState?.type ?? 'none';
        if (exit !== 0 || state !== 'active') {
            throw new Error(`${label}: reveal exit ${exit}, item ${item.toString()} is ${state} — `
                + 'this is a REFUSED registration, not a registration. Do not baseline it.');
        }
        rows.push({ bytes, reg });
        handlers[`reveal.${id}.registrar`] = Number(reg);
        handlers[`reveal.${id}.collection`] = Number(gasAt(res, collection));
        handlers[`reveal.${id}.item`] = Number(gasAt(res, item));
        handlers[`reveal.${id}.resolver`] = Number(gasAt(res, resolver));
        if (id === '8B') handlers['commit.registrar'] = Number(gasAt(commit, registrar));
        print.push('  ' + label.padEnd(20)
            + String(bytes).padStart(7)
            + String(reg).padStart(11)
            + String(gasAt(res, collection)).padStart(12)
            + String(gasAt(res, item)).padStart(9)
            + String(gasAt(res, resolver)).padStart(10)
            + String(gasOf(res)).padStart(11)
            + (Number(feesOf(res)) / 1e9).toFixed(6).padStart(12));
    }
    print.push(`  ${'commit (the 8B case)'.padEnd(20)}${''.padStart(7)}`
             + `${String(handlers['commit.registrar']).padStart(11)}`);

    const lo = rows[0], hi = rows[rows.length - 1];
    const perByte = Number(hi.reg - lo.reg) / (hi.bytes - lo.bytes);
    print.push(`\n  slope: ~${perByte.toFixed(1)} gas per extra name byte`);
    // R24-3: 111 -> 110, and IMPORTED rather than mirrored. R21-I5 is the finding
    // that punished a second copy of a contract constant; extrapolating to a
    // length the contract now REFUSES would also overstate the worst case.
    const atMax = Number(lo.reg) + perByte * (MAX_NAME_BYTES - lo.bytes);
    print.push(`  extrapolated at MAX_NAME_BYTES=${MAX_NAME_BYTES}: ~${atMax.toFixed(0)} gas`);
    print.push(`  headroom vs the 8-byte case: ~${(perByte * (MAX_NAME_BYTES - lo.bytes)).toFixed(0)} extra gas`);

    print.push('\nRENEWAL — now also pushes expiry to every resolver (F-6)\n');
    print.push('  case'.padEnd(22) + 'registrar'.padStart(11) + 'resolver'.padStart(11)
             + 'tree'.padStart(11) + 'total fees'.padStart(14));
    const buyer = await bc.treasury('renewer');
    const { nameHash } = await register(buyer, '\u{1F3A8}\u{1F3AD}', 2);
    for (const [id, label, value] of [['renew1y', 'renew 1yr', toNano('20')],
                                      ['renew5y', 'renew 5yr', toNano('60')]] as const) {
        const r = await buyer.send({ to: registrar, value,
            body: renewV2Body({ nameHash, numYears: label.includes('5') ? 5 : 1 }) });
        let exit; for (const t of r.transactions)
            if (t.inMessage?.info?.dest?.toString() === registrar.toString())
                exit = (t.description as any)?.computePhase?.exitCode;
        handlers[`${id}.registrar`] = Number(gasAt(r, registrar));
        handlers[`${id}.resolver`] = Number(gasAt(r, resolver));
        print.push(`  ${label.padEnd(20)}${String(gasAt(r, registrar)).padStart(11)}`
                 + `${String(gasAt(r, resolver)).padStart(11)}`
                 + `${String(gasOf(r)).padStart(11)}${(Number(feesOf(r)) / 1e9).toFixed(6).padStart(14)}`
                 + (exit === 0 ? '' : `   <- exit ${exit}`));
    }

    // THE ITEM'S OWN TWO HANDLERS. MIN_TRANSFER_GAS and the record write are the
    // funding constants nobody sees until a user hits them: a transfer that is
    // underfunded bounces at the item, and a record write that is underfunded
    // leaves a name that resolves to nothing while every hop reports success
    // (R25-B7). Both are on the renewed name, which by now carries real state.
    print.push('\nITEM — the two handlers a HOLDER drives (MIN_TRANSFER_GAS, record writes)\n');
    print.push('  case'.padEnd(22) + 'item'.padStart(11) + 'tree'.padStart(11) + 'total fees'.padStart(14));
    const held = itemAddress(code('emoji_nft_item'), nameHash, collection);
    const rec = await buyer.send({ to: held, value: toNano('0.2'),
        body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(buyer.address) }) });
    handlers['setRecord.item'] = Number(gasAt(rec, held));
    print.push(`  ${'setRecord (wallet)'.padEnd(20)}${String(gasAt(rec, held)).padStart(11)}`
             + `${String(gasOf(rec)).padStart(11)}${(Number(feesOf(rec)) / 1e9).toFixed(6).padStart(14)}`);
    const heir = await bc.treasury('heir');
    const xfer = await buyer.send({ to: held, value: toNano('0.25'),
        body: transferBody({ newOwner: heir.address, responseDestination: buyer.address }) });
    handlers['transfer.item'] = Number(gasAt(xfer, held));
    print.push(`  ${'transfer'.padEnd(20)}${String(gasAt(xfer, held)).padStart(11)}`
             + `${String(gasOf(xfer)).padStart(11)}${(Number(feesOf(xfer)) / 1e9).toFixed(6).padStart(14)}`);

    return {
        handlers,
        derived: {
            // The direct proxy for REGISTER_COMPUTE_PER_BYTE. Rounded to whole gas
            // so the snapshot holds an integer and the diff is not float noise.
            registerGasPerNameByte: Math.round(perByte),
            registerGasAtMaxNameBytes: Math.round(atMax),
        },
        codeHashes: Object.fromEntries(CONTRACTS.map((n) => [n, shortHash(code(n))])),
        environment: {
            '@ton/tolk-js': installed('@ton/tolk-js'),
            '@ton/sandbox': installed('@ton/sandbox'),
            '@ton/core': installed('@ton/core'),
            // The emulator's config cell IS an input to gas: config 21 carries the
            // gas schedule the VM runs under. Hashing it is more precise than the
            // sandbox version string, which is only the reason it changed.
            configHash: Cell.fromBase64(bc.configBase64).hash().toString('hex').slice(0, 16).toUpperCase(),
        },
        print,
    };
}

// ---------------------------------------------------------------------------

/** 1 % or 100 gas, whichever is larger. See the threshold block in the header. */
const THRESHOLD_PCT = 1;
const THRESHOLD_FLOOR = 100;
const tolerance = (baseline: number) => Math.max(THRESHOLD_FLOOR, Math.abs(baseline) * THRESHOLD_PCT / 100);

/** the committed snapshot, or a hard exit explaining why there is nothing to check */
function loadSnapshot(): any {
    let base: any;
    try { base = JSON.parse(readFileSync(SNAPSHOT, 'utf8')); }
    catch (e: any) {
        console.error('\nGAS GATE: NO SNAPSHOT TO CHECK AGAINST.');
        console.error(`  ${SNAPSHOT}: ${e?.message ?? e}`);
        console.error('  Measure and commit one:  npm run bench:gas');
        process.exit(1);
    }
    if (base.baselined !== true) {
        console.error('\nGAS GATE: REFUSING TO RUN AGAINST AN UNBASELINED SNAPSHOT.');
        console.error(`  ${SNAPSHOT} says baselined=false.`);
        console.error(`  note: ${base.note ?? '(none)'}`);
        console.error('  Re-measure and commit:  npm run bench:gas');
        process.exit(1);
    }
    return base;
}

// THE STALE-BUILD REFUSAL RUNS BEFORE THE MEASUREMENT, not after.
//
// tsa-gate.mjs checks its ratchet's provenance before it spends 50s on TSA, for
// the same two reasons: the answer does not depend on the measurement, and the
// operator should not wait for a number that is about to be thrown away.
// `shortHash(code(n))` is four file reads.
const base = CHECK ? loadSnapshot() : null;
if (CHECK) {
    const built = Object.fromEntries(CONTRACTS.map((n) => [n, shortHash(code(n))]));
    const stale = CONTRACTS
        .map((n) => [n, base.codeHashes?.[n], built[n]] as const)
        .filter(([, want, got]) => want !== got);
    if (stale.length) {
        // R22-2's refusal, verbatim in spirit. Comparing handler gas across two
        // different programs is not a regression signal, it is a category error.
        console.error('\nGAS GATE: REFUSING TO DIFF AGAINST A SNAPSHOT MEASURED ON ANOTHER BUILD.');
        console.error(`  ${stale.length} of ${CONTRACTS.length} code hashes differ:`);
        for (const [n, want, got] of stale) {
            console.error(`    ${n.padEnd(22)} snapshot ${want ?? '(none)'} -> built ${got}`);
        }
        console.error('  Every per-handler delta would be a comparison between two different');
        console.error('  programs, so this run measures nothing and stops here.');
        console.error('  If the contract change was deliberate, re-measure and commit the snapshot');
        console.error('  WITH it, so the gas cost of the change is in the diff someone reviews:');
        console.error('    npm run bench:gas');
        process.exit(1);
    }
}

const m = await measure();
console.log('');
for (const line of m.print) console.log(line);
console.log(`
INTERPRETATION
  · gas price on basechain is a config value (66.667 nanoton/gas at the schedule
    in force since 2026-04-29 — docs/config-baseline.txt), so multiply the slope
    by it to get the GRAM cost of the scan. The gas COUNTS above do not move with
    that price; they are VM step counts, which is why they can be snapshotted.
  · opsBudgetRegister covers OUTGOING message value, not this contract's own
    compute — compute comes out of the incoming message value. If the 110-byte
    figure above is close to what your mini-app suggests as a send amount, raise
    the suggestion, not the ops budget.
  · re-run this after ANY change to assertCanonicalName, and COMMIT THE DIFF.`);

const payload = {
    baselined: true,
    measuredAt: new Date().toISOString(),
    note: 'R26-3. Per-handler compute gas (gasUsed, summed per destination address inside each '
        + "scenario's transaction tree), measured by scripts/gas-benchmark.ts against the four "
        + 'code hashes below. The funding constants these back — MINT_HOP_GAS, PUSH_TERM_GAS, '
        + 'REGISTER_COMPUTE_PER_BYTE, ADMIN_COMPUTE_BUDGET, MIN_TRANSFER_GAS — are baked into '
        + 'IMMUTABLE contracts, and the per-case specs that guard them assert bounds with slack, '
        + 'so a uniform 10-20% drift from a toolchain or config move fits under all of them at '
        + 'once. This file is what turns that into a diff. `--check` refuses to pass against '
        + 'different code hashes or a different environment rather than re-baselining silently, '
        + 'the same discipline as scripts/tsa-gate.mjs (R22-2).',
    thresholdPct: THRESHOLD_PCT,
    thresholdFloorGas: THRESHOLD_FLOOR,
    codeHashes: m.codeHashes,
    environment: m.environment,
    handlers: m.handlers,
    derived: m.derived,
};

if (!CHECK) {
    mkdirSync(dirname(SNAPSHOT), { recursive: true });
    writeFileSync(SNAPSHOT, JSON.stringify(payload, null, 2) + '\n');
    console.log(`\nwrote ${SNAPSHOT}`);
    console.log('COMMIT THIS FILE together with the build it was measured against.');
    console.log(`  code hashes: ${Object.entries(m.codeHashes).map(([k, v]) => `${k.replace('emoji_', '')}=${v}`).join('  ')}`);
    process.exit(0);
}

// ------------------------------------------------------------------ --check
const staleEnv = Object.entries(m.environment)
    .filter(([k, got]) => base.environment?.[k] !== got);

if (staleEnv.length) {
    // This is the event the whole snapshot exists for, so it is a refusal and not
    // a note: the toolchain moved under contracts that cannot be redeployed.
    console.error('\nGAS GATE: REFUSING TO DIFF AGAINST A SNAPSHOT MEASURED IN ANOTHER ENVIRONMENT.');
    for (const [k, got] of staleEnv) {
        console.error(`    ${k.padEnd(14)} snapshot ${base.environment?.[k] ?? '(none)'} -> now ${got}`);
    }
    console.error('  The code hashes match, so the CONTRACTS are unchanged and any delta is');
    console.error('  attributable to the toolchain/config move alone — which is exactly the');
    console.error('  10-20% uniform drift this gate was built to make visible.');
    const moved = Object.entries(m.handlers)
        .filter(([k, got]) => typeof base.handlers?.[k] === 'number' && base.handlers[k] !== got);
    if (moved.length) {
        console.error(`  ${moved.length} handler(s) moved. READ THESE BEFORE RE-BASELINING:`);
        for (const [k, got] of moved) {
            const want = base.handlers[k], d = got - want;
            console.error(`    ${k.padEnd(26)} ${String(want).padStart(9)} -> ${String(got).padStart(9)}`
                        + `  ${(d > 0 ? '+' : '')}${d} (${(d / want * 100).toFixed(2)}%)`);
        }
    } else {
        console.error('  Every handler is UNCHANGED, so this bump cost nothing — which is worth');
        console.error('  recording, and is why it is still a refusal rather than a silent pass:');
        console.error('  a snapshot that names the wrong toolchain is a snapshot nobody can date.');
    }
    console.error('  Then re-measure and commit:  npm run bench:gas');
    process.exit(1);
}

const all = { ...m.handlers, ...m.derived };
const allBase = { ...(base.handlers ?? {}), ...(base.derived ?? {}) };
const failures: string[] = [];
const missing = Object.keys(all).filter((k) => typeof allBase[k] !== 'number');
const vanished = Object.keys(allBase).filter((k) => typeof (all as any)[k] !== 'number');
console.log(`\nGAS GATE — ${Object.keys(all).length} measurements vs ${SNAPSHOT.replace(REPO + '/', '')}`);
console.log(`  threshold: ${THRESHOLD_PCT}% or ${THRESHOLD_FLOOR} gas, whichever is larger\n`);
for (const [k, got] of Object.entries(all)) {
    const want = allBase[k];
    if (typeof want !== 'number') continue;
    const d = got - want;
    const tol = tolerance(want);
    const bad = Math.abs(d) > tol;
    if (bad) failures.push(`${k}: ${want} -> ${got} (${d > 0 ? '+' : ''}${d}, `
        + `${(d / want * 100).toFixed(2)}%, tolerance +/-${tol.toFixed(0)})`);
    console.log(`  ${bad ? 'DRIFT' : '  ok '} ${k.padEnd(26)} ${String(want).padStart(9)} -> `
        + `${String(got).padStart(9)}  ${d === 0 ? '=' : (d > 0 ? '+' : '') + d}`);
}
// A handler that appeared or disappeared is a change to WHAT IS MEASURED, which
// no per-number tolerance can express. Both directions are refusals: a new
// handler is unbaselined, and a vanished one means the snapshot is guarding
// something this file no longer drives.
for (const k of missing) failures.push(`${k}: measured now, ABSENT from the snapshot — unbaselined`);
for (const k of vanished) failures.push(`${k}: in the snapshot, NOT MEASURED now — the benchmark stopped driving it`);

if (failures.length) {
    console.error('\nGAS GATE: FAILED');
    for (const f of failures) console.error(`  ${f}`);
    console.error('\n  These contracts are IMMUTABLE and their funding constants were sized against');
    console.error('  the snapshot numbers. Work out which of the two happened before touching the');
    console.error('  baseline:');
    console.error('    (a) a contract or wrapper change made a handler genuinely more expensive —');
    console.error('        re-check the constant it is funded by (audit/round23/calibration/');
    console.error('        C1_funding_census.spec.ts is the census) and only then re-measure;');
    console.error('    (b) the measurement itself moved (a non-deterministic input crept back into');
    console.error('        this file, or the environment changed without the version strings');
    console.error('        moving) — fix the benchmark, do not widen the threshold.');
    console.error('  Re-baseline deliberately, never as a way of making this quiet:');
    console.error('    npm run bench:gas      # then commit audit/round26/gas-snapshot.json');
    process.exit(1);
}
console.log('\nGAS GATE: clean — every handler within tolerance, on the code hashes and the');
console.log('  environment the snapshot was measured against.');
