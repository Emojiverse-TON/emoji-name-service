// R17-E. DEAD STATE / NO ESCAPE HATCH (TOB-MSIG-5 class): places value can come
// to rest with no path out, and states no op can leave.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import {
    deployStack, GRAM, YEAR, GRACE, legacyFees, Labels, printSends, sendsOf, internal,
    phases, num, bal, stateHash, accType, register, wire, itemAddress, ITEM_CODE,
    itemData, itemTerm, regOwner, exitOrRefusal, attest, sigUntil, ATT_PURPOSE,
    regNameHash, uriSuffixCell, withdrawFeesBody, setFeeDestinationBody, addResolverBody,
    setPartnerBody, initiateAdminTransferBody, startAuctionBody, placeBidBody,
    settleAuctionBody, cancelAuctionBody, transferBody, commitBody, commitmentHash,
    revealBody, registerOps, setReferrerRateBody,
} from './_r17';

const ZERO = new Address(0, Buffer.alloc(32, 0));
const MC   = new Address(-1, Buffer.alloc(32, 0xaa));
const NAME = '\u{1F680}\u{1F319}';
const NAME3 = '\u{1F680}\u{1F319}\u{1F41B}';

describe('R17-E — dead state', () => {
    it('E1 — SetFeeDestination has no zero-address and no workchain guard; every payout follows it', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        await wire(s);
        await register(s, NAME, 2, buyer);
        const L = new Labels().add(s.registrar, 'REGISTRAR').add(ZERO, 'ZERO-ADDR').add(MC, 'MASTERCHAIN');

        // the whole address-taking admin-setter family, measured
        const guards: [string, Cell][] = [
            ['InitiateAdminTransfer(0:00..0)', initiateAdminTransferBody(ZERO)],
            ['AddResolver(0:00..0)', addResolverBody(ZERO)],
            ['AddResolver(masterchain)', addResolverBody(MC)],
            ['SetPartner(0:00..0, 100bps)', setPartnerBody(ZERO, 100)],
            ['SetPartner(masterchain, 100bps)', setPartnerBody(MC, 100)],
            ['SetReferrerRate(0:00..0, 100bps)', setReferrerRateBody(ZERO, 100)],
            ['SetFeeDestination(0:00..0)', setFeeDestinationBody(ZERO)],
            ['SetFeeDestination(masterchain)', setFeeDestinationBody(MC)],
        ];
        console.log('\n  address-taking admin setter            exit   verdict');
        const accepted: string[] = [];
        for (const [name, body] of guards) {
            const r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body });
            const e = exitOrRefusal(r, s.registrar);
            if (e === 0) accepted.push(name);
            console.log(`  ${name.padEnd(38)} ${String(e).padStart(4)}   ${e === 0 ? 'ACCEPTED' : 'refused'}`);
        }
        console.log(`  -> accepted a zero / off-chain destination: ${accepted.join(', ')}`);
        // the family's own precedent: the ADMIN-AUTHORITY setter refuses zero
        expect(exitOrRefusal(await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: initiateAdminTransferBody(ZERO) }), s.registrar)).toBe(422);
        // the PAYOUT-DESTINATION setter does not
        expect(exitOrRefusal(await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setFeeDestinationBody(ZERO) }), s.registrar)).toBe(0);

        // it is now the zero address again; drain the treasury into it
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setFeeDestinationBody(ZERO) });
        const free = await num(s.bc, s.registrar, 'freeBalance');
        const res = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: withdrawFeesBody(free, s.admin.address) });
        printSends(`WithdrawFees(${Number(free) / 1e9} GRAM) with feeDestination = 0:00..00`, res, L);
        console.log(`  registrar exit ${exitOrRefusal(res, s.registrar)}; ` +
            `balance parked at the zero address: ${Number(await bal(s.bc, ZERO)) / 1e9} GRAM, ` +
            `account state = ${await accType(s.bc, ZERO)}`);
        console.log(`  (WithdrawFees ignores its own \`to\` field by design — decision #6 — and uses ` +
            `feeDestination; the send is NoBounce + IGNORE_ERRORS, so nothing comes back)`);
        expect(exitOrRefusal(res, s.registrar)).toBe(0);
        expect(await bal(s.bc, ZERO)).toBeGreaterThan(0n);
    });

    it('E2 — auction lots: every reachable lot state has an exit', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const bidder = await s.bc.treasury('bidder');
        const stranger = await s.bc.treasury('stranger');
        await wire(s);
        const mk = async (name: string) => {
            const h = regNameHash(name), c = uriSuffixCell(name);
            await s.admin.send({ to: s.registrar, value: GRAM('0.5'),
                body: startAuctionBody({ nameHash: h, name, emojiCount: 3, numYears: 1,
                    startBid: toNano('150'), duration: 86400, content: c,
                    signature: attest(h, 3, c, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n,
                        ATT_PURPOSE.startAuction), sigValidUntil: sigUntil(s.bc) }) });
            return h;
        };
        // (a) unbid lot: settle refused, cancel works
        const hA = await mk(NAME3);
        const sA = await stranger.send({ to: s.registrar, value: GRAM('0.1'), body: settleAuctionBody(hA) });
        console.log(`  unbid lot: settle -> ${exitOrRefusal(sA, s.registrar)} (431 AUCTION_LIVE), ` +
            `cancel -> ${exitOrRefusal(await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: cancelAuctionBody(hA) }), s.registrar)}`);
        expect(await num(s.bc, s.registrar, 'hasAuction', [hA])).toBe(0n);

        // (b) bidded lot: cancel refused forever, settle is the only exit
        const hB = await mk(NAME3);
        await bidder.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(hB) });
        const cB = await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: cancelAuctionBody(hB) });
        console.log(`  bidded lot: cancel -> ${exitOrRefusal(cB, s.registrar)} (431, by design: never strand a bidder)`);
        s.bc.now! += 90000;
        const sB = await stranger.send({ to: s.registrar, value: GRAM('0.1'), body: settleAuctionBody(hB) });
        console.log(`  bidded lot after the window: settle -> ${exitOrRefusal(sB, s.registrar)}, lot gone=${(await num(s.bc, s.registrar, 'hasAuction', [hB])) === 0n}`);
        expect(await num(s.bc, s.registrar, 'hasAuction', [hB])).toBe(0n);

        // (c) is `settle` ever unaffordable? the flat floor is a documented public
        //     interface; check it is enough at mainnet gas with the max resolver set
        const hC = await mk(NAME3.replace('\u{1F41B}', '\u{1F98A}'));
        await bidder.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(hC) });
        s.bc.now! += 90000;
        const sC = await stranger.send({ to: s.registrar, value: GRAM('0.05'), body: settleAuctionBody(hC) });
        console.log(`  settle at exactly the documented 0.05 GRAM floor -> ${exitOrRefusal(sC, s.registrar)}`);
        expect(exitOrRefusal(sC, s.registrar)).toBe(0);
    });

    it('E3 — value with no handler: three different answers across the three contracts', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        const stranger = await s.bc.treasury('stranger');
        await wire(s);
        const { h } = await register(s, NAME, 2, buyer);
        const it = itemAddress(ITEM_CODE(), h, s.collection);
        const junk = beginCell().storeUint(0xdeadbeef, 32).storeUint(0, 64).endCell();

        console.log('\n  target      body            bounceable?  exit   returned to sender');
        for (const [label, addr] of [['REGISTRAR', s.registrar], ['COLLECTION', s.collection],
                                     ['ITEM', it]] as [string, Address][]) {
            for (const bounce of [true, false]) {
                const before = await bal(s.bc, stranger.address);
                const res = await s.bc.sendMessage(internal({
                    from: stranger.address, to: addr, value: GRAM('1'), body: junk, bounce }));
                let back = 0n;
                for (const t of res.transactions)
                    for (const m of t.outMessages.values())
                        if ((m.info as any).dest?.toString() === stranger.address.toString())
                            back += (m.info as any).value.coins;
                const e = phases(res, addr)[0]?.exit;
                console.log(`  ${label.padEnd(11)} unknown op 0xdeadbeef  ${bounce ? 'YES' : 'no '}   ` +
                    `${String(e).padStart(6)}   ${(Number(back) / 1e9).toFixed(9)} of 1.000000000`);
            }
        }
        console.log('  (the registrar was converted to refund-and-return by R13X-6; the collection and');
        console.log('   the item still throw 0xffff, so a bounce-stripping wallet forfeits the value)');
    });

    it('E4 — a name issued to the zero address is dead and stays dead', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        await wire(s);
        const h = regNameHash(NAME), c = uriSuffixCell(NAME), salt = 0x99n;
        await buyer.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h, salt, buyer.address)) });
        s.bc.now! += 120;
        const price = await num(s.bc, s.registrar, 'priceRegister', [2n, 1n]);
        const ops = await registerOps(s.bc, s.registrar, NAME);
        const r = await buyer.send({ to: s.registrar, value: price + ops + GRAM('1'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1,
                newOwner: ZERO, name: NAME, content: c,
                signature: attest(h, 2, c, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) });
        const it = itemAddress(ITEM_CODE(), h, s.collection);
        console.log(`  Reveal with newOwner = 0:00..00 -> registrar exit ${exitOrRefusal(r, s.registrar)}`);
        console.log(`  registry owner = ${(await regOwner(s.bc, s.registrar, h)).toString()}`);
        console.log(`  NFT owner      = ${(await itemData(s.bc, it)).owner?.toString()}`);
        console.log(`  the name is now owned by an address with no key: no transfer, no records,`);
        console.log(`  no renewal by anyone else. Only the ${GRACE / 86400}-day lapse frees it.`);
        expect(exitOrRefusal(r, s.registrar)).toBe(0);
        expect((await regOwner(s.bc, s.registrar, h)).toString()).toBe(ZERO.toString());
    });

    it('E5 — the escrow/reserve accounting a lost payout leaves behind', async () => {
        // If a partner or referrer payout is SKIPPED (IGNORE_ERRORS) the registrar
        // has already netted it out of totalRevenue. Check whether the money is at
        // least still withdrawable rather than reserved into limbo.
        const s = await deployStack({ referralBps: 500 });
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        await wire(s);
        const before = await num(s.bc, s.registrar, 'freeBalance');
        const { h } = await register(s, NAME, 2, buyer);
        const t = await s.bc.runGetMethod(s.registrar, 'traction', []);
        // traction() = (totalRevenue, totalNames, totalRegistrations, totalRenewals)
        const rev = t.stackReader.readBigNumber();
        const names = t.stackReader.readBigNumber();
        const regs = t.stackReader.readBigNumber();
        console.log(`  after one registration: totalRevenue=${Number(rev) / 1e9} GRAM, ` +
            `totalNames=${names}, totalRegistrations=${regs}`);
        console.log(`  freeBalance ${Number(before) / 1e9} -> ${Number(await num(s.bc, s.registrar, 'freeBalance')) / 1e9}`);
        console.log(`  totalNames=${await num(s.bc, s.registrar, 'totalNames')} ` +
            `(rent reserve = totalNames * 0.0016 GRAM; totalNames never decreases and no ` +
            `\`names\` entry is ever deleted, so the counter and the map cannot drift)`);
        expect(regs).toBe(1n);
    });
});
