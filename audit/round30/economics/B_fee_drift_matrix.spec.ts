// R30-B. FEE-SCHEDULE DRIFT — the immutable-contract time-bomb question.
//
// Every value constant in the four contracts is a nanoton literal. TON's gas and
// forward prices are a CONFIG VOTE (params 21 and 25) and moved 6x within the
// last four months. There is no SETCODE on any of these contracts. So: for each
// hardcoded constant, what does a 0.1x / 2x / 6x / 12x / 30x config move do?
//
// This spec answers it by RUNNING the lifecycle at six schedules and recording,
// per schedule, for every value-gated hop:
//
//   * did it complete?
//   * how much of the funding constant did the hop actually consume?
//   * what is the coverage ratio (constant / consumed)?
//
// A ratio below 1.0 does not always mean "bricked" — some constants are budgets
// the contract tops up from its own float (a slow bleed) and some are asserts
// (a hard stop). Both are reported, distinguished, and the difference is the
// finding.
import { describe, it, expect } from 'vitest';
import { toNano, beginCell, Cell } from '@ton/core';
import {
    rig, register, log, GRAM, gm, getInt, gasAt, verdict, ledger, flows,
    renewV2Body, itemAddress, ITEM_CODE, stateOf, balOf, DRIFT_ROWS,
    MAINNET_LIVE, MAINNET_LEGACY_6X, SYNTH_0_1X, SYNTH_2X, SYNTH_12X, SYNTH_30X,
    maxTxGasPrice, gasCost,
} from './_e30';
import { itemSetRecordBody, transferBody, readNftData } from '../../../wrappers/EmojiNft';
import { CATEGORY_WALLET, walletRecordCell } from '../../../wrappers/EmojiResolverV2';

/** contract constants, transcribed HERE so the table can name them. Mirrors are
 *  labelled; every one is re-derived from the chain where the chain exposes it. */
const C = {
    MINT_VALUE_FUNDED: 500_000_000n,   // registrar
    MINT_HOP_GAS: 20_000_000n,         // registrar
    ITEM_FULL_RENT: 480_000_000n,      // item
    ITEM_MIN_STORAGE: 50_000_000n,     // item
    RECORD_RENT_RESERVE: 35_000_000n,  // item
    NOTIFY_VALUE: 20_000_000n,         // item
    NOTIFY_MAX: 50_000_000n,           // item
    MIN_TRANSFER_GAS: 20_000_000n,     // item
    MIN_RELAY_VALUE: 15_000_000n,      // collection
    COMMIT_MIN_VALUE: 50_000_000n,     // registrar
    SWEEP_BOUNTY: 20_000_000n,         // registrar
    EXPIRY_VALUE: 50_000_000n,         // registrar
    PUSH_TERM_GAS: 20_000_000n,        // registrar
    SYNC_VALUE: 12_000_000n,           // registrar
    ADMIN_COMPUTE_BUDGET: 300_000_000n,// registrar
    AUCTION_SETTLE_VALUE: 50_000_000n, // registrar
    REGISTER_COMPUTE_PER_BYTE: 3_000_000n, // registrar
    MIN_STORAGE: 150_000_000n,         // registrar
};

const NAME_8B = '\u{1F680}\u{1F319}';                        // 2 emoji, 8 bytes
const NAME_100B = '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}'.repeat(4);

interface Row { sched: string; [k: string]: any }
const table: Row[] = [];

describe('R30-B · fee-schedule drift across six config votes', () => {
    for (const sched of DRIFT_ROWS) {
        it(`B1 [${sched.name}] full lifecycle: mint hop, rent, transfer, record, renew`, async () => {
            const r = await rig({ sched, fund: '200' });
            log(`--- ${sched.name}  (${Number(sched.gas.gasPrice) / 65536} nanoton/gas) ---`);
            const row: Row = { sched: sched.name };

            // ---------------- REGISTRATION, short name ----------------
            const reg = await register(r, { name: NAME_8B, units: 2 });
            row.revealExit = reg.exit;
            expect(reg.exit).toBe(0);
            const item = itemAddress(ITEM_CODE(), reg.nameHash, r.collection);
            row.itemState = await stateOf(r.bc, item);
            expect(row.itemState).toBe('active');

            // What did the ITEM end up holding? ITEM_FULL_RENT is the target.
            const itemBal = await balOf(r.bc, item);
            row.itemBal = gm(itemBal);
            row.rentCoverage = (Number(itemBal) / Number(C.ITEM_FULL_RENT)).toFixed(3);
            // The MINT HOP: registrar sent MINT_VALUE_FUNDED (0.5); what survived
            // the collection relay + the item deploy is MINT_VALUE_FUNDED minus
            // what MINT_HOP_GAS was supposed to buy.
            const hopSpend = C.MINT_VALUE_FUNDED - itemBal;
            row.hopSpend = gm(hopSpend);
            row.hopCoverage = (Number(C.MINT_HOP_GAS) / Number(hopSpend)).toFixed(3);
            log(`  mint hop: item holds ${gm(itemBal)} of ${gm(C.MINT_VALUE_FUNDED)} sent; `
              + `hop cost ${gm(hopSpend)} vs MINT_HOP_GAS ${gm(C.MINT_HOP_GAS)} `
              + `(cover ${row.hopCoverage}x); rent cover vs ITEM_FULL_RENT ${row.rentCoverage}x`);

            // ---------------- REGISTRAR SOLVENCY on the sale ----------------
            const regLed = ledger(reg.reveal, r.registrar);
            row.regNet = gm(regLed.net);
            const price = reg.price;
            // net kept SHOULD be >= the license fee (no partners/referrer here).
            row.regKeepsFee = regLed.net >= price;
            log(`  registrar on an 8B sale: received ${gm(regLed.received)} sent ${gm(regLed.sent)} `
              + `fees ${gm(regLed.fees)} net ${gm(regLed.net)} vs price ${gm(price)} `
              + `-> keeps fee: ${row.regKeepsFee}`);

            // ---------------- REGISTRATION, longest practical name ----------------
            const reg2 = await register(r, { name: NAME_100B, units: 4, buyer: r.bob });
            row.reveal100Exit = reg2.exit;
            const regLed2 = ledger(reg2.reveal, r.registrar);
            row.reg100Net = gm(regLed2.net);
            row.reg100KeepsFee = regLed2.net >= reg2.price;
            row.reg100Shortfall = gm(regLed2.net - reg2.price);
            log(`  registrar on a 100B sale: net ${gm(regLed2.net)} vs price ${gm(reg2.price)} `
              + `-> delta ${gm(regLed2.net - reg2.price)} (keeps fee: ${row.reg100KeepsFee})`);

            // ---------------- ITEM RECORD WRITE at a wallet's hardcoded value ----
            // MyTonWallet's TON_GAS.changeDns is 0.015 and Tonkeeper's
            // nftLinkAmount is 0.05. Both are hardcoded in THEIR code too.
            for (const [who, v] of [['mytonwallet 0.015', GRAM('0.015')],
                                    ['tonkeeper   0.05',  GRAM('0.05')]] as const) {
                const res = await r.alice.send({ to: item, value: v,
                    body: itemSetRecordBody({ category: CATEGORY_WALLET,
                                              record: walletRecordCell(r.alice.address) }) });
                const vd = verdict(res, item);
                row[`rec_${who.split(' ')[0]}`] = vd.exit;
                log(`  setRecord @ ${who}: exit ${vd.exit} aborted ${vd.aborted}`);
            }

            // ---------------- ITEM TRANSFER at wallet defaults ----------------
            for (const [who, v] of [['tonkeeper 0.05', GRAM('0.05')],
                                    ['mytonwallet 0.1', GRAM('0.1')]] as const) {
                const target = who.startsWith('tonkeeper') ? r.bob : r.alice;
                const from = who.startsWith('tonkeeper') ? r.alice : r.bob;
                const res = await from.send({ to: item, value: v,
                    body: transferBody({ newOwner: target.address,
                                         responseDestination: from.address }) });
                const vd = verdict(res, item);
                const owner = readNftData(await r.bc.runGetMethod(item, 'get_nft_data', [])
                    .then(x => x.stackReader)).owner;
                const moved = owner?.toString() === target.address.toString();
                row[`xfer_${who.split(' ')[0]}`] = `${vd.exit}${moved ? '/moved' : '/STUCK'}`;
                log(`  transfer @ ${who}: exit ${vd.exit} aborted ${vd.aborted} moved ${moved}`);
            }

            // did the registrar learn the new owner? (OwnerSynced relay, funded by
            // NOTIFY_VALUE 0.02 through MIN_RELAY_VALUE 0.015)
            const regOwner = await r.bc.runGetMethod(r.registrar, 'ownerOf',
                [{ type: 'int', value: reg.nameHash } as any])
                .then(x => x.stackReader.readAddressOpt());
            const itemOwner = readNftData(await r.bc.runGetMethod(item, 'get_nft_data', [])
                .then(x => x.stackReader)).owner;
            row.relaySynced = regOwner?.toString() === itemOwner?.toString();
            log(`  owner sync relay: registrar=${regOwner?.toString().slice(0, 10)} `
              + `item=${itemOwner?.toString().slice(0, 10)} -> ${row.relaySynced}`);

            // ---------------- RENEWAL ----------------
            const e0 = Number(await getInt(r.bc, r.registrar, 'expiryOf', [reg.nameHash]));
            const rnw = await r.alice.send({ to: r.registrar, value: GRAM('20'),
                body: renewV2Body({ nameHash: reg.nameHash, numYears: 1 }) });
            const e1 = Number(await getInt(r.bc, r.registrar, 'expiryOf', [reg.nameHash]));
            row.renewed = e1 > e0;
            const itemExpiry = await r.bc.runGetMethod(item, 'get_name_record', [])
                .then(x => x.stackReader.readNumber());
            row.itemTermPushed = itemExpiry === e1;
            log(`  renew: registrar ${e0}->${e1} (${row.renewed}); `
              + `item term ${itemExpiry} matches: ${row.itemTermPushed}`);

            // ---------------- TEP-62 §1.3 on the transfer ----------------
            // floor = in_msg_value - forward_amount - max_tx_gas_price
            const mtgp = maxTxGasPrice(sched);
            row.maxTxGasPrice = gm(mtgp);
            row.notifyMaxOk = C.NOTIFY_MAX <= mtgp;
            log(`  TEP-62 max_tx_gas_price = ${gm(mtgp)}; NOTIFY_MAX ${gm(C.NOTIFY_MAX)} `
              + `<= it? ${row.notifyMaxOk}`);

            table.push(row);
        }, 600_000);
    }

    it('B2 print the drift table', () => {
        log('');
        log('=== R30-B DRIFT TABLE ===');
        const keys = Object.keys(table[0] ?? {}).filter(k => k !== 'sched');
        for (const k of keys) {
            log(k.padEnd(20) + table.map(r => String(r[k]).padStart(16)).join(''));
        }
        log('schedules:            ' + table.map(r =>
            r.sched.replace(/[^0-9.x]/g, '').padStart(16)).join(''));
        expect(table.length).toBe(DRIFT_ROWS.length);
    });
});
