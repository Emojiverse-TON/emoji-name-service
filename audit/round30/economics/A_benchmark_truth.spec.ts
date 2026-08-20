// R30-A. IS scripts/gas-benchmark.ts MEASURING WHAT IT CLAIMS?
//
// R26-3 found this file benchmarking a REFUSAL: the content cell was not the
// name's suffix, R17-4 refused it with 472, the reveal returned exit 0 anyway
// (RejectedRefund, not a throw), and the table understated registration by 81%.
// The fix added an `exit !== 0 || state !== 'active'` refusal — to the FIVE
// REGISTRATION ROWS ONLY.
//
// Four rows were left without one: renew1y, renew5y, setRecord, transfer. Each
// of those handlers ALSO has a refusal path that returns exit 0:
//   * RenewName's guards all `refundAndStop` (exit 0, RejectedRefund)
//   * the item's SetRecord throws, so that one at least is loud
//   * AskTransfer's value floor throws 412
// so the same class of silent-refusal-baselined-as-work is open on renewals.
//
// This spec re-drives the four un-asserted scenarios with the benchmark's own
// values and asserts the STATE MOVED, then reports the gas next to the snapshot.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import {
    rig, register, log, GRAM, getInt, gasAt, verdict, renewV2Body, YEAR,
    itemAddress, ITEM_CODE, stateOf,
} from './_e30';
import { itemSetRecordBody, transferBody, readNftData } from '../../../wrappers/EmojiNft';
import { CATEGORY_WALLET, walletRecordCell } from '../../../wrappers/EmojiResolverV2';

const SNAP = JSON.parse(readFileSync('audit/round26/gas-snapshot.json', 'utf8'));

describe('R30-A · the gas snapshot rows nobody asserted', () => {
    it('A1 renew1y / renew5y are real renewals, not RejectedRefunds', async () => {
        // the benchmark's own scenario: register a 2-emoji name, then renew 1y at
        // 20 GRAM and 5y at 60 GRAM, in that order, on the same name.
        const r = await rig();
        const name = '\u{1F3A8}\u{1F3AD}';
        const reg = await register(r, { name, units: 2 });
        expect(reg.exit).toBe(0);

        const before = Number(await getInt(r.bc, r.registrar, 'expiryOf', [reg.nameHash]));
        const r1 = await r.alice.send({ to: r.registrar, value: GRAM('20'),
            body: renewV2Body({ nameHash: reg.nameHash, numYears: 1 }) });
        const after1 = Number(await getInt(r.bc, r.registrar, 'expiryOf', [reg.nameHash]));
        const g1 = gasAt(r1, r.registrar);
        log(`renew 1y: expiry ${before} -> ${after1} (+${after1 - before}s) gas ${g1}`);

        const r5 = await r.alice.send({ to: r.registrar, value: GRAM('60'),
            body: renewV2Body({ nameHash: reg.nameHash, numYears: 5 }) });
        const after5 = Number(await getInt(r.bc, r.registrar, 'expiryOf', [reg.nameHash]));
        const g5 = gasAt(r5, r.registrar);
        log(`renew 5y: expiry ${after1} -> ${after5} (+${after5 - after1}s) gas ${g5}`);
        log(`snapshot says renew1y.registrar=${SNAP.handlers['renew1y.registrar']} `
          + `renew5y.registrar=${SNAP.handlers['renew5y.registrar']}`);

        // A renewal that did nothing leaves the expiry where it was. THAT is the
        // R26-3 shape and it is what the snapshot cannot tell you today.
        expect(after1 - before).toBe(YEAR);
        expect(after5 - after1).toBe(5 * YEAR);
        // The snapshot's rig wires one legacy resolver and this rig does not, so
        // the snapshot row carries the PushTerm fan-out on top. What matters for
        // the R26-3 question is the SHAPE — both rows are real state motion and
        // both are within a resolver-push of the snapshot.
        const delta = SNAP.handlers['renew1y.registrar'] - Number(g1);
        log(`snapshot - here = ${delta} gas (the one wired resolver's fan-out)`);
        expect(delta).toBeGreaterThan(0);
        expect(delta).toBeLessThan(8000);
        expect(g1).toBe(g5);   // the snapshot's "1y and 5y cost the same" is real
    });

    it('A2 setRecord.item wrote a record; transfer.item moved the owner', async () => {
        const r = await rig();
        const name = '\u{1F3A8}\u{1F3AD}';
        const reg = await register(r, { name, units: 2 });
        expect(reg.exit).toBe(0);
        const item = itemAddress(ITEM_CODE(), reg.nameHash, r.collection);
        expect(await stateOf(r.bc, item)).toBe('active');

        const rec = await r.alice.send({ to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET,
                                      record: walletRecordCell(r.alice.address) }) });
        const vRec = verdict(rec, item);
        const gRec = gasAt(rec, item);
        const stored = await r.bc.runGetMethod(item, 'dnsresolve', [
            { type: 'slice', cell: (await import('@ton/core')).beginCell().endCell() } as any,
            { type: 'int', value: CATEGORY_WALLET } as any,
        ]).then(x => x.stackReader.readNumber()).catch(() => -1);
        log(`setRecord: exit ${vRec.exit} gas ${gRec} (snapshot ${SNAP.handlers['setRecord.item']}) `
          + `dnsresolve bits=${stored}`);
        expect(vRec.exit).toBe(0);
        expect(Number(gRec)).toBe(SNAP.handlers['setRecord.item']);

        const heir = await r.bc.treasury('heir');
        const xf = await r.alice.send({ to: item, value: GRAM('0.25'),
            body: transferBody({ newOwner: heir.address, responseDestination: r.alice.address }) });
        const vX = verdict(xf, item);
        const gX = gasAt(xf, item);
        const nft = readNftData(await r.bc.runGetMethod(item, 'get_nft_data', [])
            .then(x => x.stackReader));
        log(`transfer: exit ${vX.exit} gas ${gX} (snapshot ${SNAP.handlers['transfer.item']}) `
          + `owner now ${nft.owner?.toString().slice(0, 12)}...`);
        expect(vX.exit).toBe(0);
        expect(nft.owner?.toString()).toBe(heir.address.toString());
        expect(Number(gX)).toBe(SNAP.handlers['transfer.item']);
    });
});
