// R17-ECON B — COMMIT-REVEAL: OBSERVABILITY, BINDING, AND FRONT-RUNNING.
//
// The question is not "is there a commit-reveal" — there is. It is:
//   (1) exactly what does an observer learn, and when;
//   (2) what is the commitment BOUND to (sender? name? price? owner? term?);
//   (3) can an observer act on a commitment, or on a reveal in flight;
//   (4) can a third party grief a commitment — lock it, invalidate it, or make
//       it unrevealable.
//
// R16-6 said `SetCommitTiming` retroactively expires live commitments and pays a
// stranger to delete them. This build is checked directly, and its siblings are
// enumerated.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import {
    econStack, EconStack, GRAM, genName, regNameHash, uriSuffixCell, nameCell, exitTo, getInt,
    refusalFrom, received, fmt, COMMIT_MIN_VALUE, SWEEP_BOUNTY, balanceOf, msgsWithOp, OP_SWEEP_BOUNTY,
} from './_e17';
import {
    commitBody, commitmentHash, revealBody, sweepCommitmentBody, setCommitTimingBody,
    signAttestationV2, ATT_PURPOSE, DEFAULT_PRICES,
} from '../../../wrappers/EmojiRegistrarV4';

// R23b: a dead mirror of REGISTER_COMPUTE_PER_BYTE lived here at 2,000,000 and
// went stale when R23 took the contract to 3,000,000. Nothing read it. Deleted
// rather than corrected — an unused copy of a contract constant is pure decay
// surface, and `registerOpsBudget` is one get-method call away (see opsFor).
async function opsFor(s: EconStack, name: string) {
    const flat = await getInt(s.bc, s.registrar, 'registerOpsBudget',
                              [BigInt(Buffer.byteLength(name, 'utf8'))]);
    return flat;
}
async function priceOf(s: EconStack, units: number, years: number) {
    return getInt(s.bc, s.registrar, 'priceRegister', [BigInt(units), BigInt(years)]);
}

function revealFor(s: EconStack, p: {
    name: string; salt: bigint; units: number; years: number; owner: Address;
    referrer?: Address | null; until?: number;
}) {
    const h = regNameHash(p.name);
    const until = p.until ?? (s.bc.now as number) + 1800;
    // R24-1: the attestation binds the PAYER. Every caller here reveals from the
    // wallet named in `owner`, and the commitment is bound to the same address.
    const sig = signAttestationV2(h, p.units, uriSuffixCell(p.name), s.signer.secretKey, until,
                                  s.registrar, p.owner, 0n, ATT_PURPOSE.reveal);
    return { h, until, sig, body: revealBody({
        nameHash: h, salt: p.salt, emojiCount: p.units, numYears: p.years,
        sigValidUntil: until, newOwner: p.owner, referrer: p.referrer ?? null,
        name: p.name, content: uriSuffixCell(p.name), signature: sig }) };
}

describe('B — commit-reveal observability, binding, front-running, griefing', () => {

    it('B1 WHAT A COMMIT LEAKS: exactly 352 bits, of which the only secret-bearing field is a 256-bit hash', async () => {
        const s = await econStack();
        const alice = await s.bc.treasury('alice');
        const name = genName(11, 2);
        const salt = 0xdeadbeefn;
        const h = regNameHash(name);
        const cmt = commitmentHash(h, salt, alice.address);
        const body = commitBody(cmt);
        const sl = body.beginParse();
        console.log('Commit body: bits =', body.bits.length, ' refs =', body.refs.length);
        console.log('  op       =', '0x' + sl.loadUint(32).toString(16));
        console.log('  queryId  =', sl.loadUintBig(64).toString());
        console.log('  commitment =', '0x' + sl.loadUintBig(256).toString(16));
        console.log('  remaining bits after parse =', sl.remainingBits);
        expect(body.bits.length).toBe(32 + 64 + 256);
        expect(body.refs.length).toBe(0);

        // the ONLY other thing an observer gets is the SENDER, from the message
        // envelope, and the value. Both are needed to attack — see B2.
        const r = await alice.send({ to: s.registrar, value: GRAM('0.05'), body });
        expect(exitTo(r, s.registrar)).toBe(0);
        console.log('  observable envelope: src =', alice.address.toString(),
                    ' value =', fmt(GRAM('0.05')));
        console.log('  stored: commitmentAt(cmt) =', (await getInt(s.bc, s.registrar, 'commitmentAt', [cmt])).toString());
    });

    it('B2 the salt is the WHOLE defence: with a low-entropy salt the namespace is brute-forceable from one Commit', async () => {
        // committerHash is public (message src). nameHash space is the emoji
        // namespace. So H = sha256(nameHash || salt || committerHash) is only
        // secret while `salt` is. Measure how fast the search is.
        const s = await econStack();
        const alice = await s.bc.treasury('alice');
        const name = genName(21, 2);
        const h = regNameHash(name);
        const weakSalt = 4242n;            // a client using a counter / timestamp
        const target = commitmentHash(h, weakSalt, alice.address);

        const t0 = Date.now();
        let found: { name: string; salt: bigint } | null = null;
        let tries = 0;
        outer:
        for (let i = 0; i < 400; i++) {
            const cand = genName(i, 2);
            const ch = regNameHash(cand);
            for (let sv = 4200n; sv < 4300n; sv++) {
                tries++;
                if (commitmentHash(ch, sv, alice.address) === target) { found = { name: cand, salt: sv }; break outer; }
            }
        }
        const ms = Date.now() - t0;
        console.log(`brute force: ${tries} candidate hashes in ${ms} ms -> ${found ? 'RECOVERED' : 'not found'}`);
        if (found) console.log('  recovered name =', found.name, ' salt =', found.salt.toString());
        expect(found?.name).toBe(name);
        console.log(`  rate ~= ${Math.round(tries / (ms / 1000)).toLocaleString()} hashes/s in plain JS;`);
        console.log('  the emoji namespace is 2,055 frozen units => 2-emoji space is ~4.2M names.');
        console.log('  A 256-bit CSPRNG salt makes this infeasible; NOTHING ON CHAIN ENFORCES IT.');
        // for contrast: a 256-bit random salt
        console.log('  contract-side: salt is a free uint256 field, no minimum entropy, no check.');
    });

    it('B3 BINDING MATRIX — measured, one row per field', async () => {
        const s = await econStack();
        const alice = await s.bc.treasury('alice', { balance: toNano('100000') });
        const bob = await s.bc.treasury('bob', { balance: toNano('100000') });
        const carol = await s.bc.treasury('carol');
        const name = genName(31, 2);
        const salt = 777n;
        const h = regNameHash(name);

        // --- bound to the SENDER?
        const cmtAlice = commitmentHash(h, salt, alice.address);
        await alice.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(cmtAlice) });
        s.bc.now = (s.bc.now as number) + 120;
        const price = await priceOf(s, 2, 1);
        const ops = await opsFor(s, name);
        const pay = price + ops + GRAM('0.1');

        // Bob knows nameHash AND salt (he watched the reveal / guessed) but is a
        // different sender: the contract recomputes from in.senderAddress.
        const rBob = await bob.send({ to: s.registrar, value: pay,
            body: revealFor(s, { name, salt, units: 2, years: 1, owner: bob.address }).body });
        console.log('reveal by NON-committer with the correct salt ->', exitTo(rBob, s.registrar), '(413 ERR_NO_COMMITMENT)');
        expect(exitTo(rBob, s.registrar)).toBe(413);

        // --- bound to the NAME?  a different nameHash under the same salt
        const other = genName(32, 2);
        const rOther = await alice.send({ to: s.registrar, value: pay,
            body: revealFor(s, { name: other, salt, units: 2, years: 1, owner: alice.address }).body });
        console.log('reveal of a DIFFERENT name with the same salt ->', exitTo(rOther, s.registrar), '(413)');
        expect(exitTo(rOther, s.registrar)).toBe(413);

        // --- bound to the TERM / PRICE?  commit said nothing about years
        const r5y = await alice.send({ to: s.registrar, value: (await priceOf(s, 2, 5)) + ops + GRAM('0.1'),
            body: revealFor(s, { name, salt, units: 2, years: 5, owner: alice.address }).body });
        console.log('reveal with numYears=5 against a commitment that named no term ->',
                    exitTo(r5y, s.registrar), '(0 = accepted)');
        expect(exitTo(r5y, s.registrar)).toBe(0);
        console.log('  price paid at reveal time:', fmt(await priceOf(s, 2, 5)), 'GRAM (1y would have been', fmt(price) + ')');

        // --- bound to the OWNER?  deliver to a third party
        const s2 = await econStack();
        const a2 = await s2.bc.treasury('alice', { balance: toNano('100000') });
        const c2 = await s2.bc.treasury('carol');
        const n2 = genName(33, 2), h2 = regNameHash(n2);
        await a2.send({ to: s2.registrar, value: GRAM('0.05'), body: commitBody(commitmentHash(h2, 5n, a2.address)) });
        s2.bc.now = (s2.bc.now as number) + 120;
        const pay2 = (await priceOf(s2, 2, 1)) + (await opsFor(s2, n2)) + GRAM('0.1');
        const rGift = await a2.send({ to: s2.registrar, value: pay2,
            body: revealFor(s2, { name: n2, salt: 5n, units: 2, years: 1, owner: c2.address }).body });
        console.log('reveal delivering to a DIFFERENT owner than any commitment named ->', exitTo(rGift, s2.registrar));
        expect(exitTo(rGift, s2.registrar)).toBe(0);
        const owner = (await s2.bc.runGetMethod(s2.registrar, 'ownerOf', [{ type: 'int', value: h2 } as any]))
            .stackReader.readAddress();
        expect(owner.toString()).toBe(c2.address.toString());

        console.log(`
| bound to | mechanism | measured |
|---|---|---|
| sender (payer) | commitmentHash(nameHash, salt, in.senderAddress) | YES - 413 for any other sender |
| name (nameHash) | first 256 bits of the preimage | YES - 413 |
| salt | second 256 bits | YES |
| term (numYears) | not in the preimage | NO - chosen at reveal |
| price | not in the preimage, read from live config at reveal | NO |
| recipient (newOwner) | not in the preimage, free field in parties | NO |
| referrer | not in the preimage | NO |
| emojiCount / content | not in the preimage, bound by the ATTESTATION instead | NO (indirect) |`);
    });

    it('B4 REPLAY: a consumed commitment is 413; a FAILED reveal does NOT consume it', async () => {
        const s = await econStack();
        const alice = await s.bc.treasury('alice', { balance: toNano('100000') });
        const name = genName(41, 2), h = regNameHash(name), salt = 9n;
        const cmt = commitmentHash(h, salt, alice.address);
        await alice.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(cmt) });
        s.bc.now = (s.bc.now as number) + 120;
        const ops = await opsFor(s, name);
        const price = await priceOf(s, 2, 1);

        // underfunded reveal -> refunded, commitment SURVIVES (guard precedes the delete)
        const rShort = await alice.send({ to: s.registrar, value: price, body:
            revealFor(s, { name, salt, units: 2, years: 1, owner: alice.address }).body });
        console.log('underfunded reveal ->', exitTo(rShort, s.registrar), '(406)');
        expect(exitTo(rShort, s.registrar)).toBe(406);
        expect(await getInt(s.bc, s.registrar, 'commitmentAt', [cmt])).toBeGreaterThan(0n);
        console.log('  commitment still live after the failed reveal: YES');

        // ...and the failure PUBLISHED the name in cleartext
        const failedBody = revealFor(s, { name, salt, units: 2, years: 1, owner: alice.address }).body;
        const raw = failedBody.refs[1];   // rawName cell
        console.log('  the failed reveal body carries rawName =',
                    raw.beginParse().loadBuffer(raw.bits.length / 8).toString('utf8'),
                    ' and salt = ' + salt);

        // second, funded reveal succeeds
        const rOk = await alice.send({ to: s.registrar, value: price + ops + GRAM('0.1'),
            body: revealFor(s, { name, salt, units: 2, years: 1, owner: alice.address }).body });
        expect(exitTo(rOk, s.registrar)).toBe(0);
        expect(await getInt(s.bc, s.registrar, 'commitmentAt', [cmt])).toBe(0n);
        // replay of the same reveal
        const rReplay = await alice.send({ to: s.registrar, value: price + ops + GRAM('0.1'),
            body: revealFor(s, { name, salt, units: 2, years: 1, owner: alice.address }).body });
        console.log('replay of a consumed commitment ->', exitTo(rReplay, s.registrar), '(413)');
        expect(exitTo(rReplay, s.registrar)).toBe(413);
    });

    it('B5 FRONT-RUN A REVEAL IN FLIGHT: only a party holding an AGED commitment for that exact name can', async () => {
        const s = await econStack();
        const victim = await s.bc.treasury('victim', { balance: toNano('100000') });
        const mev = await s.bc.treasury('mev', { balance: toNano('100000') });
        const name = genName(51, 2), h = regNameHash(name);

        // Victim commits.
        await victim.send({ to: s.registrar, value: GRAM('0.05'),
                            body: commitBody(commitmentHash(h, 111n, victim.address)) });
        // MEV bot sees only the hash — it CANNOT commit to the same name because
        // it does not know the name. Prove the only thing it can do is blind
        // pre-commitment: here it happens to hold one (see B7 for the cost).
        await mev.send({ to: s.registrar, value: GRAM('0.05'),
                         body: commitBody(commitmentHash(h, 222n, mev.address)) });

        s.bc.now = (s.bc.now as number) + 61;   // both past commitMinDelay = 60
        const price = await priceOf(s, 2, 1), ops = await opsFor(s, name);
        const pay = price + ops + GRAM('0.1');

        // The victim's reveal is now in flight. On TON there is no shared mempool,
        // but the victim's WALLET transaction is public the moment it lands and the
        // internal message to the registrar is a separate transaction — >= 1 block
        // later cross-shard. The bot reveals in that gap.
        const rMev = await mev.send({ to: s.registrar, value: pay,
            body: revealFor(s, { name, salt: 222n, units: 2, years: 1, owner: mev.address }).body });
        const rVictim = await victim.send({ to: s.registrar, value: pay,
            body: revealFor(s, { name, salt: 111n, units: 2, years: 1, owner: victim.address }).body });
        console.log('mev reveal    ->', exitTo(rMev, s.registrar));
        console.log('victim reveal ->', exitTo(rVictim, s.registrar), '(405 ERR_NAME_TAKEN)');
        expect(exitTo(rMev, s.registrar)).toBe(0);
        expect(exitTo(rVictim, s.registrar)).toBe(405);
        const owner = (await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
            .stackReader.readAddress();
        expect(owner.toString()).toBe(mev.address.toString());
        // the loser IS refunded in full (R10-1) — cost of losing is gas only
        const back = received(rVictim, victim.address);
        console.log('  loser refunded', fmt(back), 'of', fmt(pay), '- net loss', fmt(pay - back), 'GRAM (gas only)');
        expect(back).toBeGreaterThan(pay - GRAM('0.02'));
        console.log('  => the race has NO tie-break, NO priority fee, and the winner is decided by');
        console.log('     transaction ordering alone. The defence is that the bot must have');
        console.log('     pre-committed BLINDLY to this exact name >= commitMinDelay ago.');
    });

    it('B6 the ATTESTATION does not bind the buyer: a signature harvested from a failed reveal is reusable', async () => {
        const s = await econStack();
        const victim = await s.bc.treasury('victim', { balance: toNano('100000') });
        const mev = await s.bc.treasury('mev', { balance: toNano('100000') });
        const name = genName(61, 2), h = regNameHash(name);

        await victim.send({ to: s.registrar, value: GRAM('0.05'),
                            body: commitBody(commitmentHash(h, 1n, victim.address)) });
        await mev.send({ to: s.registrar, value: GRAM('0.05'),
                         body: commitBody(commitmentHash(h, 2n, mev.address)) });
        s.bc.now = (s.bc.now as number) + 61;
        const price = await priceOf(s, 2, 1), ops = await opsFor(s, name);

        // victim's reveal fails on funding; its BODY is now public forever
        const v = revealFor(s, { name, salt: 1n, units: 2, years: 1, owner: victim.address });
        const rFail = await victim.send({ to: s.registrar, value: price, body: v.body });
        expect(exitTo(rFail, s.registrar)).toBe(406);

        // the bot lifts sigValidUntil + signature verbatim out of that body and
        // uses them under ITS OWN commitment. It never contacts the signer.
        const stolen = revealBody({
            nameHash: h, salt: 2n, emojiCount: 2, numYears: 1, sigValidUntil: v.until,
            newOwner: mev.address, referrer: null, name, content: uriSuffixCell(name),
            signature: v.sig,
        });
        const rSteal = await mev.send({ to: s.registrar, value: price + ops + GRAM('0.1'), body: stolen });
        console.log('reveal using the VICTIM\'s harvested attestation ->', exitTo(rSteal, s.registrar));
        expect(exitTo(rSteal, s.registrar)).toBe(0);
        console.log('  attestation preimage = nameHash|emojiCount|contentHash|sigValidUntil|{DOMAIN,registrar,policyHash,purpose}');
        console.log('  it names NO buyer, NO committer and NO recipient.');
        console.log('  window: MAX_SIG_WINDOW = 3600 s (R14B1-16 bounded it; it did not bind it).');
    });

    it('B7 the SWEEP BOUNTY SUBSIDISES the pre-commitment inventory a front-runner needs', async () => {
        // A standing pre-commitment on a valuable name must be refreshed every
        // commitMaxAge. Cost per refresh = COMMIT_MIN_VALUE, minus whatever the
        // holder recovers by sweeping their OWN expired commitment.
        const s = await econStack({ commitMaxAge: 3600 });
        const mev = await s.bc.treasury('mev', { balance: toNano('100000') });
        const name = genName(71, 2), h = regNameHash(name);
        const cmt = commitmentHash(h, 3n, mev.address);

        const before = await mev.getBalance();
        const rC = await mev.send({ to: s.registrar, value: COMMIT_MIN_VALUE, body: commitBody(cmt) });
        expect(exitTo(rC, s.registrar)).toBe(0);
        s.bc.now = (s.bc.now as number) + 3601;
        const rS = await mev.send({ to: s.registrar, value: GRAM('0.02'), body: sweepCommitmentBody(cmt) });
        expect(exitTo(rS, s.registrar)).toBe(0);
        const bounty = msgsWithOp(rS, s.registrar, OP_SWEEP_BOUNTY);
        console.log('sweep of own expired commitment paid back', bounty.map(b => fmt(b.value)).join(','), 'GRAM');
        const after = await mev.getBalance();
        const cycleCost = before - after;
        console.log('FULL commit->expire->self-sweep cycle net cost to the bot:', fmt(cycleCost), 'GRAM');
        console.log('  gross commit deposit was', fmt(COMMIT_MIN_VALUE), '; the bounty returns', fmt(SWEEP_BOUNTY));
        expect(cycleCost).toBeLessThan(COMMIT_MIN_VALUE);

        const perDayAt1h = (cycleCost * 24n);
        console.log('  holding ONE name pre-committed continuously at commitMaxAge=1h costs',
                    fmt(perDayAt1h), 'GRAM/day');
        console.log('  at the shipping commitMaxAge = 86400 s it is', fmt(cycleCost), 'GRAM/day/name');
        console.log('  => covering the top 1,000 names costs', fmt(cycleCost * 1000n), 'GRAM/day.');
    });

    it('B8 GRIEF: a stranger can seize the commitment SLOT and pin its timestamp', async () => {
        const s = await econStack();
        const victim = await s.bc.treasury('victim', { balance: toNano('100000') });
        const grief = await s.bc.treasury('grief', { balance: toNano('100000') });
        const name = genName(81, 2), h = regNameHash(name);
        const cmt = commitmentHash(h, 12n, victim.address);

        // Griefer replays the victim's own commitment hash (copied out of the
        // victim's public Commit message) one block earlier / later.
        const t0 = s.bc.now as number;
        await grief.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(cmt) });
        const stored = await getInt(s.bc, s.registrar, 'commitmentAt', [cmt]);
        s.bc.now = t0 + 30;
        const rV = await victim.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(cmt) });
        console.log('victim re-commits the SAME hash 30 s later ->', exitTo(rV, s.registrar), '(417 ERR_COMMIT_EXISTS)');
        expect(exitTo(rV, s.registrar)).toBe(417);
        console.log('  the stored timestamp is the GRIEFER\'s:', stored.toString(), 'vs the victim\'s attempt at', t0 + 30);
        expect(Number(stored)).toBe(t0);
        // victim's second 0.05 comes back (R14B1-1) — the grief is timing, not money
        console.log('  victim refunded', fmt(received(rV, victim.address)), 'of 0.05 -> money grief is CLOSED');
        expect(received(rV, victim.address)).toBeGreaterThan(GRAM('0.04'));
        console.log('  BUT the commitment is still perfectly usable by the victim (it hashes to them),');
        console.log('  so the attack only shifts the clock. Cost to attacker: 0.05 GRAM, unrecoverable');
        console.log('  until maxAge; benefit: it can shorten the victim\'s usable window by up to maxAge-minDelay.');
    });

    it('B9 R16-6 STATUS IN THIS BUILD: SetCommitTiming is still retroactive', async () => {
        const s = await econStack({ commitMaxAge: 604800 });   // ship wide, then narrow
        const victim = await s.bc.treasury('victim', { balance: toNano('100000') });
        const sweeper = await s.bc.treasury('sweeper', { balance: toNano('100000') });
        const name = genName(91, 2), h = regNameHash(name);
        const cmt = commitmentHash(h, 13n, victim.address);
        await victim.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(cmt) });
        s.bc.now = (s.bc.now as number) + 7200;      // 2 h old, well inside 7 days

        // the reveal would work right now
        const price = await priceOf(s, 2, 1), ops = await opsFor(s, name);
        const probe = await econStackClone(s);       // (no clone available: check by getter)
        expect(await getInt(s.bc, s.registrar, 'commitmentAt', [cmt])).toBeGreaterThan(0n);

        // admin narrows maxAge to the FLOOR — inside the contract's own bounds,
        // no timelock, no grandfather clause
        const rT = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                        body: setCommitTimingBody(60, 3600) });
        expect(exitTo(rT, s.registrar)).toBe(0);
        console.log('SetCommitTiming(60, 3600) accepted with exit', exitTo(rT, s.registrar), '- NO timelock, NO grandfathering');

        const rR = await victim.send({ to: s.registrar, value: price + ops + GRAM('0.1'),
            body: revealFor(s, { name, salt: 13n, units: 2, years: 1, owner: victim.address }).body });
        console.log('victim reveal after the narrowing ->', exitTo(rR, s.registrar), '(415 ERR_COMMIT_EXPIRED)');
        expect(exitTo(rR, s.registrar)).toBe(415);

        // ...and a stranger is now PAID to delete it
        const sb = await sweeper.getBalance();
        const rS = await sweeper.send({ to: s.registrar, value: GRAM('0.02'), body: sweepCommitmentBody(cmt) });
        expect(exitTo(rS, s.registrar)).toBe(0);
        const paid = msgsWithOp(rS, s.registrar, OP_SWEEP_BOUNTY);
        console.log('stranger sweeps the still-young commitment, bounty =',
                    paid.map(p => fmt(p.value)).join(','), 'GRAM; sweeper net',
                    fmt((await sweeper.getBalance()) - sb));
        expect(await getInt(s.bc, s.registrar, 'commitmentAt', [cmt])).toBe(0n);
        console.log('  R16-6 IS NOT FIXED IN BUILD C4158D2EB4D807B4.');
    });

    it('B10 SIBLING of R16-6: raising commitMinDelay squeezes the LIVE reveal window to 1 second', async () => {
        const s = await econStack({ commitMinDelay: 60, commitMaxAge: 604800 });
        const victim = await s.bc.treasury('victim', { balance: toNano('100000') });
        const name = genName(101, 2), h = regNameHash(name);
        const cmt = commitmentHash(h, 14n, victim.address);
        const t0 = s.bc.now as number;
        await victim.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(cmt) });

        // COMMIT_MIN_DELAY_CEIL = 3600, COMMIT_MAX_AGE_FLOOR = 3600, and the only
        // relation asserted is maxAge > minDelay. So (3600, 3601) is legal.
        const rT = await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setCommitTimingBody(3600, 3601) });
        console.log('SetCommitTiming(3600, 3601) ->', exitTo(rT, s.registrar));
        expect(exitTo(rT, s.registrar)).toBe(0);
        const [minD, maxA] = await (async () => {
            const r = await s.bc.runGetMethod(s.registrar, 'commitTiming', []);
            return [Number(r.stackReader.readBigNumber()), Number(r.stackReader.readBigNumber())];
        })();
        console.log('  commitTiming() =', minD, maxA, '=> every commitment has a ONE-SECOND reveal window');
        expect(maxA - minD).toBe(1);

        const price = await priceOf(s, 2, 1), ops = await opsFor(s, name);
        const pay = price + ops + GRAM('0.1');
        // 1 s before the window
        s.bc.now = t0 + 3599;
        let r = await victim.send({ to: s.registrar, value: pay,
            body: revealFor(s, { name, salt: 14n, units: 2, years: 1, owner: victim.address }).body });
        console.log('  t0+3599 ->', exitTo(r, s.registrar), '(414 COMMIT_TOO_NEW)');
        expect(exitTo(r, s.registrar)).toBe(414);
        // the single legal second
        s.bc.now = t0 + 3600;
        r = await victim.send({ to: s.registrar, value: pay,
            body: revealFor(s, { name, salt: 14n, units: 2, years: 1, owner: victim.address }).body });
        console.log('  t0+3600 ->', exitTo(r, s.registrar), '(the only accepted second)');
        expect(exitTo(r, s.registrar)).toBe(0);

        // and past it
        const s2 = await econStack({ commitMinDelay: 60, commitMaxAge: 604800 });
        const v2 = await s2.bc.treasury('v2', { balance: toNano('100000') });
        const n2 = genName(102, 2), h2 = regNameHash(n2);
        const t2 = s2.bc.now as number;
        await v2.send({ to: s2.registrar, value: GRAM('0.05'), body: commitBody(commitmentHash(h2, 15n, v2.address)) });
        await s2.admin.send({ to: s2.registrar, value: GRAM('0.1'), body: setCommitTimingBody(3600, 3601) });
        s2.bc.now = t2 + 3602;
        const r2 = await v2.send({ to: s2.registrar, value: (await priceOf(s2, 2, 1)) + (await opsFor(s2, n2)) + GRAM('0.1'),
            body: revealFor(s2, { name: n2, salt: 15n, units: 2, years: 1, owner: v2.address }).body });
        console.log('  t0+3602 ->', exitTo(r2, s2.registrar), '(415 COMMIT_EXPIRED)');
        expect(exitTo(r2, s2.registrar)).toBe(415);
        console.log('  => a single un-timelocked admin op makes EVERY live commitment miss its window');
        console.log('     unless the holder lands a transaction in one exact second. Registration DoS.');
    });
});

// placeholder so B9 reads linearly; no second chain is needed
async function econStackClone(_s: EconStack) { return null; }
