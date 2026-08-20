// R30-G. THE REGISTRATION AND PRICING ADVERSARY.
//
// Assignment items #5 (front-running / commit griefing), #6 (attestation
// replay), #7 (pricing), #8 (expiry / renewal / sniping).
import { describe, it, expect } from 'vitest';
import { internal } from '@ton/sandbox';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import {
    rig, register, log, GRAM, gm, getInt, getAddrOpt, gasAt, verdict, flows,
    itemAddress, ITEM_CODE, stateOf, balOf, YEAR, GRACE,
    commitBody, commitmentHash, revealBody, regNameHash, uriSuffixCell, attest, sigUntil,
    registerOps, renewV2Body,
} from './_e30';
import { ATT_PURPOSE, setNormalizationPolicyBody } from '../../../wrappers/EmojiRegistrarV4';

const N2 = '\u{1F680}\u{1F319}';                   // 2 units, 8 bytes
const N3 = '\u{1F680}\u{1F319}\u{2B50}';           // 3 units
const OP_REJECTED_REFUND = 0x7e3a11c5;

/** the reason code inside a RejectedRefund the registrar sent back to `to`. */
function rejection(res: any, to: Address): number | null {
    for (const t of res.transactions)
        for (const m of t.outMessages.values()) {
            const i: any = m.info;
            if (i?.type !== 'internal' || i.dest?.toString() !== to.toString()) continue;
            const s = (m.body as Cell).beginParse();
            if (s.remainingBits < 96) continue;
            if (s.loadUint(32) !== OP_REJECTED_REFUND) continue;
            s.loadUint(64);
            return s.loadUint(32);
        }
    return null;
}

describe('R30-G · attestation replay (#6)', () => {
    it('G1 the replay matrix — every axis of the R24-1 / V7-29 binding', async () => {
        const r = await rig({ fund: '200' });
        const name = N2, units = 2;
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        const price = await getInt(r.bc, r.registrar, 'priceRegister', [2n, 1n]);
        const ops = await registerOps(r.bc, r.registrar, name);
        const until = sigUntil(r.bc);
        // an attestation legitimately obtained by ALICE for THIS name
        const sig = attest(nameHash, units, content, r.signer.secretKey, until,
                           r.registrar, r.alice.address, r.policy);

        const tryReveal = async (label: string, o: {
            sender?: any; name?: string; nh?: bigint; signature?: Buffer; units?: number;
            until?: number; salt?: bigint; content?: Cell; skipCommit?: boolean;
        }) => {
            const sender = o.sender ?? r.alice;
            const nm = o.name ?? name;
            const h = o.nh ?? regNameHash(nm);
            const salt = o.salt ?? 0x1234n;
            const c = o.content ?? uriSuffixCell(nm);
            if (!o.skipCommit) {
                await sender.send({ to: r.registrar, value: GRAM('0.1'),
                    body: commitBody(commitmentHash(h, salt, sender.address)) });
                r.bc.now! += 120;
            }
            const res = await sender.send({ to: r.registrar, value: price + ops + GRAM('1'),
                body: revealBody({ nameHash: h, salt, emojiCount: o.units ?? units, numYears: 1,
                    newOwner: sender.address, name: nm, content: c,
                    sigValidUntil: o.until ?? until, signature: o.signature ?? sig }) });
            const owner = await getAddrOpt(r.bc, r.registrar, 'ownerOf', [h]);
            const rej = rejection(res, sender.address);
            log(`  ${label.padEnd(46)} issued=${owner !== null} reason=${rej ?? '-'}`);
            return { issued: owner !== null, reason: rej };
        };

        // 1. a DIFFERENT sender spending Alice's attestation (R24-1 boundSender)
        const diffSender = await tryReveal('replayed by BOB (different sender)', { sender: r.bob });
        expect(diffSender.issued).toBe(false);
        expect(diffSender.reason).toBe(402);   // ERR_BAD_SIGNATURE

        // 2. the same signature on a DIFFERENT name
        const diffName = await tryReveal('same sig, DIFFERENT name', { name: N3, units: 3 });
        expect(diffName.issued).toBe(false);
        expect(diffName.reason).toBe(402);

        // 3. a different emojiCount (the cheap-tier attack: tier 6/7 is 13x cheaper
        //    than tier 2, so a buyer WANTS to over-claim units)
        const diffUnits = await tryReveal('same sig, claimed units=7 (cheap tier)', { units: 7 });
        expect(diffUnits.issued).toBe(false);

        // 4. after the window closes. The clock only ever moves FORWARD (the
        //    sandbox refuses a transaction dated before an account's last one), so
        //    everything below is measured after this jump.
        r.bc.now! += 4000;
        const stale = await tryReveal('after sigValidUntil (+4000s)', {});
        expect(stale.issued).toBe(false);
        expect(stale.reason).toBe(425);        // ERR_SIG_EXPIRED

        // 5. after a POLICY change — the write-once-then-lockable hash
        const fresh = attest(nameHash, units, content, r.signer.secretKey, sigUntil(r.bc),
                             r.registrar, r.alice.address, r.policy);
        await r.admin.send({ to: r.registrar, value: GRAM('0.05'),
            body: setNormalizationPolicyBody(r.policy + 1n) });
        const newPolicy = (await r.bc.runGetMethod(r.registrar, 'normalizationPolicy', []))
            .stackReader.readBigNumber();
        log(`  policy moved ${r.policy} -> ${newPolicy}`);
        const afterPolicy = await tryReveal('valid sig, AFTER a policy change',
            { signature: fresh, until: sigUntil(r.bc) });
        expect(afterPolicy.issued).toBe(false);
        expect(afterPolicy.reason).toBe(402);

        // 6. and it works again under the NEW policy, from the right sender
        const rePolicy = attest(nameHash, units, content, r.signer.secretKey, sigUntil(r.bc),
                                r.registrar, r.alice.address, newPolicy);
        const ok = await tryReveal('re-signed under the new policy', {
            signature: rePolicy, until: sigUntil(r.bc) });
        expect(ok.issued).toBe(true);
    }, 900_000);

    it('G2 a purpose-crossed attestation: reveal signature on the admin doors', async () => {
        const r = await rig({ fund: '200' });
        const nameHash = regNameHash(N2);
        const content = uriSuffixCell(N2);
        const until = sigUntil(r.bc);
        // a REVEAL-purpose signature, bound to the ADMIN as sender
        const revealSig = attest(nameHash, 2, content, r.signer.secretKey, until,
                                 r.registrar, r.admin.address, r.policy, ATT_PURPOSE.reveal);
        const { adminMintBody } = await import('../../../wrappers/EmojiRegistrarV4');
        const res = await r.admin.send({ to: r.registrar, value: GRAM('2'),
            body: adminMintBody({ nameHash, emojiCount: 2, numYears: 1, owner: r.bob.address,
                name: N2, content, sigValidUntil: until, signature: revealSig }) });
        const v = verdict(res, r.registrar);
        const owner = await getAddrOpt(r.bc, r.registrar, 'ownerOf', [nameHash]);
        log(`  reveal-purpose sig on AdminMint: exit ${v.exit} issued=${owner !== null}`);
        expect(owner).toBeNull();
        expect(v.exit).toBe(402);
    }, 900_000);
});

describe('R30-G · pricing (#7)', () => {
    it('G3 can a buyer register for less than the quoted price?', async () => {
        const r = await rig({ fund: '200' });
        const rows: string[] = [];
        for (const [units, name] of [[2, N2], [3, N3],
            [4, '\u{1F680}\u{1F319}\u{2B50}\u{1F31F}'],
            [5, '\u{1F680}\u{1F319}\u{2B50}\u{1F31F}\u{1F308}'],
            [6, '\u{1F680}\u{1F319}\u{2B50}\u{1F31F}\u{1F308}\u{1F525}'],
            [7, '\u{1F680}\u{1F319}\u{2B50}\u{1F31F}\u{1F308}\u{1F525}\u{1F386}']] as const) {
            for (const y of [1, 2, 5]) {
                const p = await getInt(r.bc, r.registrar, 'priceRegister',
                    [BigInt(units), BigInt(y)]);
                const rn = await getInt(r.bc, r.registrar, 'priceRenew', [BigInt(units), BigInt(y)]);
                rows.push(`  units=${units} years=${y}: register ${gm(p)} renew ${gm(rn)}`);
            }
        }
        for (const s of rows) log(s);

        // years OUTSIDE [1, MAX_YEARS] — the classic underflow probe
        for (const y of [0, 6, 65535]) {
            const nm = N2, nh = regNameHash(nm), salt = BigInt(1000 + y);
            const content = uriSuffixCell(nm);
            await r.mallory.send({ to: r.registrar, value: GRAM('0.1'),
                body: commitBody(commitmentHash(nh, salt, r.mallory.address)) });
            r.bc.now! += 120;
            const res = await r.mallory.send({ to: r.registrar, value: GRAM('100'),
                body: revealBody({ nameHash: nh, salt, emojiCount: 2, numYears: y,
                    newOwner: r.mallory.address, name: nm, content, sigValidUntil: sigUntil(r.bc),
                    signature: attest(nh, 2, content, r.signer.secretKey, sigUntil(r.bc),
                                      r.registrar, r.mallory.address, r.policy) }) });
            const owner = await getAddrOpt(r.bc, r.registrar, 'ownerOf', [nh]);
            log(`  numYears=${y}: issued=${owner !== null} reason=${rejection(res, r.mallory.address)}`);
            expect(owner).toBeNull();
        }

        // pay one nanoton under the quote
        const nh = regNameHash(N2), salt = 0x777n, content = uriSuffixCell(N2);
        const price = await getInt(r.bc, r.registrar, 'priceRegister', [2n, 1n]);
        const ops = await registerOps(r.bc, r.registrar, N2);
        await r.alice.send({ to: r.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nh, salt, r.alice.address)) });
        r.bc.now! += 120;
        const res = await r.alice.send({ to: r.registrar, value: price + ops - 1n,
            body: revealBody({ nameHash: nh, salt, emojiCount: 2, numYears: 1,
                newOwner: r.alice.address, name: N2, content, sigValidUntil: sigUntil(r.bc),
                signature: attest(nh, 2, content, r.signer.secretKey, sigUntil(r.bc),
                                  r.registrar, r.alice.address, r.policy) }) });
        const owner = await getAddrOpt(r.bc, r.registrar, 'ownerOf', [nh]);
        log(`  one nanoton under quote: issued=${owner !== null} `
          + `reason=${rejection(res, r.alice.address)}`);
        expect(owner).toBeNull();
        // and EXACTLY the quote works
        const salt2 = 0x778n;
        await r.alice.send({ to: r.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nh, salt2, r.alice.address)) });
        r.bc.now! += 120;
        await r.alice.send({ to: r.registrar, value: price + ops,
            body: revealBody({ nameHash: nh, salt: salt2, emojiCount: 2, numYears: 1,
                newOwner: r.alice.address, name: N2, content, sigValidUntil: sigUntil(r.bc),
                signature: attest(nh, 2, content, r.signer.secretKey, sigUntil(r.bc),
                                  r.registrar, r.alice.address, r.policy) }) });
        expect(await getAddrOpt(r.bc, r.registrar, 'ownerOf', [nh])).not.toBeNull();
        log(`  exactly the quote: issued`);
    }, 900_000);

    it('G4 renewal arithmetic: total-term cap, and can a griefer cap someone out?', async () => {
        const r = await rig({ fund: '200' });
        const reg = await register(r, { name: N2, units: 2, years: 5 });
        expect(reg.exit).toBe(0);
        const t0 = Number(await getInt(r.bc, r.registrar, 'expiryOf', [reg.nameHash]));
        log(`  registered 5y, expiry ${t0} (t+${(t0 - r.bc.now!) / YEAR} y)`);

        // MALLORY renews the victim's name to the 10-year cap, at her own expense
        const before = await r.mallory.getBalance();
        const g1 = await r.mallory.send({ to: r.registrar, value: GRAM('100'),
            body: renewV2Body({ nameHash: reg.nameHash, numYears: 5 }) });
        const t1 = Number(await getInt(r.bc, r.registrar, 'expiryOf', [reg.nameHash]));
        const cost = before - await r.mallory.getBalance();
        log(`  mallory renewed +5y for ${gm(cost)}: expiry ${t0} -> ${t1} `
          + `(t+${((t1 - r.bc.now!) / YEAR).toFixed(2)} y)`);
        // the owner is unchanged and better off
        expect(await getAddrOpt(r.bc, r.registrar, 'ownerOf', [reg.nameHash]).then(a => a?.toString()))
            .toBe(r.alice.address.toString());
        expect(t1).toBeGreaterThan(t0);

        // now the owner tries to renew and is capped out
        const g2 = await r.alice.send({ to: r.registrar, value: GRAM('100'),
            body: renewV2Body({ nameHash: reg.nameHash, numYears: 1 }) });
        const t2 = Number(await getInt(r.bc, r.registrar, 'expiryOf', [reg.nameHash]));
        log(`  owner's own +1y after the cap: expiry ${t1} -> ${t2} `
          + `reason=${rejection(g2, r.alice.address)}`);
        // The cap refuses WITH A REFUND, and the owner keeps a 10-year term. This
        // is the harm ceiling of a hostile renewal: someone paid for your name.
        expect(t2).toBe(t1);
        const backHome = flows(g2).filter(f => f.dest === r.alice.address.toString())
            .reduce((a, b) => a + b.value, 0n);
        log(`  refunded to the owner: ${gm(backHome)} of 100`);
        expect(backHome).toBeGreaterThan(GRAM('99'));
    }, 900_000);
});

describe('R30-G · commit / reveal and the grace snipe (#5, #8)', () => {
    it('G5 can a stranger block a victim\'s commit slot?', async () => {
        const r = await rig({ fund: '200' });
        const nh = regNameHash(N2), salt = 0xabcn;
        // Mallory knows the NAME but not the victim's salt. The commitment is
        // H(nameHash || salt || committer), so she cannot compute Alice's slot.
        const victimSlot = commitmentHash(nh, salt, r.alice.address);
        const mallorySlot = commitmentHash(nh, salt, r.mallory.address);
        log(`  same name+salt, different committer -> different slot: `
          + `${victimSlot !== mallorySlot}`);
        expect(victimSlot).not.toBe(mallorySlot);

        // Mallory tries to occupy Alice's exact slot (she would have to know salt)
        await r.mallory.send({ to: r.registrar, value: GRAM('0.05'),
            body: commitBody(victimSlot) });
        // ...and Alice's own commit to the same slot is now refused
        const dup = await r.alice.send({ to: r.registrar, value: GRAM('0.05'),
            body: commitBody(victimSlot) });
        log(`  mallory squatted the exact slot: alice's commit reason=`
          + `${rejection(dup, r.alice.address)} (417 = ERR_COMMIT_EXISTS)`);
        // BUT the slot she squatted is USELESS to her — the reveal recomputes the
        // commitment from ITS OWN sender, so only Alice can spend that slot.
        const content = uriSuffixCell(N2);
        const price = await getInt(r.bc, r.registrar, 'priceRegister', [2n, 1n]);
        const ops = await registerOps(r.bc, r.registrar, N2);
        r.bc.now! += 120;
        const mRes = await r.mallory.send({ to: r.registrar, value: price + ops,
            body: revealBody({ nameHash: nh, salt, emojiCount: 2, numYears: 1,
                newOwner: r.mallory.address, name: N2, content, sigValidUntil: sigUntil(r.bc),
                signature: attest(nh, 2, content, r.signer.secretKey, sigUntil(r.bc),
                                  r.registrar, r.mallory.address, r.policy) }) });
        log(`  mallory revealing against the squatted slot: reason=`
          + `${rejection(mRes, r.mallory.address)} (413 = ERR_NO_COMMITMENT)`);
        expect(await getAddrOpt(r.bc, r.registrar, 'ownerOf', [nh])).toBeNull();

        // and Alice, holding the salt, spends it herself
        const aRes = await r.alice.send({ to: r.registrar, value: price + ops,
            body: revealBody({ nameHash: nh, salt, emojiCount: 2, numYears: 1,
                newOwner: r.alice.address, name: N2, content, sigValidUntil: sigUntil(r.bc),
                signature: attest(nh, 2, content, r.signer.secretKey, sigUntil(r.bc),
                                  r.registrar, r.alice.address, r.policy) }) });
        const owner = await getAddrOpt(r.bc, r.registrar, 'ownerOf', [nh]);
        log(`  alice spends the slot mallory "squatted": issued=${owner !== null} `
          + `(the slot was hers all along — the commitment binds the COMMITTER, `
          + `and the reveal recomputes it from in.senderAddress)`);
        expect(owner?.toString()).toBe(r.alice.address.toString());
    }, 900_000);

    it('G6 grace-period sniping: the pre-committed sniper wins the instant it lapses',
       async () => {
        const r = await rig({ fund: '200' });
        const reg = await register(r, { name: N2, units: 2, years: 1 });
        const expiry = Number(await getInt(r.bc, r.registrar, 'expiryOf', [reg.nameHash]));
        const free = expiry + GRACE;
        log(`  alice holds it to ${expiry}; it becomes free at ${free}`);

        // The sniper commits DURING the grace period — Commit stores only a hash
        // and never checks availability, so the min-delay clock runs while the
        // name is still the owner's.
        r.bc.now! = expiry + 60;                     // one minute into grace
        const salt = 0x5111e0n;
        const slot = commitmentHash(reg.nameHash, salt, r.mallory.address);
        const c = await r.mallory.send({ to: r.registrar, value: GRAM('0.05'),
            body: commitBody(slot) });
        const at = Number(await getInt(r.bc, r.registrar, 'commitmentAt', [slot]));
        log(`  sniper committed INSIDE the grace period, stored at ${at} `
          + `(${((free - at) / 86400).toFixed(1)} days before the name frees)`);
        expect(at).toBeGreaterThan(0);

        // the owner can still save it, right up to the last second
        r.bc.now! = free - 2;
        const save = await r.alice.send({ to: r.registrar, value: GRAM('30'),
            body: renewV2Body({ nameHash: reg.nameHash, numYears: 1 }) });
        const saved = Number(await getInt(r.bc, r.registrar, 'expiryOf', [reg.nameHash]));
        log(`  owner renews with 2 seconds left: expiry -> ${saved} (rescued: ${saved > expiry})`);
        expect(saved).toBeGreaterThan(expiry);

        // and one second past the boundary the renewal is refused
        r.bc.now! = saved + GRACE;
        const late = await r.alice.send({ to: r.registrar, value: GRAM('30'),
            body: renewV2Body({ nameHash: reg.nameHash, numYears: 1 }) });
        log(`  renewal AT expiry+GRACE exactly: reason=${rejection(late, r.alice.address)} `
          + `(408 = ERR_NAME_EXPIRED)`);
        expect(rejection(late, r.alice.address)).toBe(408);

        // the sniper's stale commitment: commitMaxAge has long passed
        const snipe = await r.mallory.send({ to: r.registrar, value: GRAM('30'),
            body: revealBody({ nameHash: reg.nameHash, salt, emojiCount: 2, numYears: 1,
                newOwner: r.mallory.address, name: N2, content: uriSuffixCell(N2),
                sigValidUntil: sigUntil(r.bc),
                signature: attest(reg.nameHash, 2, uriSuffixCell(N2), r.signer.secretKey,
                                  sigUntil(r.bc), r.registrar, r.mallory.address, r.policy) }) });
        log(`  sniper's ${((r.bc.now! - at) / 86400).toFixed(0)}-day-old commitment: `
          + `reason=${rejection(snipe, r.mallory.address)} (415 = ERR_COMMIT_EXPIRED)`);
        expect(rejection(snipe, r.mallory.address)).toBe(415);
        log(`  -> commitMaxAge bounds the pre-commit head start to at most that window`);
    }, 900_000);
});
