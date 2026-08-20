/**
 * R30/R1 — THE LEGACY RESOLVER'S `recordCount` ON THE SAME-OWNER SYNC PATH.
 *
 * emoji_resolver_v2.tolk:315-320, the SyncNameOwner arm:
 *
 *     storage.names.set(msg.labelHash, {
 *         owner: msg.newOwner,
 *         recordCount: keepRecords == null ? 0
 *                                          : (prev.isFound ? prev.loadValue().recordCount : 0),
 *         ...
 *     });
 *
 * `prev.loadValue()` has already been called twice above this line (once at 281
 * for the owner comparison and once at 310 for the extend-only check). If a
 * third call is not idempotent, or if the ternary picks the wrong branch, the
 * per-name category cap (MAX_CATEGORIES_PER_NAME = 8, V7-22 — the only thing
 * standing between one cheap name and unbounded permanent rent on a SHARED
 * contract) can be reset to 0 while the records themselves survive.
 *
 * The resolver is not deployed by `scripts/deployPlan.ts` (`withLegacyResolver`
 * defaults to false) and preflight D-1 pins `resolverCount() == 0`, so nothing
 * here is on the launch path. It ships in the archive as one of the four
 * contracts, so it is measured rather than assumed.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { readFileSync } from 'fs';
import {
    resolverStorageCell, resolverAddress, syncNameOwnerBody, setRecordBody,
    walletRecordCell, catId, CATEGORY_WALLET,
} from '../../../wrappers/EmojiResolverV2';

const code = (n: string) => Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));
const log = (s = '') => console.log('  ' + s);
const G = (n: string) => toNano(n);
const exitAt = (r: any, a: Address) => {
    const tx = r.transactions.filter((t: any) => t.inMessage?.info?.dest?.equals?.(a)).pop();
    return tx?.description?.computePhase?.exitCode;
};

describe('R30/R1 — resolver recordCount across a same-owner SyncNameOwner', () => {
    let bc: Blockchain;
    let registrar: SandboxContract<TreasuryContract>;   // stand in for the real one
    let holder: SandboxContract<TreasuryContract>;
    let resolver: Address;
    const LABEL = 0x1234abcdn;

    beforeAll(async () => {
        bc = await Blockchain.create();
        bc.now = 1800000000;
        registrar = await bc.treasury('registrar', { balance: toNano('10000') });
        holder = await bc.treasury('holder', { balance: toNano('10000') });
        const admin = await bc.treasury('admin', { balance: toNano('10000') });
        const data = resolverStorageCell({ admin: admin.address, registrar: registrar.address });
        resolver = resolverAddress(code('emoji_resolver_v2'), {
            admin: admin.address, registrar: registrar.address });
        await bc.sendMessage(internal({ from: admin.address, to: resolver, value: G('50'),
            body: beginCell().endCell(),
            stateInit: { code: code('emoji_resolver_v2'), data } }));
    });

    /** How many categories the resolver currently believes this name holds. */
    async function countAccepted(from: SandboxContract<TreasuryContract>, start: number) {
        let accepted = 0;
        for (let i = start; i < start + 20; i++) {
            const r = await from.send({ to: resolver, value: G('0.3'),
                body: setRecordBody({ labelHash: LABEL, category: catId('probe' + i),
                                      record: walletRecordCell(from.address) }) });
            const e = exitAt(r, resolver);
            if (e === 0) accepted++; else break;
        }
        return accepted;
    }

    it('R1-1 the cap is 8, and a same-owner re-sync must not reset the counter', async () => {
        const expires = (bc.now ?? 0) + 31536000;
        await registrar.send({ to: resolver, value: G('0.3'),
            body: syncNameOwnerBody({ labelHash: LABEL, newOwner: holder.address, expiresAt: expires }) });

        // fill the name to the cap
        const first = await countAccepted(holder, 0);
        log(`categories accepted from empty      : ${first}  (MAX_CATEGORIES_PER_NAME = 8)`);
        expect(first).toBe(8);
        const over = await holder.send({ to: resolver, value: G('0.3'),
            body: setRecordBody({ labelHash: LABEL, category: catId('probeX'),
                                  record: walletRecordCell(holder.address) }) });
        log(`the 9th                             : exit ${exitAt(over, resolver)} (407 TOO_MANY_RECORDS)`);
        expect(exitAt(over, resolver)).toBe(407);

        // Now the SAME-OWNER re-sync — the permissionless ResyncOwner path in
        // production, which V7-14 made records-preserving.
        const re = await registrar.send({ to: resolver, value: G('0.3'),
            body: syncNameOwnerBody({ labelHash: LABEL, newOwner: holder.address, expiresAt: expires }) });
        log(`same-owner SyncNameOwner            : exit ${exitAt(re, resolver)}`);
        expect(exitAt(re, resolver)).toBe(0);

        // records must survive (V7-14) ...
        const dns = await bc.runGetMethod(resolver, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeUint(0, 8).endCell() } as any,
            { type: 'int', value: 0n } as any,
        ]).catch(() => null);
        const after = await countAccepted(holder, 100);
        log(`categories accepted AFTER the resync: ${after}   (0 == the counter was preserved)`);
        if (after > 0) {
            log('');
            log('  !! the counter was RESET: the per-name cap can be re-armed by any');
            log('     party who can trigger a same-owner sync, so the V7-22 bound on');
            log('     the SHARED resolver\'s state is not a bound at all.');
        }
        expect(after).toBe(0);
    });

    it('R1-2 a REAL owner change still wipes, and the counter goes back to 0', async () => {
        const other = await bc.treasury('other', { balance: toNano('10000') });
        const expires = (bc.now ?? 0) + 31536000;
        await registrar.send({ to: resolver, value: G('0.3'),
            body: syncNameOwnerBody({ labelHash: LABEL, newOwner: other.address, expiresAt: expires }) });
        const n = await countAccepted(other, 200);
        log(`after a genuine owner change, accepted: ${n}  (8 == records were wiped, as designed)`);
        expect(n).toBe(8);
    });
});
