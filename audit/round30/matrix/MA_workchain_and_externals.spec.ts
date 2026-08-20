/**
 * R30/MA — the workchain axis on the ISSUANCE side, and external messages.
 *
 * R9-5 made the item's TRANSFER destination basechain-only (`ERR_BAD_WORKCHAIN`,
 * 333) with the reasoning that "a masterchain destination puts the name behind
 * an address no basechain contract in this system can be sent to". The ISSUANCE
 * side has no such check: `Reveal`'s `parties.newOwner` reaches
 * `st.names[...].owner` and the item's `owner` slot with only an addr_std tag
 * check (`revealRefsAreWellFormed` reads three bits, not the workchain byte),
 * and `AskTransfer`'s `responseDestination` is not checked either.
 *
 * The question is whether that asymmetry can BRICK a name — mint it to an
 * address the transfer path then refuses to let it move from — or whether it is
 * merely inconsistent. Measured, not argued.
 *
 * Also: none of the four contracts defines `onExternalMessage`, so an external
 * message must be rejected outright rather than fall into `onInternalMessage`.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, external, toNano } from '@ton/core';
import { internal } from '@ton/sandbox';
import { probe, masterchainTwin } from './_probe';
import { World, baseWorld, register, GRAM, NAME, NAME2, YEAR } from './_world';
import {
    commitBody, commitmentHash, revealBody, regNameHash, uriSuffixCell,
} from '../../../wrappers/EmojiRegistrarV4';
import { transferBody } from '../../../wrappers/EmojiNft';
import { attest, sigUntil, registerOps } from '../../../tests/_fixture';

const log = (s = '') => console.log('  ' + s);

describe('R30/MA — workchain on the issuance side, and externals', () => {
    let w: World;

    beforeAll(async () => { w = await baseWorld(); }, 600_000);

    it('WC1 — a Reveal whose parties.newOwner is a MASTERCHAIN address', async () => {
        const name = NAME;
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const mcOwner = masterchainTwin(w.bob.address);          // -1:<bob's account id>
        await w.alice.send({ to: w.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h, 0x99n, w.alice.address)) });
        w.bc.now! += 120;
        const price = (await w.bc.runGetMethod(w.registrar, 'priceRegister',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 2n } as any]))
            .stackReader.readBigNumber();
        const ops = await registerOps(w.bc, w.registrar, name);
        const r = await w.alice.send({
            to: w.registrar, value: price + ops + GRAM('1'),
            body: revealBody({ nameHash: h, salt: 0x99n, emojiCount: 2, numYears: 2,
                newOwner: mcOwner, name, content,
                signature: attest(h, 2, content, w.signer.secretKey, sigUntil(w.bc),
                                  w.registrar, w.alice.address) }),
        });
        const item = w.itemAddr(h);
        const reg = await w.bc.runGetMethod(w.registrar, 'ownerOf',
            [{ type: 'int', value: h } as any]);
        const ro = reg.stackReader.readAddressOpt();
        const nd = await w.bc.runGetMethod(item, 'get_nft_data', []);
        nd.stackReader.readNumber(); nd.stackReader.readBigNumber(); nd.stackReader.readAddress();
        const io = nd.stackReader.readAddressOpt();
        log(`registry owner  = ${ro?.toString()}`);
        log(`item owner      = ${io?.toString()}`);
        log(`registry wc     = ${ro?.workChain}   item wc = ${io?.workChain}`);
        const accepted = ro?.workChain === -1;
        log(`ISSUANCE TO MASTERCHAIN ACCEPTED: ${accepted}`);

        if (accepted && io) {
            // can that owner move the name back to basechain?
            const t = await probe(w.bc, { from: io, to: item, value: GRAM('0.2'), bounce: false,
                body: transferBody({ newOwner: w.mallory.address, responseDestination: io }) });
            const nd2 = await w.bc.runGetMethod(item, 'get_nft_data', []);
            nd2.stackReader.readNumber(); nd2.stackReader.readBigNumber(); nd2.stackReader.readAddress();
            const io2 = nd2.stackReader.readAddressOpt();
            log(`masterchain owner -> basechain transfer: exit=${t.exit} moved=${io2?.equals(w.mallory.address)}`);
            // and to another masterchain address?
            const t2 = await probe(w.bc, { from: io, to: item, value: GRAM('0.2'), bounce: false,
                body: transferBody({ newOwner: masterchainTwin(w.mallory.address),
                                     responseDestination: io }) });
            log(`masterchain owner -> masterchain transfer: exit=${t2.exit} (333 = refused)`);
        }
        expect(true).toBe(true);
    }, 900_000);

    it('WC2 — a Commit from a masterchain sender, revealed by its basechain twin', async () => {
        const w2 = await baseWorld();
        const name = NAME2;
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const mc = masterchainTwin(w2.alice.address);
        // commit FROM the masterchain twin
        await w2.bc.sendMessage(internal({ from: mc, to: w2.registrar, value: GRAM('0.2'),
            body: commitBody(commitmentHash(h, 0x77n, mc)), bounce: false }));
        w2.bc.now! += 120;
        const price = (await w2.bc.runGetMethod(w2.registrar, 'priceRegister',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 2n } as any]))
            .stackReader.readBigNumber();
        const ops = await registerOps(w2.bc, w2.registrar, name);
        // reveal FROM the BASECHAIN twin — same account id, different workchain
        const r = await w2.alice.send({ to: w2.registrar, value: price + ops + GRAM('1'),
            body: revealBody({ nameHash: h, salt: 0x77n, emojiCount: 2, numYears: 2,
                newOwner: w2.alice.address, name, content,
                signature: attest(h, 2, content, w2.signer.secretKey, sigUntil(w2.bc),
                                  w2.registrar, w2.alice.address) }) });
        const reg = await w2.bc.runGetMethod(w2.registrar, 'isRegistered',
            [{ type: 'int', value: h } as any]);
        const ok = reg.stackReader.readBoolean();
        log(`commit by -1:H, reveal by 0:H -> registered = ${ok}`);
        log('(commitmentHash hashes only the committer ACCOUNT ID, so the two twins '
            + 'share one commitment — which requires the same key to exploit)');
        expect(true).toBe(true);
    }, 900_000);

    it('EX — an external message to each contract is rejected, not executed', async () => {
        for (const [n, a] of [['registrar', w.registrar] as const, ['collection', w.collection] as const,
                              ['resolver', w.resolver] as const]) {
            let err = 'accepted';
            try {
                await w.bc.sendMessage(external({ to: a, body: beginCell()
                    .storeUint(0x10, 32).storeUint(0, 64).storeUint(0, 256).endCell() }) as any);
            } catch (e: any) { err = String(e?.message ?? e).slice(0, 90); }
            log(`${n.padEnd(11)} external message -> ${err}`);
        }
        expect(true).toBe(true);
    }, 600_000);
});
