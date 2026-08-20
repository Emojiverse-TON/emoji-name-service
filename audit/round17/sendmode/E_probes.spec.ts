// E — the remaining brief items, measured.
//
//  E.1  the one +2 site the code calls "load-bearing": syncAllResolvers on the
//       OwnerSynced path, funded only by the item's compile-time NOTIFY_VALUE.
//       Does it actually reach all MAX_RESOLVERS at the contract's own minimum?
//  E.2  mode 128 (CARRY_ALL_BALANCE) authorization, and obligations in flight.
//  E.3  the PAY_FEES_SEPARATELY bodies the registrar pays for are size-bounded.
//  E.4  ACTION-phase failure does not bounce. Compute-phase failure does.
//       (+16 SEND_MODE_BOUNCE_ON_ACTION_FAIL is what converts one to the other,
//        and the census shows zero uses of it.)
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import {
    deployStack, sigUntil, regNameHash, uriSuffixCell, registerOps, attest, exitOrRefusal,
    nameCell,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody, addResolverBody,
    startAuctionBody, placeBidBody, settleAuctionBody, adminMintBody, adminImportBody,
    withdrawFeesBody, signAttestationV2, ATT_PURPOSE, DEFAULT_PRICES,
} from '../../../wrappers/EmojiRegistrarV4';
import { transferBody, resyncOwnerBody , announceMinterBody } from '../../../wrappers/EmojiNft';
import { resolverStorageCell } from '../../../wrappers/EmojiResolverV2';
import { legacyFees, phases, received, bal, setBal, getInt, g } from './_sm';
import { Blockchain, internal } from '@ton/sandbox';
import { contractAddress } from '@ton/core';
import { readFileSync } from 'fs';

const NAME = '\u{1F680}\u{1F319}';
const NH = regNameHash(NAME);
let S: any, SNAP: any, ITEM: Address, OWNER: any;
const RESOLVERS: Address[] = [];

beforeAll(async () => {
    const s = await deployStack({ fund: '50', withResolver: false });
    legacyFees(s.bc);
    await s.admin.send({ to: s.registrar, value: toNano('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: toNano('0.2'), body: announceMinterBody() });

    // three REAL resolver contracts, all wired to this registrar (MAX_RESOLVERS)
    const RES = Cell.fromBase64(readFileSync('build/emoji_resolver_v2.boc.b64', 'utf-8'));
    for (let i = 0; i < 3; i++) {
        const data = resolverStorageCell({ admin: s.admin.address, registrar: s.registrar });
        // three distinct addresses: vary the admin so the storage cell differs
        const admin2 = (await s.bc.treasury(`radm${i}`, { balance: toNano('10') })).address;
        const d2 = resolverStorageCell({ admin: admin2, registrar: s.registrar });
        const addr = contractAddress(0, { code: RES, data: d2 });
        await s.bc.sendMessage(internal({ from: s.admin.address, to: addr, value: toNano('5'),
            body: beginCell().endCell(), stateInit: { code: RES, data: d2 } }));
        const r = await s.admin.send({ to: s.registrar, value: toNano('0.05'), body: addResolverBody(addr) });
        expect(phases(r, s.registrar).exit, `AddResolver ${i}`).toBe(0);
        RESOLVERS.push(addr);
        void data;
    }
    expect(await getInt(s.bc, s.registrar, 'resolverCount')).toBe(3n);

    const buyer = await s.bc.treasury('buyer', { balance: toNano('5000000') });
    const ct = uriSuffixCell(NAME);
    await buyer.send({ to: s.registrar, value: toNano('0.05'),
        body: commitBody(commitmentHash(NH, 1n, buyer.address)) });
    s.bc.now! += 120;
    const ops = await registerOps(s.bc, s.registrar, NAME);
    const rr = await buyer.send({ to: s.registrar, value: DEFAULT_PRICES.p2 + ops,
        body: revealBody({ nameHash: NH, salt: 1n, emojiCount: 2, numYears: 1,
            newOwner: buyer.address, name: NAME, content: ct,
            signature: attest(NH, 2, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) });
    expect(exitOrRefusal(rr, s.registrar), 'registration with 3 resolvers').toBe(0);
    ITEM = s.itemAddr(NH); OWNER = buyer; S = s; SNAP = s.bc.snapshot();
}, 600000);

async function ownerAt(res: Address): Promise<string> {
    const r = await S.bc.runGetMethod(res, 'name_owner', [{ type: 'int', value: NH } as any]);
    const a = r.stackReader.readAddressOpt();
    return a ? a.toString() : 'none';
}

describe('E · remaining probes', () => {
    it('E.1 the load-bearing +2: OwnerSynced fan-out to 3 resolvers at minimum transfer value', async () => {
        for (const v of ['0.211', '0.25', '0.5', '1.0']) {
            await S.bc.loadFrom(SNAP);
            const dest = await S.bc.treasury('dest', { balance: toNano('1000') });
            const r = await OWNER.send({ to: ITEM, value: toNano(v),
                body: transferBody({ newOwner: dest.address, responseDestination: null,
                    forwardTonAmount: 0n, forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
            const regPh = phases(r, S.registrar);
            const owners = [] as string[];
            for (const res of RESOLVERS) owners.push((await ownerAt(res)) === dest.address.toString() ? 'buyer' : 'STALE');
            const regOwner = await S.bc.runGetMethod(S.registrar, 'ownerOf', [{ type: 'int', value: NH } as any]);
            console.log(`\n[E.1] transfer value ${v}`);
            console.log(`      registrar OwnerSynced: exit=${regPh.exit} aborted=${regPh.aborted}`
                + ` actOk=${regPh.actionSuccess} total=${regPh.totalActions} skipped=${regPh.skipped}`);
            console.log(`      registry owner == new owner: `
                + `${regOwner.stackReader.readAddress().toString() === dest.address.toString()}`);
            console.log(`      resolver bindings: ${owners.join(' ')}`);
            if (v === '0.211') {
                expect(regPh.exit).toBe(0);
            }
        }
    });

    it('E.1b the same fan-out with the registrar starved (V7-1 is about the registrar paying)', async () => {
        for (const inject of [null, toNano('0.05'), 0n]) {
            await S.bc.loadFrom(SNAP);
            if (inject !== null) await setBal(S.bc, S.registrar, inject);
            const dest = await S.bc.treasury('dest2', { balance: toNano('1000') });
            const r = await OWNER.send({ to: ITEM, value: toNano('0.211'),
                body: transferBody({ newOwner: dest.address, responseDestination: null,
                    forwardTonAmount: 0n, forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
            const regPh = phases(r, S.registrar);
            const owners = [] as string[];
            for (const res of RESOLVERS) owners.push((await ownerAt(res)) === dest.address.toString() ? 'ok' : 'STALE');
            console.log(`  [balance] registrar=${inject === null ? 'natural' : g(inject)}`
                + ` exit=${regPh.exit} aborted=${regPh.aborted} actOk=${regPh.actionSuccess}`
                + ` total=${regPh.totalActions} skipped=${regPh.skipped} | resolvers ${owners.join(' ')}`);
        }
    });

    it('E.2 mode 128 (CARRY_ALL_BALANCE) authorization is strict', async () => {
        const cases: [string, () => Promise<any>][] = [
            ['stranger sends AskTransfer', async () => {
                const x = await S.bc.treasury('stranger', { balance: toNano('100') });
                return x.send({ to: ITEM, value: toNano('0.5'), body: transferBody({
                    newOwner: x.address, responseDestination: x.address, forwardTonAmount: 1n,
                    forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
            }],
            ['owner, masterchain newOwner', async () => OWNER.send({ to: ITEM, value: toNano('0.5'),
                body: transferBody({ newOwner: new Address(-1, OWNER.address.hash),
                    responseDestination: OWNER.address, forwardTonAmount: 1n,
                    forwardPayload: beginCell().storeUint(0, 1).endCell() }) })],
            ['owner, empty forward_payload', async () => {
                const d = await S.bc.treasury('d3', { balance: toNano('10') });
                return OWNER.send({ to: ITEM, value: toNano('0.5'), body: transferBody({
                    newOwner: d.address, responseDestination: OWNER.address, forwardTonAmount: 1n,
                    forwardPayload: null, conformant: false }) });
            }],
            ['owner, underfunded', async () => {
                const d = await S.bc.treasury('d4', { balance: toNano('10') });
                return OWNER.send({ to: ITEM, value: toNano('0.2'), body: transferBody({
                    newOwner: d.address, responseDestination: OWNER.address, forwardTonAmount: 1n,
                    forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
            }],
        ];
        console.log(`\n[E.2] the only mode-128 send in the system is behind AskTransfer`);
        for (const [label, run] of cases) {
            await S.bc.loadFrom(SNAP);
            const before = await bal(S.bc, ITEM);
            const r = await run();
            const ph = phases(r, ITEM);
            console.log(`  ${label.padEnd(34)} exit=${String(ph.exit).padStart(4)} aborted=${ph.aborted}`
                + ` total=${ph.totalActions} skipped=${ph.skipped} | item ${g(before)} -> ${g(await bal(S.bc, ITEM))}`);
            expect(ph.exit).not.toBe(0);
        }
        console.log(`  (no mode-32 DESTROY exists anywhere, so 128+32 "messages still in flight" does not apply)`);
    });

    it('E.3 every PAY_FEES_SEPARATELY body the registrar pays for is size-bounded', async () => {
        // sendMint carries `individualContent` as a ref. checkUriSuffix requires
        // remainingRefsCount()==0, so the whole subtree is ONE cell (<=1023 bits)
        // on all four issuance paths — the registrar's forward fee for a mint
        // cannot be inflated by a caller the way the item's `ownership_assigned`
        // can.
        const twoCell = beginCell().storeUint(0x41, 8).storeRef(
            beginCell().storeUint(0x42, 8).endCell()).endCell();
        console.log(`\n[E.3] a 2-cell content on each issuance path`);
        // Reveal
        await S.bc.loadFrom(SNAP);
        const nm = '\u{1F344}\u{1F31E}'; const h = regNameHash(nm);
        await OWNER.send({ to: S.registrar, value: toNano('0.05'),
            body: commitBody(commitmentHash(h, 31n, OWNER.address)) });
        S.bc.now! += 120;
        const ops = await registerOps(S.bc, S.registrar, nm);
        const r1 = await OWNER.send({ to: S.registrar, value: DEFAULT_PRICES.p2 + ops + toNano('1'),
            body: revealBody({ nameHash: h, salt: 31n, emojiCount: 2, numYears: 1,
                newOwner: OWNER.address, name: nm, content: twoCell,
                signature: attest(h, 2, twoCell, S.signer.secretKey, sigUntil(S.bc), S.registrar, OWNER.address) }) });
        console.log(`  Reveal        -> ${exitOrRefusal(r1, S.registrar)} `
            + `(registered=${(await getInt(S.bc, S.registrar, 'isRegistered', [h])) === -1n})`);
        expect(await getInt(S.bc, S.registrar, 'isRegistered', [h])).toBe(0n);
        // StartAuction
        await S.bc.loadFrom(SNAP);
        const lh = regNameHash('\u{1F31F}');
        const r2 = await S.admin.send({ to: S.registrar, value: toNano('0.3'), body: startAuctionBody({
            nameHash: lh, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: 86400,
            name: '\u{1F31F}', content: twoCell,
            signature: signAttestationV2(lh, 1, twoCell, S.signer.secretKey, sigUntil(S.bc),
                S.registrar, S.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        console.log(`  StartAuction  -> ${exitOrRefusal(r2, S.registrar)}`);
        expect(await getInt(S.bc, S.registrar, 'hasAuction', [lh])).toBe(0n);
        // AdminMint
        await S.bc.loadFrom(SNAP);
        const mh = regNameHash('\u{1F984}');
        const r3 = await S.admin.send({ to: S.registrar, value: toNano('1'), body: adminMintBody({
            nameHash: mh, emojiCount: 1, numYears: 1, owner: OWNER.address, name: '\u{1F984}',
            content: twoCell, sigValidUntil: sigUntil(S.bc),
            signature: signAttestationV2(mh, 1, twoCell, S.signer.secretKey, sigUntil(S.bc),
                S.registrar, S.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
        console.log(`  AdminMint     -> ${exitOrRefusal(r3, S.registrar)}`);
        expect(await getInt(S.bc, S.registrar, 'isRegistered', [mh])).toBe(0n);
        // AdminImport
        await S.bc.loadFrom(SNAP);
        const ih = regNameHash('\u{1F419}');
        const r4 = await S.admin.send({ to: S.registrar, value: toNano('1'), body: adminImportBody({
            nameHash: ih, emojiCount: 1, expiresAt: S.bc.now! + 31536000, owner: OWNER.address,
            name: '\u{1F419}', content: twoCell, sigValidUntil: sigUntil(S.bc),
            signature: signAttestationV2(ih, 1, twoCell, S.signer.secretKey, sigUntil(S.bc),
                S.registrar, S.admin.address, 0n, ATT_PURPOSE.adminImport) }) });
        console.log(`  AdminImport   -> ${exitOrRefusal(r4, S.registrar)}`);
        expect(await getInt(S.bc, S.registrar, 'isRegistered', [ih])).toBe(0n);
    });

    it('E.4 an ACTION-phase failure does not bounce; a COMPUTE-phase throw does', async () => {
        // control: compute-phase throw with a bounceable message
        await S.bc.loadFrom(SNAP);
        const stranger = await S.bc.treasury('stranger2', { balance: toNano('100') });
        const b0 = (await S.bc.getContract(stranger.address)).balance;
        const rc = await stranger.send({ to: S.registrar, value: toNano('0.5'),
            body: withdrawFeesBody(1n, stranger.address), bounce: true });
        const pc = phases(rc, S.registrar);
        const a0 = (await S.bc.getContract(stranger.address)).balance;
        console.log(`\n[E.4] COMPUTE throw (401)  exit=${pc.exit} aborted=${pc.aborted}`
            + ` | sender sent 0.5, net ${g(a0 - b0)}  (bounced back)`);

        // subject: action-phase failure with a bounceable message
        await S.bc.loadFrom(SNAP);
        const LOT = '\u{1F31F}'; const LH = regNameHash(LOT);
        await S.admin.send({ to: S.registrar, value: toNano('0.3'), body: startAuctionBody({
            nameHash: LH, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: 86400,
            name: LOT, content: uriSuffixCell(LOT),
            signature: signAttestationV2(LH, 1, uriSuffixCell(LOT), S.signer.secretKey,
                sigUntil(S.bc), S.registrar, S.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        const w = await S.bc.treasury('w4', { balance: toNano('500000') });
        await w.send({ to: S.registrar, value: toNano('150'), body: placeBidBody(LH) });
        S.bc.now! += 86410;
        await setBal(S.bc, S.registrar, toNano('0.02'));
        const settler = await S.bc.treasury('s4', { balance: toNano('100') });
        const b1 = (await S.bc.getContract(settler.address)).balance;
        const rb = (await bal(S.bc, S.registrar));
        const r = await settler.send({ to: S.registrar, value: toNano('0.05'),
            body: settleAuctionBody(LH), bounce: true });
        const pa = phases(r, S.registrar);
        const a1 = (await S.bc.getContract(settler.address)).balance;
        console.log(`      ACTION fail (37)     exit=${pa.exit} aborted=${pa.aborted}`
            + ` actOk=${pa.actionSuccess} actCode=${pa.actionCode}`
            + ` | sender sent 0.05, net ${g(a1 - b1)}  (NOT bounced)`);
        console.log(`      registrar balance ${g(rb)} -> ${g(await bal(S.bc, S.registrar))}`
            + `  (it kept the settler's value)`);
        expect(pa.aborted).toBe(true);
        expect(pa.actionCode).toBe(37);
        // the settler's money did not come back
        expect(a1 - b1).toBeLessThan(-toNano('0.045'));
    });
});
