import { announceMinterBody } from '../../../wrappers/EmojiNft';
/**
 * R17 / name→hash→index→resolution — THE RAGGED `rawName`.
 *
 * `bitsHash()` is SHA256U: it throws a cell-underflow when the slice's bit count
 * is not a multiple of 8. R10-3 found this on the `checkName` GET METHOD and
 * fixed it THERE (emoji_registrar_v4.tolk:4084) rather than in
 * `checkCanonicalName` itself (:984-987), which is the function the paid Reveal
 * calls. R14B1-5 then converted every name-policy refusal on Reveal from `throw`
 * to `refundAndStop` precisely so a buyer is not billed for a name the chain
 * refuses. A ragged `rawName` walks straight past that conversion.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    deployStack, Stack, GRAM, nameCell, attest, ATT_PURPOSE, sigUntil, uriSuffixCell,
    exitOf, registerOps, regNameHash, totalReceived,
} from '../../../tests/_fixture';
import {
    setNftCollectionBody, commitBody, commitmentHash, revealBody,
} from '../../../wrappers/EmojiRegistrarV4';
import { sha } from './_corpus';

let s: Stack & { admin: any };
beforeAll(async () => {
    s = await deployStack({ fund: '400' });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
}, 300000);

describe('H. a ragged rawName defeats refundAndStop on the paid door', () => {
    it('checkName (the getter) answers 457; the Reveal path throws exit 9', async () => {
        const nm = '\u{1F680}\u{1F319}';
        const ragged = beginCell().storeBuffer(Buffer.from(nm, 'utf-8')).storeUint(0, 4).endCell();
        expect(ragged.bits.length % 8).toBe(4);

        // (a) the published oracle: R10-3's guard turns it into the documented code
        let getExit = 0;
        try {
            const r = await s.bc.runGetMethod(s.registrar, 'checkName',
                [{ type: 'cell', cell: ragged } as any, { type: 'int', value: 2n } as any]);
            getExit = r.exitCode;
        } catch (e: any) { getExit = e?.exitCode ?? -999; }
        console.log(`\n  checkName(ragged) -> exit ${getExit}   (457 = the documented malformed-UTF-8 code)`);
        expect(getExit).toBe(457);

        // (b) the paid door, same bytes
        const buyer = await s.bc.treasury('buyer');
        const h = regNameHash(nm);
        const content = uriSuffixCell(nm);
        const salt = 99n;
        await buyer.send({ to: s.registrar, value: GRAM('0.1'), sendMode: 1,
            body: commitBody(commitmentHash(h, salt, buyer.address)) });
        s.bc.now! += 120;
        const su = sigUntil(s.bc);
        const sig = attest(h, 2, content, s.signer.secretKey, su, s.registrar, buyer.address, 0n, ATT_PURPOSE.reveal);
        const ops = await registerOps(s.bc, s.registrar, nm);
        const paid = GRAM('120') + ops;
        const before = await buyer.getBalance();
        const r = await buyer.send({
            to: s.registrar, value: paid, sendMode: 1,       // sendMode 1 = pay fees separately
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, sigValidUntil: su,
                               newOwner: buyer.address, rawName: ragged, content, signature: sig }),
        });
        const exit = exitOf(r, s.registrar);
        const back = totalReceived(r, buyer.address);
        const regTx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.toString() === s.registrar.toString());
        console.log(`  Reveal with the SAME ragged cell -> registrar exit ${exit}` +
                    `, aborted=${(regTx!.description as any).aborted}` +
                    `, out-messages ${regTx!.outMessages.size}`);
        console.log(`  paid ${(Number(paid) / 1e9).toFixed(4)} GRAM, returned ${(Number(back) / 1e9).toFixed(4)} GRAM`);
        console.log(`  (the value comes back ONLY because @ton/sandbox's treasury sets the bounce`);
        console.log(`   bit; R8-12 measures real wallets stripping it — OpenMask does)`);
        expect(exit).toBe(9);              // TVM cell underflow, NOT a refundAndStop code
        // the ONE out-message is the bounce itself — no RejectedRefund, no excess return
        expect(regTx!.outMessages.size).toBeLessThanOrEqual(1);
    }, 300000);

    it('the same cell shape with a non-bouncing sender loses the whole payment', async () => {
        const nm = '\u{1F680}\u{1F308}';
        const ragged = beginCell().storeBuffer(Buffer.from(nm, 'utf-8')).storeUint(0, 4).endCell();
        const buyer = await s.bc.treasury('buyer2');
        const h = regNameHash(nm);
        const content = uriSuffixCell(nm);
        const salt = 7n;
        await buyer.send({ to: s.registrar, value: GRAM('0.1'), sendMode: 1,
            body: commitBody(commitmentHash(h, salt, buyer.address)) });
        s.bc.now! += 120;
        const su = sigUntil(s.bc);
        const sig = attest(h, 2, content, s.signer.secretKey, su, s.registrar,
                           buyer.address, 0n, ATT_PURPOSE.reveal);   // R24-1: the payer
        const ops = await registerOps(s.bc, s.registrar, nm);
        const paid = GRAM('120') + ops;
        const regBefore = (await s.bc.getContract(s.registrar)).balance;
        const r = await s.bc.sendMessage((await import('@ton/sandbox')).internal({
            from: buyer.address, to: s.registrar, value: paid, bounce: false,
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, sigValidUntil: su,
                               newOwner: buyer.address, rawName: ragged, content, signature: sig }),
        }));
        const regAfter = (await s.bc.getContract(s.registrar)).balance;
        const kept = regAfter - regBefore;
        console.log(`\n  bounce-stripped buyer: paid ${(Number(paid) / 1e9).toFixed(4)} GRAM,` +
                    ` registrar balance +${(Number(kept) / 1e9).toFixed(4)} GRAM, returned 0`);
        expect(kept).toBeGreaterThan(GRAM('119'));
    }, 300000);
});
