// R30/H — THE FOURTH CONTRACT. `emoji_resolver_v2` under the same race classes.
//
// The launch runbook says AddResolver — NEVER, and preflight D-1 fails the
// deploy if `resolverCount() != 0`, so this contract is dormant at launch. It
// is immutable all the same, and the moment a resolver IS added it becomes the
// tail of every ownership and term flow:
//
//   registrar -> resolver  SyncNameOwner   NoBounce, IGNORE_ERRORS, SYNC_VALUE
//
// NoBounce + IGNORE_ERRORS means a refusal here is SILENT by design (V7-1: a
// dropped resolver push is recoverable, a rolled-back registry write is not).
// So the question this file asks is not "does it throw" but "can it end up
// holding something different from the registry, permanently".
import { describe, it, expect } from 'vitest';
import { beginCell, Cell, Address } from '@ton/core';
import {
    rig, register, ownership, OP, log, g, verdictOf, txsTo, lastTo, GRAM, GRACE, YEAR,
    transferBody, itemSetRecordBody, resyncOwnerBody, renewV2Body, pushTermBody,
    CATEGORY_WALLET, walletRecordCell, getInt, getStack, getAddrOpt, balOf, Rig,
    regNameHash, uriSuffixCell,
} from './_race';
import { addResolverBody, makePermanentBody, adminMintBody } from '../../../wrappers/EmojiRegistrarV4';
import { attest, sigUntil, ATT_PURPOSE } from '../../../tests/_fixture';

const NAME = '🚀🌙';
const OP_SYNC_NAME_OWNER = 0xb2033a58;

async function wiredRig() {
    const r = await rig({ withResolver: true });
    await r.admin.send({ to: r.registrar, value: GRAM('0.2'),
        body: addResolverBody(r.resolver) });
    const n = await getInt(r.bc, r.registrar, 'resolverCount');
    if (n !== 1n) throw new Error(`resolverCount ${n}`);
    return r;
}

/** What the resolver believes about a name. */
async function resView(r: Rig, h: bigint) {
    const owner = await getAddrOpt(r.bc, r.resolver, 'name_owner', [h]);
    const t = await getStack(r.bc, r.resolver, 'name_term', [h]);
    const expiresAt = t.readNumber();
    const resolvable = t.readBoolean();
    return { owner, expiresAt, resolvable };
}

describe('R30/H resolver races', () => {
    it('H1 the resolver follows a sale; a dropped push is healed by ResyncOwner', async () => {
        const r = await wiredRig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });
        let rv = await resView(r, nameHash);
        log(`after mint: resolver owner=${rv.owner?.toString().slice(-6)} ` +
            `(alice=${r.alice.address.toString().slice(-6)}) resolvable=${rv.resolvable}`);
        expect(rv.owner!.equals(r.alice.address)).toBe(true);

        // sell, but DROP the resolver push (models the IGNORE_ERRORS skip)
        await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.3'),
            body: transferBody({ queryId: 1n, newOwner: r.bob.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        for (;;) {
            const i = r.st.findOp(OP_SYNC_NAME_OWNER, r.resolver);
            if (i >= 0) { r.st.drop(i); break; }
            if (!(await r.st.step())) break;
        }
        await r.st.drain();
        const o = await ownership(r, nameHash, item);
        rv = await resView(r, nameHash);
        log(`sale with the resolver push dropped: item=${o.itemOwner?.toString().slice(-6)} ` +
            `reg=${o.regOwner?.toString().slice(-6)} resolver=${rv.owner?.toString().slice(-6)} ` +
            `(bob=${r.bob.address.toString().slice(-6)})`);
        expect(o.itemOwner!.equals(r.bob.address)).toBe(true);
        expect(o.regOwner!.equals(r.bob.address)).toBe(true);
        expect(rv.owner!.equals(r.alice.address)).toBe(true);   // the resolver lags

        await r.carol.send({ to: item, value: GRAM('0.2'), body: resyncOwnerBody(2n) });
        rv = await resView(r, nameHash);
        log(`after a stranger's ResyncOwner: resolver=${rv.owner?.toString().slice(-6)} ` +
            `resolvable=${rv.resolvable}`);
        expect(rv.owner!.equals(r.bob.address)).toBe(true);
    });

    it('H2 renewal + sale interleaved: the resolver extend-only assert never fires', async () => {
        for (const renewFirst of [true, false]) {
            const r = await wiredRig();
            const { nameHash, item } = await register(r, { name: NAME, units: 2 });
            const cost = await getInt(r.bc, r.registrar, 'priceRenew', [2n, 1n]);
            const renewMsg = { from: r.alice.address, to: r.registrar,
                               value: cost + GRAM('0.5'),
                               body: renewV2Body({ queryId: 1n, nameHash, numYears: 1 }) };
            const xferMsg = { from: r.alice.address, to: item, value: GRAM('0.3'),
                              body: transferBody({ queryId: 2n, newOwner: r.bob.address,
                                  responseDestination: r.alice.address, forwardTonAmount: 1n }) };
            if (renewFirst) { await r.st.pushInternal(renewMsg); await r.st.pushInternal(xferMsg); }
            else            { await r.st.pushInternal(xferMsg); await r.st.pushInternal(renewMsg); }
            const txs = await r.st.drain();
            const atRes = txsTo(txs, r.resolver).map(t => verdictOf(t).exit);
            const rv = await resView(r, nameHash);
            const o = await ownership(r, nameHash, item);
            log(`  renewFirst=${renewFirst}: resolver exits=[${atRes.join(',')}] ` +
                `owner=${rv.owner?.toString().slice(-6)} exp=${rv.expiresAt} regExp=${o.regExpiry} ` +
                `agree=${rv.owner!.equals(o.regOwner!) && rv.expiresAt === o.regExpiry}`);
            expect(atRes.every(e => e === 0)).toBe(true);
            expect(rv.owner!.equals(o.regOwner!)).toBe(true);
            expect(rv.expiresAt).toBe(o.regExpiry);
        }
    });

    it('H3 a records write racing a sale: the buyer never inherits the seller\'s binding',
       async () => {
        for (const recordFirst of [true, false]) {
            const r = await wiredRig();
            const { nameHash, item } = await register(r, { name: NAME, units: 2 });
            const rec = { from: r.alice.address, to: item, value: GRAM('0.05'),
                          body: itemSetRecordBody({ queryId: 1n, category: CATEGORY_WALLET,
                                                    record: walletRecordCell(r.alice.address) }) };
            const xf = { from: r.alice.address, to: item, value: GRAM('0.3'),
                         body: transferBody({ queryId: 2n, newOwner: r.bob.address,
                             responseDestination: r.alice.address, forwardTonAmount: 1n }) };
            if (recordFirst) { await r.st.pushInternal(rec); await r.st.pushInternal(xf); }
            else             { await r.st.pushInternal(xf);  await r.st.pushInternal(rec); }
            await r.st.drain();
            const itemRecs = (await getStack(r.bc, item, 'get_records')).readNumber();
            const res = await r.bc.runGetMethod(r.resolver, 'dnsresolve',
                [{ type: 'slice', cell: beginCell().storeUint(0, 8).endCell() } as any,
                 { type: 'int', value: CATEGORY_WALLET } as any]);
            res.stackReader.readNumber();
            const cell = res.stackReader.readCellOpt();
            log(`  recordFirst=${recordFirst}: itemRecords=${itemRecs} ` +
                `resolverWalletRecord=${cell === null ? 'null' : 'PRESENT'}`);
            expect(itemRecs).toBe(0);
            expect(cell).toBe(null);
        }
    });

    it('H4 MakePermanent then a sale: NEVER_EXPIRES does not lock the resolver out', async () => {
        const r = await wiredRig();
        const single = '🚀';
        const h = regNameHash(single);
        const item = r.itemAddr(h);
        const content = uriSuffixCell(single);
        await r.admin.send({ to: r.registrar, value: GRAM('3'),
            body: adminMintBody({ nameHash: h, emojiCount: 1, numYears: 1, owner: r.alice.address,
                name: single, content, sigValidUntil: sigUntil(r.bc),
                signature: attest(h, 1, content, r.signer.secretKey, sigUntil(r.bc),
                                  r.registrar, r.admin.address, r.policy, ATT_PURPOSE.adminMint) }) });
        const permPrice = await getInt(r.bc, r.registrar, 'permanentPrice');
        await r.alice.send({ to: r.registrar, value: permPrice + GRAM('1'),
            body: makePermanentBody(h, 1n) });
        let rv = await resView(r, h);
        log(`after MakePermanent: resolver exp=${rv.expiresAt} resolvable=${rv.resolvable}`);
        expect(rv.expiresAt).toBe(0xffffffff);

        // now sell it — the OwnerSynced fan-out carries PERMANENT_EXPIRY again
        const sale = await r.alice.send({ to: item, value: GRAM('0.3'),
            body: transferBody({ queryId: 2n, newOwner: r.bob.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        const atRes = txsTo(sale.transactions, r.resolver).map(t => verdictOf(t).exit);
        rv = await resView(r, h);
        const o = await ownership(r, h, item);
        log(`sale of a permanent name: resolver exits=[${atRes.join(',')}] ` +
            `resolverOwner=${rv.owner?.toString().slice(-6)} (bob=${r.bob.address.toString().slice(-6)}) ` +
            `exp=${rv.expiresAt} regExp=${o.regExpiry}`);
        expect(atRes.every(e => e === 0)).toBe(true);
        expect(rv.owner!.equals(r.bob.address)).toBe(true);
        expect(rv.expiresAt).toBe(0xffffffff);
    });

    it('H5 a resolver push that lands AFTER the name lapsed', async () => {
        const r = await wiredRig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });
        const expiresAt = Number(await getInt(r.bc, r.registrar, 'expiryOf', [nameHash]));
        r.bc.now = expiresAt + GRACE - 1;
        const cost = await getInt(r.bc, r.registrar, 'priceRenew', [2n, 1n]);
        await r.st.pushInternal({ from: r.alice.address, to: r.registrar,
            value: cost + GRAM('0.5'), body: renewV2Body({ queryId: 1n, nameHash, numYears: 1 }) });
        await r.st.step();                                    // accepted at grace-1
        r.bc.now = expiresAt + GRACE + 7200;                  // the push lands 2h late
        const txs = await r.st.drain();
        const atRes = txsTo(txs, r.resolver).map(t => verdictOf(t).exit);
        const rv = await resView(r, nameHash);
        const o = await ownership(r, nameHash, item);
        log(`renew accepted at grace-1, resolver push 2h late: exits=[${atRes.join(',')}] ` +
            `resolverOwner=${rv.owner?.toString().slice(-6)} exp=${rv.expiresAt} ` +
            `resolvable=${rv.resolvable} regExp=${o.regExpiry}`);
        expect(atRes.every(e => e === 0)).toBe(true);
        expect(rv.owner!.equals(r.alice.address)).toBe(true); // R8-7: re-established, not dropped
        expect(rv.expiresAt).toBe(o.regExpiry);
        expect(rv.resolvable).toBe(true);
    });
});
