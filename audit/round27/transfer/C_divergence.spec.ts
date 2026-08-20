// =============================================================================
// R27-C · WHEN DO `ownerOf` (registrar) AND `owner` (item) DISAGREE, AND HOW
//         DOES A NORMAL USER GET IN AND BACK OUT?
// =============================================================================
//
// The system's direction of truth is item -> collection -> registrar. Every
// transfer therefore has THREE transactions that can each fail independently,
// and only the FIRST one is the one the sender's wallet reports on:
//
//   1  item   AskTransfer   rebinds `owner`, emits SyncOwner    <- wallet sees this
//   2  coll   SyncOwner     authenticates, relays OwnerSynced
//   3  reg    OwnerSynced   rewrites `names[h].owner`
//
// If 2 or 3 dies, the wallet still shows a green transfer.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    rig, Rig, register, ownership, getInt, getAddrOpt, getStack, allOuts, verdict,
    backTo, txsTo, tkTransfer, ggCancelTransfer, ggBuyTransfer, TONKEEPER, MYTONWALLET,
    GETGEMS, GRAM, YEAR, GRACE, g, log, resyncOwnerBody, transferBody,
    OP_SYNC_OWNER, OP_OWNER_SYNCED, rejectionReason,
} from './_t27';
import { applyFeeSchedule, MAINNET_LIVE, MAINNET_LEGACY_6X } from '../../../tests/_chainfees';
import { addResolverBody } from '../../../wrappers/EmojiRegistrarV4';

const NAME = '\u{1F680}\u{1F319}';
const UNITS = 2;

/** Did BOTH relay hops land, and did the registrar actually rewrite? */
function syncTrace(res: any) {
    const ops = allOuts(res).map(o => o.op);
    return { syncOwner: ops.includes(OP_SYNC_OWNER), ownerSynced: ops.includes(OP_OWNER_SYNCED) };
}

describe('R27-C · registry / NFT ownership divergence', () => {
    // -----------------------------------------------------------------------
    it('C1 · at the bare 0.04 floor the WHOLE chain still lands, on both schedules', async () => {
        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
            const R = await rig({ sched });
            const r = await register(R, { name: NAME, units: UNITS, years: 1 });
            const base = R.bc.snapshot();
            for (const v of [GRAM('0.04'), GRAM('0.05'), GRAM('0.1'), GRAM('1')]) {
                await R.bc.loadFrom(base);
                const res = await R.alice.send({ to: r.item, value: v,
                    body: transferBody({ newOwner: R.bob.address, responseDestination: R.alice.address }) });
                const t = syncTrace(res);
                const own = await ownership(R, r.nameHash, r.item);
                const relay = allOuts(res).find(o => o.op === OP_SYNC_OWNER)?.value ?? 0n;
                log(`${sched.name.slice(0, 14)}  transfer ${g(v)}  exit ${verdict(res, r.item).exit}  `
                    + `SyncOwner ${t.syncOwner ? 'yes' : 'NO '} (${g(relay)})  `
                    + `OwnerSynced ${t.ownerSynced ? 'yes' : 'NO '}  registry agrees ${own.agree}`);
                expect(verdict(res, r.item).exit).toBe(0);
                expect(t.syncOwner && t.ownerSynced).toBe(true);
                expect(own.agree).toBe(true);
            }
        }
    }, 1_200_000);

    // -----------------------------------------------------------------------
    it('C2 · with the maximum 3 resolvers wired, the registrar\'s fan-out is paid from ITS OWN balance', async () => {
        const R = await rig();
        // three resolvers, the configured maximum. AddResolver is a timelocked
        // admin op in this build; drive it the way the runbook would.
        const fake = [await R.bc.treasury('res1'), await R.bc.treasury('res2'),
                      await R.bc.treasury('res3')];
        for (const f of fake) {
            await R.admin.send({ to: R.registrar, value: GRAM('0.2'), body: addResolverBody(f.address) });
        }
        const n = await getInt(R.bc, R.registrar, 'resolverCount');
        log(`resolverCount() = ${n}`);

        const r = await register(R, { name: NAME, units: UNITS, years: 1 });
        const regBefore = (await R.bc.getContract(R.registrar)).balance;
        const res = await R.alice.send({ to: r.item, value: GRAM('0.04'),
            body: transferBody({ newOwner: R.bob.address, responseDestination: R.alice.address }) });
        const t = syncTrace(res);
        const own = await ownership(R, r.nameHash, r.item);
        const regAfter = (await R.bc.getContract(R.registrar)).balance;
        const relay = allOuts(res).find(o => o.op === OP_SYNC_OWNER)?.value ?? 0n;
        log(`transfer 0.04 with ${n} resolvers: SyncOwner ${g(relay)}  `
            + `OwnerSynced ${t.ownerSynced}  registry agrees ${own.agree}`);
        log(`  registrar balance ${g(regBefore)} -> ${g(regAfter)}  `
            + `(delta ${g(regAfter - regBefore)}; the fan-out is PAY_FEES_SEPARATELY off its own balance)`);
        expect(own.agree).toBe(true);
        log(`  NOTE: the launch plan ships ZERO resolvers, so nothing above is on`);
        log(`  the launch path; it is the post-launch AddResolver configuration.`);
    }, 900_000);

    // -----------------------------------------------------------------------
    it('C3 · the ONE divergence a user can reach unaided: an under-gassed OwnerSynced at hop 3', async () => {
        // Hop 3's gas comes out of the relay value, which the item CLAMPS to
        // NOTIFY_MAX = 0.05 no matter how much the sender attaches. So the
        // question is not "can a user underpay" — they cannot pay more — it is
        // "is 0.02..0.05 always enough for the registrar's OwnerSynced".
        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
            const R = await rig({ sched });
            const r = await register(R, { name: NAME, units: UNITS, years: 1 });
            const res = await R.alice.send({ to: r.item, value: GRAM('0.04'),
                body: transferBody({ newOwner: R.bob.address, responseDestination: R.alice.address }) });
            const regTx = txsTo(res, R.registrar);
            const last = regTx[regTx.length - 1];
            const gas = last?.description?.computePhase?.gasUsed ?? 0n;
            const fees = last?.totalFees?.coins ?? 0n;
            const inVal = last?.inMessage?.info?.value?.coins ?? 0n;
            log(`${sched.name}`);
            log(`  OwnerSynced arrived with ${g(inVal)}, burned ${g(fees)} (gas ${gas}), `
                + `exit ${last?.description?.computePhase?.exitCode}, margin ${g(inVal - fees)}`);
            expect(last?.description?.computePhase?.exitCode).toBe(0);
            expect(inVal - fees).toBeGreaterThan(0n);
        }
    }, 1_200_000);

    // -----------------------------------------------------------------------
    it('C4 · a divergence, MANUFACTURED, so the heal path can be measured end to end', async () => {
        // The only way a normal user reaches divergence is if hop 2 or 3 fails.
        // Neither does at any value the item will emit (C1/C3), so the state is
        // synthesised here — the collection is pointed at a DIFFERENT minter, so
        // hop 3 lands on an address that is not the registrar and `names` never
        // moves. This is the R23-5 / migration shape, and it is the shape whose
        // heal path the round is asked to measure.
        const R = await rig();
        const r = await register(R, { name: NAME, units: UNITS, years: 1 });
        const { setMinterBody, applyMinterBody } = await import('../../../wrappers/EmojiNft');
        const decoy = await R.bc.treasury('decoy-minter');
        await R.admin.send({ to: R.collection, value: GRAM('0.2'), body: setMinterBody(decoy.address) });
        R.bc.now! += 172800 + 60;                       // the 48h handover timelock
        await R.admin.send({ to: R.collection, value: GRAM('0.2'), body: applyMinterBody() });

        // alice sells. Hop 1 and hop 2 succeed; hop 3 goes to the decoy.
        const sale = await R.alice.send({ to: r.item, value: MYTONWALLET.transfer,
            body: tkTransfer(R.bob.address, R.alice.address, MYTONWALLET.fwd) });
        expect(verdict(sale, r.item).exit).toBe(0);
        const d = await ownership(R, r.nameHash, r.item);
        log('');
        log(`SALE: item exit 0 — the wallet shows a SUCCESSFUL transfer`);
        log(`  item  owner   ${d.itemOwner!.equals(R.bob.address) ? 'BOB (moved)' : 'alice'}`);
        log(`  reg   ownerOf ${d.regOwner!.equals(R.alice.address) ? 'ALICE (did NOT move)' : d.regOwner!.toString()}`);
        log(`  they disagree: ${!d.agree}`);
        expect(d.itemOwner!.equals(R.bob.address)).toBe(true);
        expect(d.regOwner!.equals(R.alice.address)).toBe(true);
        expect(d.agree).toBe(false);

        // WHAT DOES A READER SEE? Every single-contract view is self-consistent.
        const nftOk = (await getStack(R.bc, r.item, 'get_nft_data'));
        nftOk.readBoolean(); nftOk.readBigNumber(); nftOk.readAddress();
        log('');
        log(`  get_nft_data(item)        -> owner BOB          (looks healthy)`);
        log(`  ownerOf(registrar)        -> ALICE              (looks healthy)`);
        log(`  isRegistered(registrar)   -> ${await getInt(R.bc, R.registrar, 'isRegistered', [r.nameHash])}                 (looks healthy)`);
        log(`  no getter in the system returns BOTH, so detection requires TWO`);
        log(`  calls to TWO contracts and a client that knows to compare them.`);

        // WHO IS HURT: the name still resolves through the item, which bob owns,
        // but the registrar will only let ALICE's view drive renewals' owner push.
        // And AdoptItem, the registrar-side repair, would push ALICE back down.
        const { adoptItemBody, ADOPT_ITEM_MIN_VALUE } = await import('../../../wrappers/EmojiRegistrarV4');
        const snap = R.bc.snapshot();
        const adopt = await R.carol.send({ to: R.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.3'),
            body: adoptItemBody(r.nameHash) });
        const afterAdopt = await ownership(R, r.nameHash, r.item);
        log('');
        log(`  a bystander runs the registrar-side repair (AdoptItem):`);
        log(`    reason ${rejectionReason(adopt, R.carol.address) ?? 'none'}   `
            + `item owner now ${afterAdopt.itemOwner!.equals(R.bob.address) ? 'BOB (refused, 421)' : 'ALICE — BOB\'S NAME TAKEN BACK'}`);
        expect(afterAdopt.itemOwner!.equals(R.bob.address)).toBe(true);   // 421, nonce matches
        await R.bc.loadFrom(snap);

        // THE HEAL. ResyncOwner is permissionless and re-drives hops 2 and 3.
        await R.admin.send({ to: R.collection, value: GRAM('0.2'),
            body: setMinterBody(R.registrar) });
        R.bc.now! += 172800 + 60;
        await R.admin.send({ to: R.collection, value: GRAM('0.2'), body: applyMinterBody() });

        for (const [who, val] of [['carol (a stranger)', GRAM('0.04')],
                                  ['bob (the new owner)', GRAM('0.1')]] as [string, bigint][]) {
            const s = R.bc.snapshot();
            const sender = who.startsWith('carol') ? R.carol : R.bob;
            const heal = await sender.send({ to: r.item, value: val, body: resyncOwnerBody() });
            const h = await ownership(R, r.nameHash, r.item);
            log(`  ResyncOwner from ${who.padEnd(20)} at ${g(val)}: exit ${verdict(heal, r.item).exit}  `
                + `registry -> ${h.regOwner!.equals(R.bob.address) ? 'BOB' : 'alice'}  agree ${h.agree}`);
            expect(h.agree).toBe(true);
            await R.bc.loadFrom(s);
        }

        // the floor for the heal
        const s2 = R.bc.snapshot();
        const low = await R.carol.send({ to: r.item, value: GRAM('0.04') - 1n, body: resyncOwnerBody() });
        log(`  ResyncOwner one nanoton under 0.04:            exit ${verdict(low, r.item).exit}   `
            + `(412 ERR_INSUFFICIENT_VALUE, a THROW — value kept if the sender stripped bounce)`);
        expect(verdict(low, r.item).exit).toBe(412);
        await R.bc.loadFrom(s2);

        log('');
        log('  => THE HEAL WORKS AND IS PERMISSIONLESS AND CHEAP (0.04 GRAM, anyone).');
        log('     What is missing is the SIGNAL: nothing on chain, in any wallet, or');
        log('     in any marketplace tells the two parties the state exists. It is');
        log('     an operator-monitoring item, not a contract item.');
    }, 900_000);

    // -----------------------------------------------------------------------
    it('C5 · does a transfer ever report SUCCESS while ownership did not move (or the reverse)?', async () => {
        const R = await rig();
        const r = await register(R, { name: NAME, units: UNITS, years: 1 });
        const base = R.bc.snapshot();

        const cases: [string, () => Promise<any>][] = [
            ['transfer to SELF (a book-keeping no-op)  ',
             () => R.alice.send({ to: r.item, value: TONKEEPER.transfer,
                 body: tkTransfer(R.alice.address, R.alice.address) })],
            ['transfer with NO responseDestination     ',
             () => R.alice.send({ to: r.item, value: TONKEEPER.transfer,
                 body: transferBody({ newOwner: R.bob.address, responseDestination: null }) })],
            ['transfer with forwardTonAmount = 0       ',
             () => R.alice.send({ to: r.item, value: TONKEEPER.transfer,
                 body: transferBody({ newOwner: R.bob.address, responseDestination: R.alice.address,
                                      forwardTonAmount: 0n }) })],
            ['transfer with a 200-cell forward payload ',
             () => R.alice.send({ to: r.item, value: GRAM('1'),
                 body: transferBody({ newOwner: R.bob.address, responseDestination: R.alice.address,
                     forwardTonAmount: GRAM('0.02'), forwardPayload: deepCell(200) })})],
            ['transfer to a MASTERCHAIN address        ',
             () => R.alice.send({ to: r.item, value: TONKEEPER.transfer,
                 body: transferBody({ newOwner: new Address(-1, R.bob.address.hash),
                                      responseDestination: R.alice.address }) })],
            ['transfer one nanoton under the floor     ',
             () => R.alice.send({ to: r.item, value: GRAM('0.04') - 1n,
                 body: transferBody({ newOwner: R.bob.address, responseDestination: R.alice.address }) })],
        ];

        log('');
        log('  case                                       exit  action  aborted  owner-moved  registry-agrees');
        for (const [label, send] of cases) {
            await R.bc.loadFrom(base);
            const res = await send();
            const v = verdict(res, r.item);
            const own = await ownership(R, r.nameHash, r.item);
            const moved = !own.itemOwner!.equals(R.alice.address);
            const reported = v.exit === 0 && !v.aborted;
            log(`  ${label} ${String(v.exit).padEnd(5)} ${String(v.action ?? '-').padEnd(7)} `
                + `${String(v.aborted).padEnd(8)} ${String(moved).padEnd(12)} ${own.agree}`);
            // THE INVARIANT: reported success <=> ownership moved (or was already
            // there), and the two views never disagree afterwards.
            if (reported) expect(own.agree).toBe(true);
            if (!reported) expect(moved).toBe(false);
        }
        log('');
        log('  => no row reports success without moving, and no row moves without');
        log('     reporting. Every refusal leaves BOTH views on the seller.');
    }, 900_000);
});

function deepCell(n: number): Cell {
    let c = beginCell().storeUint(0xfeed, 32).endCell();
    for (let i = 1; i < n; i++) c = beginCell().storeUint(i, 32).storeRef(c).endCell();
    return c;
}
