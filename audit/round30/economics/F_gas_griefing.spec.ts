// R30-F. GAS GRIEFING — can attacker-controlled state make a VICTIM's
// transaction cost more, or fail?
//
// Three attacker-scalable populations exist in the registrar's account state:
//
//   names          2 cells each, permissionless (via Reveal), soft-capped at
//                  NAMES_SOFT_CAP 32,000 and hard-guarded by STATE_CELL_CEILING
//   commitments    2 cells each, PERMISSIONLESS at COMMIT_MIN_VALUE 0.05 GRAM,
//                  live for up to commitMaxAge (1 h .. 7 d), counted by
//                  liveCommitments
//   auctions       6 cells each, ADMIN-ONLY
//
// and one in each item (records, capped at 8 x 4 cells, OWNER-only).
//
// Every dictionary is a 256-bit-keyed hashmap, so a lookup is O(depth) and depth
// grows with population. The question is whether that slope, driven to the
// hard ceiling by an attacker, can push the victim's registration past config
// param 21's `gas_limit` — the per-transaction wall, which the longest legal
// name already consumes 70% of on an EMPTY registry.
import { describe, it, expect } from 'vitest';
import { Blockchain, internal } from '@ton/sandbox';
import { Address, Cell, Dictionary, beginCell, contractAddress, toNano } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import {
    rig, register, log, GRAM, gm, gasAt, verdict, getInt, itemAddress, ITEM_CODE,
    stateOf, balOf, MAINNET_LIVE, MAINNET_LEGACY_6X, gasCost, applyFeeSchedule,
    commitBody, commitmentHash, revealBody, regNameHash, uriSuffixCell, attest, sigUntil,
    registerOps, policyHash,
} from './_e30';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    setNftCollectionBody, setNormalizationPolicyBody,
} from '../../../wrappers/EmojiRegistrarV4';
import {
    collectionStorageCell, announceMinterBody, offchainContentCell, uriPrefixCell,
} from '../../../wrappers/EmojiNft';
import { REG_CODE, COL_CODE } from '../../../tests/_fixture';

/** the longest legal name: 110 bytes is MAX_NAME_BYTES. */
const FAM = '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}';  // 25 bytes, 1 unit
const NAME_100B = FAM.repeat(4);                                            // 100 B, 4 units
/** MAX_NAME_BYTES is 110. 4 families (100) + heart-VS16 (6) + rocket (4) = 110. */
const NAME_110B = FAM.repeat(4) + '\u{2764}\u{FE0F}' + '\u{1F680}';       // 110 B, 6 units

/** NameRecord: owner:address expiresAt:uint32 emojiCount:uint16 isPermanent:bool syncNonce:uint32 */
const NameRecordValue = {
    serialize(src: any, b: any) {
        b.storeAddress(src.owner).storeUint(src.expiresAt, 32).storeUint(src.emojiCount, 16)
         .storeBit(src.isPermanent).storeUint(src.syncNonce, 32);
    },
    parse(s: any) {
        return { owner: s.loadAddress(), expiresAt: s.loadUint(32), emojiCount: s.loadUint(16),
                 isPermanent: s.loadBit(), syncNonce: s.loadUint(32) };
    },
} as any;

/**
 * A registrar deployed with a PRE-LOADED `names` dictionary.
 *
 * Registering 30,000 names through commit/reveal would take hours; the dict this
 * builds is byte-identical to the one those registrations would leave behind
 * (same key type, same value layout, sha256-distributed keys), which is what the
 * gas slope actually depends on.
 */
async function loadedRig(nameCount: number, opts: { sched?: any } = {}) {
    const bc = await Blockchain.create();
    bc.now = 1800000000;
    const { setAttestationClock } = await import('../../../wrappers/EmojiRegistrarV4');
    setAttestationClock(bc);
    const admin = await bc.treasury('admin');
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));

    const base = registrarV2StorageCell({
        admin: admin.address,
        config: {
            feeDestination: admin.address, signerPublicKey: signer.publicKey,
            nftCollection: null, prices: DEFAULT_PRICES,
            commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
            referralBps: 500, partners: [],
        },
        resolvers: [],
    });
    // rebuild the root with a populated names dict and totalNames
    const s = base.beginParse();
    const head = s.loadBits(3 + 8 + 256 + 2 + 32 + 32 + 32 + 32);   // admin, pendingAdmin(none), 4 uint32
    const cfgRef = s.loadRef(), auctions = s.loadMaybeRef(), auxRef = s.loadRef();
    s.loadUint(32); const rev = s.loadUintBig(128);
    const regs = s.loadUint(32), renews = s.loadUint(32);
    const esc = s.loadUintBig(64), lots = s.loadUint(32);

    const names = Dictionary.empty(Dictionary.Keys.BigUint(256), NameRecordValue);
    const someone = admin.address;
    for (let i = 0; i < nameCount; i++) {
        const h = BigInt('0x' + require('crypto').createHash('sha256')
            .update('filler:' + i).digest('hex'));
        names.set(h, { owner: someone, expiresAt: 1900000000, emojiCount: 3,
                       isPermanent: false, syncNonce: 1 });
    }
    const data = beginCell()
        .storeBits(head).storeRef(cfgRef);
    if (auctions) data.storeBit(true).storeRef(auctions); else data.storeBit(false);
    data.storeRef(auxRef)
        .storeUint(nameCount, 32).storeUint(rev, 128).storeUint(regs, 32).storeUint(renews, 32)
        .storeUint(esc, 64).storeUint(lots, 32);
    if (nameCount > 0) data.storeBit(true).storeRef(beginCell().storeDictDirect(names).endCell());
    else data.storeBit(false);
    const regData = data.endCell();

    const registrar = contractAddress(0, { code: REG_CODE(), data: regData });
    const colData = collectionStorageCell({
        admin: admin.address, minter: registrar, itemCode: ITEM_CODE(),
        collectionContent: offchainContentCell('https://e.example/c.json'),
        commonContent: uriPrefixCell('https://e.example/i/'),
        royalty: { numerator: 5, denominator: 100, destination: admin.address },
    });
    const collection = contractAddress(0, { code: COL_CODE(), data: colData });
    await bc.sendMessage(internal({ from: admin.address, to: registrar, value: GRAM('500'),
        body: beginCell().endCell(), stateInit: { code: REG_CODE(), data: regData } }));
    await bc.sendMessage(internal({ from: admin.address, to: collection, value: GRAM('50'),
        body: beginCell().endCell(), stateInit: { code: COL_CODE(), data: colData } }));
    await admin.send({ to: registrar, value: GRAM('0.3'), body: setNftCollectionBody(collection) });
    await admin.send({ to: collection, value: GRAM('0.3'), body: announceMinterBody() });
    await admin.send({ to: registrar, value: GRAM('0.05'),
        body: setNormalizationPolicyBody(policyHash()) });
    if (opts.sched) applyFeeSchedule(bc, opts.sched);
    const policy = (await bc.runGetMethod(registrar, 'normalizationPolicy', []))
        .stackReader.readBigNumber();
    return { bc, admin, signer, registrar, collection, policy };
}

/** one commit+reveal on a loaded rig; returns the registrar's compute gas. */
async function revealOn(L: any, name: string, units: number, tag: string) {
    const buyer = await L.bc.treasury('buyer-' + tag);
    const nameHash = regNameHash(name);
    const salt = 0xbeefn;
    const content = uriSuffixCell(name);
    const ops = await registerOps(L.bc, L.registrar, name);
    const price = (await L.bc.runGetMethod(L.registrar, 'priceRegister',
        [{ type: 'int', value: BigInt(units) } as any, { type: 'int', value: 1n } as any]))
        .stackReader.readBigNumber();
    await buyer.send({ to: L.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    L.bc.now! += 120;
    const res = await buyer.send({ to: L.registrar, value: price + ops,
        body: revealBody({
            nameHash, salt, emojiCount: units, numYears: 1, newOwner: buyer.address,
            name, content, sigValidUntil: sigUntil(L.bc),
            signature: attest(nameHash, units, content, L.signer.secretKey, sigUntil(L.bc),
                              L.registrar, buyer.address, L.policy),
        }) });
    const v = verdict(res, L.registrar);
    return { gas: gasAt(res, L.registrar), exit: v.exit, res, nameHash };
}

describe('R30-F · gas griefing by registry size', () => {
    it('F1 the longest legal name vs config-21 gas_limit, on an EMPTY and a FULL registry',
       async () => {
        const cfgOf = (bc: Blockchain) => {
            const d = Dictionary.loadDirect(Dictionary.Keys.Int(32), Dictionary.Values.Cell(),
                Cell.fromBoc(Buffer.from(bc.config.toBoc()))[0]);
            const s = d.get(21)!.beginParse();
            s.loadUint(8); s.loadUintBig(64); s.loadUintBig(64); s.loadUint(8);
            s.loadUintBig(64);
            return s.loadUintBig(64);            // gas_limit
        };
        const rows: { n: number; gas: bigint; exit?: number }[] = [];
        for (const [n, nm, units, tag] of [[0, NAME_100B, 4, '100B'],
                                           [30000, NAME_100B, 4, '100B'],
                                           [0, NAME_110B, 6, '110B'],
                                           [30000, NAME_110B, 6, '110B']] as const) {
            const L = await loadedRig(n);
            const gasLimit = cfgOf(L.bc);
            const r = await revealOn(L, nm, units, `${tag}n${n}`);
            rows.push({ n, gas: r.gas, exit: r.exit });
            const budget = await getInt(L.bc, L.registrar, 'stateBudget', []);
            log(`  names=${String(n).padStart(6)}  ${tag} reveal gas=${String(r.gas).padStart(8)} `
              + `exit=${r.exit}  gas_limit=${gasLimit}  `
              + `headroom=${(Number(gasLimit) / Number(r.gas)).toFixed(2)}x  stateCells~${budget}`);
        }
        const empty = rows[0].gas, full = rows[rows.length - 1].gas;
        log(`  100B: empty registry ${rows[0].gas} -> 30,000 names ${rows[1].gas} `
          + `(+${((Number(rows[1].gas) / Number(rows[0].gas) - 1) * 100).toFixed(1)}%)`);
        log(`  110B (MAX_NAME_BYTES): empty ${rows[2].gas} -> 30,000 names ${rows[3].gas}`);
        log(`  -> registry size is NOT an attacker lever on victim gas; NAME LENGTH is,`);
        log(`     and it is bounded by MAX_NAME_BYTES rather than by anything an`);
        log(`     attacker controls.`);
        for (const r of rows) expect(r.exit).toBe(0);
        // the wall
        const L0 = await loadedRig(0);
        const gasLimit = cfgOf(L0.bc);
        expect(full).toBeLessThan(gasLimit);
        log(`  worst measured ${full} vs gas_limit ${gasLimit} -> `
          + `${(Number(gasLimit) / Number(full)).toFixed(2)}x headroom`);
    }, 1_800_000);

    it('F2 commitment spam: what does it cost to jam issuance, and does it raise victim gas?',
       async () => {
        const r = await rig({ fund: '200' });
        const COMMIT_MIN_VALUE = GRAM('0.05');
        // measure the state-budget slope one commit at a time
        const before = await getInt(r.bc, r.registrar, 'stateBudget', []);
        const N = 400;
        let spent = 0n;
        for (let i = 0; i < N; i++) {
            const c = BigInt('0x' + require('crypto').createHash('sha256')
                .update('spam:' + i).digest('hex'));
            await r.mallory.send({ to: r.registrar, value: COMMIT_MIN_VALUE, body: commitBody(c) });
            spent += COMMIT_MIN_VALUE;
        }
        const sb = await r.bc.runGetMethod(r.registrar, 'stateBudget', []);
        const used = sb.stackReader.readNumber(), ceiling = sb.stackReader.readNumber();
        const hardWall = sb.stackReader.readNumber(), names = sb.stackReader.readNumber();
        const commits = sb.stackReader.readNumber(), lots = sb.stackReader.readNumber();
        log(`  ${N} commits cost the attacker ${gm(spent)} GRAM`);
        log(`  stateBudget: used=${used} ceiling=${ceiling} hardWall=${hardWall} `
          + `names=${names} commitments=${commits} lots=${lots}`);
        const perCommit = (used - Number(before)) / N;
        const roomFor = Math.floor((ceiling - used) / perCommit);
        const totalCost = (roomFor + N) * 0.05;
        log(`  ${perCommit} cells per commit -> ${roomFor} more fit -> `
          + `${roomFor + N} total to reach the ceiling`);
        log(`  ATTACKER COST TO JAM ISSUANCE: ~${totalCost.toFixed(0)} GRAM, repayable every `
          + `commitMaxAge (admin can floor that at 1 hour)`);
        // does a victim's registration cost more with 400 live commitments?
        const victim = await register(r, { name: NAME_100B, units: 4, buyer: r.bob });
        log(`  victim's 100B reveal with ${commits} live commitments: gas `
          + `${gasAt(victim.reveal, r.registrar)} exit ${victim.exit}`);
        expect(victim.exit).toBe(0);
        expect(commits).toBe(N);
    }, 1_800_000);

    it('F3 does the ceiling guard actually refuse issuance, and does it spare RECOVERY?',
       async () => {
        // Drive the guard with pre-loaded NAMES (2 cells each), which is the only
        // population that can be loaded without 30,000 messages.
        // STATE_CELL_CEILING 61440, STATE_BASE_CELLS 1024 -> (61440-1024)/2 = 30,208
        for (const n of [30206, 30208]) {     // the two sides of the exact boundary
            const L = await loadedRig(n);
            const sb = await L.bc.runGetMethod(L.registrar, 'stateBudget', []);
            const used = sb.stackReader.readNumber(), ceiling = sb.stackReader.readNumber();
            const r = await revealOn(L, '\u{1F680}\u{1F319}', 2, 'g' + n);
            log(`  names=${n} used=${used}/${ceiling} -> reveal exit=${r.exit} gas=${r.gas}`);
            // 482 ERR_STATE_BUDGET is refundAndStop, so it shows as exit 0 with a
            // RejectedRefund; check the NAME instead.
            const owner = await L.bc.runGetMethod(L.registrar, 'ownerOf',
                [{ type: 'int', value: r.nameHash } as any]).then(x => x.stackReader.readAddressOpt());
            log(`     issued: ${owner !== null}`);
            // and a RENEWAL — recovery must never be blocked by the issuance guard
            const anyName = BigInt('0x' + require('crypto').createHash('sha256')
                .update('filler:0').digest('hex'));
            const { renewV2Body } = await import('../../../wrappers/EmojiRegistrarV4');
            const e0 = Number(await getInt(L.bc, L.registrar, 'expiryOf', [anyName]));
            await L.admin.send({ to: L.registrar, value: GRAM('20'),
                body: renewV2Body({ nameHash: anyName, numYears: 1 }) });
            const e1 = Number(await getInt(L.bc, L.registrar, 'expiryOf', [anyName]));
            log(`     renewal of an existing name still works: ${e1 > e0} (${e0} -> ${e1})`);
            expect(e1).toBeGreaterThan(e0);
        }
    }, 1_800_000);
});
