import { announceMinterBody } from '../../../wrappers/EmojiNft';
// P2 — can the deficit (balance < escrow) be produced with ONLY in-band messages
// the contract itself accepts, on a runbook-shaped registrar? No setBalance, no
// setShardAccount, no forged relay: every message below comes from a real
// treasury that pays for it, or from the admin doing exactly what
// MIGRATION_RUNBOOK step 4 / FRONTEND_TOUCHPOINTS §12 prescribe.
import { describe, it, expect } from 'vitest';
import { Address, toNano } from '@ton/core';
import {
    deployStack, sigUntil, regNameHash, uriSuffixCell, ATT_PURPOSE, exitOrRefusal,
    registerOps, attest,
} from '../../../tests/_fixture';
import {
    signAttestationV2, startAuctionBody, placeBidBody, settleAuctionBody, withdrawFeesBody,
    setNormalizationPolicyBody, commitBody, commitmentHash, revealBody, setNftCollectionBody,
    DEFAULT_PRICES,
} from '../../../wrappers/EmojiRegistrarV4';
import { legacyFees, phases, received, bal, getInt, g } from './_rig';

const H24 = 86400;
const LOT = '\u{1F984}';                 // 🦄 single -> auction-only
const LOTH = regNameHash(LOT);

/** A launch-shaped registrar: collection wired, a few real sales on the books. */
async function launched(opts: { sales?: number; fund?: string } = {}) {
    const s = await deployStack({ fund: opts.fund ?? '50', withResolver: false });
    legacyFees(s.bc);
    await s.admin.send({ to: s.registrar, value: toNano('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: toNano('0.2'), body: announceMinterBody() });
    const buyer = await s.bc.treasury('buyer', { balance: toNano('100000') });
    const names = ['\u{1F680}\u{1F319}', '\u{1F419}\u{1F344}', '\u{1F383}\u{1F311}',
                   '\u{1F30D}\u{1F680}', '\u{1F344}\u{1F383}'];
    for (let i = 0; i < (opts.sales ?? 3); i++) {
        const nm = names[i]; const h = regNameHash(nm); const ct = uriSuffixCell(nm);
        await buyer.send({ to: s.registrar, value: toNano('0.05'),
            body: commitBody(commitmentHash(h, BigInt(i), buyer.address)) });
        s.bc.now! += 120;
        const ops = await registerOps(s.bc, s.registrar, nm);
        const price = DEFAULT_PRICES.p2;                 // 2-emoji tier, 20 GRAM
        const r = await buyer.send({ to: s.registrar, value: price + ops + toNano('1'),
            body: revealBody({ nameHash: h, salt: BigInt(i), emojiCount: 2, numYears: 1,
                newOwner: buyer.address, name: nm, content: ct,
                signature: attest(h, 2, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) });
        expect(exitOrRefusal(r, s.registrar), `sale ${i}`).toBe(0);
    }
    return s;
}

const slackOf = async (s: any) =>
    (await bal(s.bc, s.registrar)) - (await getInt(s.bc, s.registrar, 'totalEscrowedBids'));

async function list(s: any, value: string) {
    const r = await s.admin.send({ to: s.registrar, value: toNano(value), body: startAuctionBody({
        nameHash: LOTH, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
        name: LOT, content: uriSuffixCell(LOT),
        signature: signAttestationV2(LOTH, 1, uriSuffixCell(LOT), s.signer.secretKey,
                                     sigUntil(s.bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
    expect(phases(r, s.registrar).exit, 'StartAuction').toBe(0);
    return r;
}

describe('P2 · is the deficit in-band?', () => {
    it('P2.1 admin follows the runbook, lists a lot, and a bidding war eats the float', async () => {
        const s = await launched({ sales: 3 });
        const names = await getInt(s.bc, s.registrar, 'totalNames');

        // --- runbook step 4: read freeBalance(), withdraw exactly that ---
        const free0 = await getInt(s.bc, s.registrar, 'freeBalance');
        const w = await s.admin.send({ to: s.registrar, value: toNano('0.05'),
            body: withdrawFeesBody(free0, s.admin.address) });
        const wcode = exitOrRefusal(w, s.registrar);
        console.log(`\n[P2.1] ${names} names on the books, freeBalance=${g(free0)} -> WithdrawFees exit=${wcode}`);
        // O-10: an exact-freeBalance withdrawal can revert with 449 (storage phase).
        // Back off by the documented amount and retry, as a real operator would.
        if (wcode !== 0) {
            const free1 = await getInt(s.bc, s.registrar, 'freeBalance');
            const w2 = await s.admin.send({ to: s.registrar, value: toNano('0.05'),
                body: withdrawFeesBody(free1 - toNano('0.001'), s.admin.address) });
            console.log(`       retry at freeBalance-0.001 = ${g(free1 - toNano('0.001'))} exit=${exitOrRefusal(w2, s.registrar)}`);
        }
        console.log(`       balance after runbook withdrawal: ${g(await bal(s.bc, s.registrar))}`
                  + `  freeBalance now ${g(await getInt(s.bc, s.registrar, 'freeBalance'))}`);

        // --- admin lists a lot. scripts/full-onchain-audit.ts and
        //     scripts/revenue-escrow-audit.ts both send 0.3 GRAM. ---
        await list(s, '0.3');
        console.log(`       after StartAuction(0.3): balance=${g(await bal(s.bc, s.registrar))}`
                  + ` slack=${g(await slackOf(s))} freeBalance=${g(await getInt(s.bc, s.registrar, 'freeBalance'))}`);

        // --- a bidding war. Two REAL masterchain wallets, alternating. ---
        const a = await s.bc.treasury('mcA', { workchain: -1, balance: toNano('5000000') });
        const b = await s.bc.treasury('mcB', { workchain: -1, balance: toNano('5000000') });
        let cycles = 0, firstNeg = -1;
        const marks: string[] = [];
        while (cycles < 60) {
            const need = await getInt(s.bc, s.registrar, 'minNextBid', [LOTH]);
            const r = await (cycles % 2 === 0 ? a : b).send({ to: s.registrar, value: need, body: placeBidBody(LOTH) });
            expect(phases(r, s.registrar).exit, `bid ${cycles}`).toBe(0);
            cycles++;
            const sl = await slackOf(s);
            if (sl < 0n && firstNeg < 0) { firstNeg = cycles; }
            if (cycles % 10 === 0 || (firstNeg > 0 && cycles === firstNeg))
                marks.push(`bid#${cycles} bid=${g(need)} slack=${g(sl)}`);
            if (sl < -toNano('0.06')) break;
        }
        console.log(`       ${marks.join('\n       ')}`);
        const finalSlack = await slackOf(s);
        const highBid = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
        console.log(`       slack first went NEGATIVE at bid #${firstNeg}; stopped at bid #${cycles}`
                  + ` slack=${g(finalSlack)} escrow=${g(highBid)}`);
        expect(finalSlack, 'no in-band deficit was produced').toBeLessThan(0n);

        // --- I1 (tests/R7Invariants.spec.ts): "the registrar owes bidders more than it holds"
        const balNow = await bal(s.bc, s.registrar);
        console.log(`       INVARIANT I1  balance ${g(balNow)} >= escrow ${g(highBid)} ?  ${balNow >= highBid}`);
        expect(balNow < highBid, 'I1 not actually broken').toBe(true);
    }, 600000);

    it('P2.2 the same war on BASECHAIN wallets only — is masterchain load-bearing?', async () => {
        const s = await launched({ sales: 3 });
        const free0 = await getInt(s.bc, s.registrar, 'freeBalance');
        await s.admin.send({ to: s.registrar, value: toNano('0.05'),
            body: withdrawFeesBody(free0 - toNano('0.001'), s.admin.address) });
        await list(s, '0.3');
        const a = await s.bc.treasury('bcA', { balance: toNano('50000000') });
        const b = await s.bc.treasury('bcB', { balance: toNano('50000000') });
        let cycles = 0;
        while (cycles < 200) {
            const need = await getInt(s.bc, s.registrar, 'minNextBid', [LOTH]);
            const r = await (cycles % 2 === 0 ? a : b).send({ to: s.registrar, value: need, body: placeBidBody(LOTH) });
            if (phases(r, s.registrar).exit !== 0) break;
            cycles++;
            if ((await slackOf(s)) < -toNano('0.06')) break;
        }
        const need = await getInt(s.bc, s.registrar, 'minNextBid', [LOTH]);
        console.log(`\n[P2.2] basechain-only: ${cycles} bids to slack=${g(await slackOf(s))};`
                  + ` next bid would be ${g(need)} GRAM`);
    }, 600000);
});
