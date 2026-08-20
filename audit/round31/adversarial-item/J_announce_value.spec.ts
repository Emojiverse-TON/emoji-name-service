/**
 * R31 / J — WHERE AN OPERATOR'S ANNOUNCEMINTER VALUE ENDS UP.
 *
 * `AnnounceMinter` forwards the admin's whole attached value to `storage.minter`
 * as `ConfirmNftCollection` at CARRY_ALL_REMAINING_MESSAGE_VALUE. When nothing
 * is staged at the registrar the op is refused (ERR_NO_PENDING_COLLECTION) and
 * `refundAndStop` sends the value back as a RejectedRefund.
 *
 * PRE-R31 the collection answered that with a rejection of its own, which the
 * registrar's R25-6b exemption then absorbed — i.e. the value came to rest in the
 * REGISTRAR, where `WithdrawFees` can get it out. POST-R31 the collection keeps
 * it on the first hop, and the collection has no withdrawal op.
 *
 * R24-4's design note says this step is "retryable rather than one-shot", so an
 * operator hitting it is the expected case, not an error case.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell } from '@ton/core';
import { deployStack, GRAM as G, wireCollection } from '../../../tests/_fixture';
import { announceMinterBody } from '../../../wrappers/EmojiNft';
import { log, banner, TAG, balOf } from './_r31';

describe(`R31/J — AnnounceMinter value destination [${TAG}]`, () => {
    it('J1 — AnnounceMinter with nothing staged: who ends up holding the value?', async () => {
        banner();
        // wired stack: the pointer is already promoted, so a further announce
        // reaches ERR_NO_PENDING_COLLECTION — the retry case R24-4 designed for
        const s = await deployStack({ withResolver: true });
        await wireCollection(s as any);
        for (const v of ['0.2', '1', '5']) {
            const c0 = await balOf(s.bc, s.collection);
            const r0 = await balOf(s.bc, s.registrar);
            const res = await s.admin.send({ to: s.collection, value: G(v),
                body: announceMinterBody(), sendMode: 1 });
            const dc = (await balOf(s.bc, s.collection)) - c0;
            const dr = (await balOf(s.bc, s.registrar)) - r0;
            log(`announce ${v.padStart(4)} GRAM, nothing staged: txs=${res.transactions.length} `
              + `collection ${dc >= 0n ? '+' : ''}${dc}   registrar ${dr >= 0n ? '+' : ''}${dr}`);
        }
        log('collection delta = BURNED (no withdraw op); registrar delta = recoverable via WithdrawFees');
        expect(true).toBe(true);
    }, 900_000);
});
