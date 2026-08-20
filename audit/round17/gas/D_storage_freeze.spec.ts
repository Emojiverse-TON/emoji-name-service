// R17-D. STORAGE-FEE MODEL, MEASURED.
//
// Question: for each contract, at each realistic scale, how long does it survive
// from a realistic balance before it crosses freeze_due_limit (0.1 GRAM) and
// delete_due_limit (1.0 GRAM)?
//
// Method:
//   1. build REAL account state (deploy + register, or `implant` at scale),
//   2. read code+data cells/bits off the account exactly as the chain counts them
//      (deduplicated bag-of-cells),
//   3. price them on BOTH published param-18 rows and on the masterchain row,
//   4. project the three thresholds the way p2-rent-freeze.ts establishes them:
//        exhausted = bal / rps
//        frozen    = (bal + freeze_due) / rps
//        deletable = (bal + delete_due) / rps
//
// @ton/sandbox never charges storage, so this is account state x a price table
// read out of the config dictionary. That is the same standing caveat
// scripts/rent-model.ts carries, and it is stated again in the write-up.
import { describe, it, expect } from 'vitest';
import { Address, Cell, beginCell, contractAddress } from '@ton/core';
import { Blockchain, internal } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import {
    legacyFees, readParam18, readGasParam, accountState, treeStats,
    rentPerYear, SCHEDULES, MC_SCHEDULE, PS, YEAR_S, g, pad, padr,
} from './_g17';
import {
    deployStack, GRAM, REG_CODE, COL_CODE, ITEM_CODE, RES_CODE, code,
    regNameHash, uriSuffixCell, attest, exitOrRefusal, registerOps,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody, addResolverBody,
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
} from '../../../wrappers/EmojiRegistrarV4';
import { itemAddress, itemSetRecordBody , announceMinterBody } from '../../../wrappers/EmojiNft';
import {
    bigRegistrarStorage, emptyNames, emptyAuctions, keyAt, addrOf, implant,
} from '../../../tests/_scale';

const FREEZE_DUE = 100_000_000n;   // param 21, verified in Z_config
const DELETE_DUE = 1_000_000_000n;
const DAY = 86400;

function project(bal: bigint, rpsNum: number) {
    const b = Number(bal);
    if (rpsNum <= 0) return { dry: Infinity, frozen: Infinity, deleted: Infinity };
    return {
        dry: b / rpsNum / DAY,
        frozen: (b + Number(FREEZE_DUE)) / rpsNum / DAY,
        deleted: (b + Number(DELETE_DUE)) / rpsNum / DAY,
    };
}
/** nanoton per second for (cells,bits) at a row */
const rps = (cells: number, bits: number, row: { bit: bigint; cell: bigint }) =>
    (cells * Number(row.cell) + bits * Number(row.bit)) / 65536;

function row(label: string, cells: number, bits: number, bal: bigint) {
    const out: string[] = [];
    out.push(`  ${padr(label, 44)} ${pad(cells, 7)}c ${pad(bits, 9)}b  bal ${g(bal)}`);
    for (const s of [...SCHEDULES, MC_SCHEDULE]) {
        const r = rps(cells, bits, s);
        const p = project(bal, r);
        const perYear = r * 31536000 / 1e9;
        out.push(`      ${padr(s.label, 38)} ${pad(perYear.toFixed(6), 12)} GRAM/yr  dry ${pad(p.dry.toFixed(1), 10)}d  FROZEN ${pad(p.frozen.toFixed(1), 10)}d  deletable ${pad(p.deleted.toFixed(1), 10)}d`);
    }
    console.log(out.join('\n'));
    return { cells, bits, bal };
}

describe('R17-D storage/freeze timelines, measured', () => {

    it('D1. baseline account states of all four contracts at deploy', async () => {
        const s = await deployStack({ fund: '50' });
        legacyFees(s.bc);
        const p18 = readParam18(s.bc);
        console.log('param 18 rows in force:', p18.map(r => `[${r.utimeSince}] bit ${r.bitPricePs} cell ${r.cellPricePs} | mc bit ${r.mcBitPricePs} cell ${r.mcCellPricePs}`).join('  '));
        const p21 = readGasParam(s.bc, 21);
        expect(p21.freezeDueLimit).toBe(FREEZE_DUE);
        expect(p21.deleteDueLimit).toBe(DELETE_DUE);

        for (const [label, a] of [['registrar (0 names)', s.registrar],
                                  ['collection', s.collection],
                                  ['resolver v2 (legacy)', s.resolver]] as [string, Address][]) {
            const st = await accountState(s.bc, a);
            console.log(`\n${label}: code ${st.codeStats!.cells}c/${st.codeStats!.bits}b  data ${st.dataStats!.cells}c/${st.dataStats!.bits}b`);
            row(label, st.cells, st.bits, st.balance);
        }
    });

    it('D2. registrar at 0 / 1k / 10k / 32k names — measured cells, then priced', async () => {
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        legacyFees(bc);
        const admin = await bc.treasury('admin');
        const kp = keyPairFromSeed(Buffer.alloc(32, 7));
        const cfg = registrarV2StorageCell({
            admin: admin.address,
            config: {
                feeDestination: admin.address, signerPublicKey: kp.publicKey, nftCollection: null,
                prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
                commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [],
            }, resolvers: [],
        });
        // pull the config CELL out of the wrapper-built storage so the implanted
        // states are byte-identical to a real deploy except for the maps
        const cfgRef = cfg.refs[0];

        console.log('\nREGISTRAR STATE vs NAME COUNT (implanted, real code)');
        const marks: { n: number; cells: number; bits: number }[] = [];
        for (const n of [0, 253, 1000, 10000, 32000]) {
            const names = emptyNames();
            for (let i = 0; i < n; i++) {
                names.set(keyAt(i), { owner: addrOf(i % 997), expiresAt: 1900000000, emojiCount: 3, isPermanent: false, syncNonce: 1 });
            }
            const data = bigRegistrarStorage({ admin: admin.address, config: cfgRef, names, auctions: emptyAuctions(), totalNames: n });
            const addr = contractAddress(0, { code: REG_CODE(), data });
            await implant(bc, addr, REG_CODE(), data, GRAM('50'));
            const st = await accountState(bc, addr);
            marks.push({ n, cells: st.cells, bits: st.bits });
            const dataOnly = treeStats(data);
            console.log(`  n=${pad(n, 6)}  total ${pad(st.cells, 6)}c/${pad(st.bits, 9)}b   (data alone ${pad(dataOnly.cells, 6)}c/${pad(dataOnly.bits, 9)}b, depth ${dataOnly.maxDepth})`);
        }
        const base = marks[0];
        const big = marks[marks.length - 1];
        const perName = (big.cells - base.cells) / big.n;
        const perNameBits = (big.bits - base.bits) / big.n;
        console.log(`  => registrar code+empty-data = ${base.cells} cells / ${base.bits} bits`);
        console.log(`  => marginal cost per name    = ${perName.toFixed(4)} cells / ${perNameBits.toFixed(2)} bits`);

        console.log('\nRENT AND FREEZE, registrar, at a 50 GRAM balance');
        for (const m of marks) row(`registrar n=${m.n}`, m.cells, m.bits, GRAM('50'));

        console.log('\nTHE R14B1-14 SCENARIO: withdraw freeBalance(), leaving exactly the reserve');
        // reserve = MIN_STORAGE + resolvers*SYNC_VALUE*16 + lots*0.5 + totalNames*RENT_RESERVE_PER_NAME
        const MIN_STORAGE = 50_000_000n, RENT_PER_NAME = 1_600_000n;
        for (const m of marks) {
            const preFix = MIN_STORAGE;                                  // what R11-3/R14 says was there before
            const postFix = MIN_STORAGE + BigInt(m.n) * RENT_PER_NAME;   // what R14B1-14 shipped
            for (const [tag, bal] of [['pre-R14B1-14 reserve', preFix], ['shipped reserve', postFix]] as [string, bigint][]) {
                const out: string[] = [`  n=${pad(m.n, 6)} ${padr(tag, 22)} bal ${g(bal)}`];
                for (const s of SCHEDULES) {
                    const r = rps(m.cells, m.bits, s);
                    const p = project(bal, r);
                    out.push(`      ${padr(s.label, 38)} dry ${pad(p.dry.toFixed(1), 9)}d  FROZEN ${pad(p.frozen.toFixed(1), 9)}d  deletable ${pad(p.deleted.toFixed(1), 9)}d`);
                }
                console.log(out.join('\n'));
            }
        }

        console.log('\nCROSSING: at what n does one YEAR of rent exceed the reserve?');
        for (const s of SCHEDULES) {
            for (const [tag, reserveOf] of [['flat 0.05 (pre-fix)', (n: number) => Number(MIN_STORAGE)],
                                            ['scaled (shipped)', (n: number) => Number(MIN_STORAGE) + n * Number(RENT_PER_NAME)]] as [string, (n: number) => number][]) {
                let cross = -1;
                for (let n = 0; n <= 40000; n++) {
                    const cells = base.cells + perName * n, bits = base.bits + perNameBits * n;
                    const yr = rps(cells, bits, s) * 31536000;
                    if (yr > reserveOf(n)) { cross = n; break; }
                }
                console.log(`  ${padr(s.label, 38)} ${padr(tag, 20)} crossing at n = ${cross < 0 ? '>40000 (never)' : cross}`);
            }
        }
    });

    it('D3. an NFT item at 0 / 1 / 8 records, at its real reserve', async () => {
        const s = await deployStack({ fund: '50' });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const buyer = await s.bc.treasury('buyer');
        const name = '\u{1F984}\u{1F409}';
        const h = regNameHash(name), content = uriSuffixCell(name), salt = 0x17n;
        await buyer.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
        s.bc.now! += 120;
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister', [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
        const ops = await registerOps(s.bc, s.registrar, name);
        const r = await buyer.send({ to: s.registrar, value: price + ops + GRAM('1'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address, name, content,
                signature: attest(h, 2, content, s.signer.secretKey, undefined, s.registrar, buyer.address) }) });
        expect(exitOrRefusal(r, s.registrar)).toBe(0);
        const ia = itemAddress(ITEM_CODE(), h, s.collection);

        const st0 = await accountState(s.bc, ia);
        console.log(`\nitem code ${st0.codeStats!.cells}c/${st0.codeStats!.bits}b  data ${st0.dataStats!.cells}c/${st0.dataStats!.bits}b`);
        row('item, 0 records, at mint', st0.cells, st0.bits, st0.balance);

        // fattest legal record: MAX_RECORD_CELLS = 4, MAX_RECORD_TOTAL_BITS = 4092
        const fat = (() => {
            let c = beginCell().storeBuffer(Buffer.alloc(127, 0xaa)).storeUint(0x7f, 7).endCell(); // 1023 bits
            for (let i = 0; i < 3; i++) c = beginCell().storeBuffer(Buffer.alloc(127, 0xbb)).storeUint(0x7f, 7).storeRef(c).endCell();
            return c;
        })();
        console.log('  fat record tree:', JSON.stringify(treeStats(fat)));
        const cats = [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n, 9n].map(x => x * 0x1111111111111111111111111111111111111111111111111111111111111111n % (1n << 256n));
        let written = 0;
        for (let i = 0; i < cats.length; i++) {
            const rr = await buyer.send({ to: ia, value: GRAM('0.3'), body: itemSetRecordBody({ category: cats[i], record: fat }) });
            const ex = exitOrRefusal(rr, ia);
            if (ex === 0) written++;
            if (i === 0 || ex !== 0) {
                const stx = await accountState(s.bc, ia);
                console.log(`  after record #${i + 1} exit=${ex}: ${stx.cells}c/${stx.bits}b bal ${g(stx.balance)}`);
            }
            if (ex !== 0) { console.log(`  >>> refused at record #${i + 1} with ${ex} (cap reached, ${written} written)`); break; }
        }
        const st8 = await accountState(s.bc, ia);
        row(`item, ${written} MAX records`, st8.cells, st8.bits, st8.balance);
        row(`item, ${written} MAX records @ ITEM_MIN_STORAGE`, st8.cells, st8.bits, 50_000_000n);
    });
});
