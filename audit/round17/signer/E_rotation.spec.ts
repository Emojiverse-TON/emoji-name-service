// R17-SIGNER E. KEY MANAGEMENT, END TO END.
//
// UpdateSigner (stage + proof-of-possession) -> timelock -> ApplySigner
// (permissionless) / CancelSigner (admin). Then the two blast radii:
// a LEAKED key and a LOST key, with numbers.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    deployStack, GRAM, legacyFees, srcSign, srcRotationHash, SRC,
    regNameHash, uriSuffixCell, commit, reveal, register, num, bal, g,
    exitOrRefusal, isAvailable, regOwner, phases, NAMES, wire,
    updateSignerBody, applySignerBody, cancelSignerBody,
    adminMintBody, adminImportBody, startAuctionBody,
    keyPairFromSeed, sign, commitBody, commitmentHash, registerOps, revealBody,
} from './_sg';
import {
    setAdminTimelockBody, renewV2Body, makePermanentBody,
    initiateAdminTransferBody, acceptAdminTransferBody, settleAuctionBody, placeBidBody,
} from '../../../wrappers/EmojiRegistrarV4';

const TL = 172800;   // DEFAULT_ADMIN_TIMELOCK, 48h

async function pendingSigner(bc: any, reg: Address) {
    const r = await bc.runGetMethod(reg, 'pendingSigner', []);
    return { key: r.stackReader.readBigNumber(), at: r.stackReader.readNumber() };
}
async function signerKey(bc: any, reg: Address) {
    return (await bc.runGetMethod(reg, 'signerKey', [])).stackReader.readBigNumber();
}
const keyOf = (b: Buffer) => BigInt('0x' + b.toString('hex'));

describe('R17-SIGNER E — rotation and blast radius', () => {
    it('E1 — the rotation state machine: authority, proof of possession, timelock', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const stranger = await s.bc.treasury('stranger');
        const nk = keyPairFromSeed(Buffer.alloc(32, 21));
        const proof = sign(srcRotationHash(nk.publicKey, s.registrar), nk.secretKey);
        const badProof = sign(srcRotationHash(nk.publicKey, s.registrar), s.signer.secretKey);

        const rows: [string, () => Promise<any>, number][] = [
            ['stranger UpdateSigner (valid proof)',
             () => stranger.send({ to: s.registrar, value: GRAM('1'), body: updateSignerBody(nk.publicKey, proof) }), 401],
            ['admin UpdateSigner, proof by the OLD key',
             () => s.admin.send({ to: s.registrar, value: GRAM('1'), body: updateSignerBody(nk.publicKey, badProof) }), 402],
            ['admin UpdateSigner, key = 0',
             () => s.admin.send({ to: s.registrar, value: GRAM('1'),
                 body: updateSignerBody(Buffer.alloc(32, 0), proof) }), 458],
            ['admin UpdateSigner, valid proof   [STAGES]',
             () => s.admin.send({ to: s.registrar, value: GRAM('1'), body: updateSignerBody(nk.publicKey, proof) }), 0],
            ['stranger CancelSigner',
             () => stranger.send({ to: s.registrar, value: GRAM('1'), body: cancelSignerBody() }), 401],
            ['anyone ApplySigner before maturity',
             () => stranger.send({ to: s.registrar, value: GRAM('1'), body: applySignerBody() }), 420],
        ];
        console.log('\n  step                                        exit  pendingSigner        liveKey==new');
        for (const [label, run, want] of rows) {
            const r = await run();
            const code = exitOrRefusal(r, s.registrar);
            const ps = await pendingSigner(s.bc, s.registrar);
            const live = await signerKey(s.bc, s.registrar);
            console.log(`  ${label.padEnd(42)} ${String(code).padStart(4)}  ` +
                        `${ps.at === 0 ? 'none'.padEnd(19) : `at ${ps.at}`.padEnd(19)}  ${live === keyOf(nk.publicKey)}`);
            expect(code, label).toBe(want);
        }
        const ps = await pendingSigner(s.bc, s.registrar);
        console.log(`  staged at ${ps.at}, now ${s.bc.now} => timelock = ${ps.at - s.bc.now!}s (${(ps.at - s.bc.now!) / 3600}h)`);
        expect(ps.at - s.bc.now!).toBe(TL);

        // maturity: permissionless
        s.bc.now! += TL;
        const r = await stranger.send({ to: s.registrar, value: GRAM('1'), body: applySignerBody() });
        const live = await signerKey(s.bc, s.registrar);
        console.log(`  stranger ApplySigner at maturity            ${String(exitOrRefusal(r, s.registrar)).padStart(4)}  ` +
                    `cleared              ${live === keyOf(nk.publicKey)}`);
        expect(exitOrRefusal(r, s.registrar)).toBe(0);
        expect(live).toBe(keyOf(nk.publicKey));
        const again = await stranger.send({ to: s.registrar, value: GRAM('1'), body: applySignerBody() });
        console.log(`  second ApplySigner (the losing keeper)      ${String(exitOrRefusal(again, s.registrar)).padStart(4)}  (459, refunded)`);
        expect(exitOrRefusal(again, s.registrar)).toBe(459);
    });

    it('E2 — a leaked key CANNOT defend itself: the thief has no rotation-facing power', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const thief = await s.bc.treasury('thief');   // holds s.signer.secretKey
        const good = keyPairFromSeed(Buffer.alloc(32, 33));
        const proof = sign(srcRotationHash(good.publicKey, s.registrar), good.secretKey);

        // admin stages the replacement
        await s.admin.send({ to: s.registrar, value: GRAM('1'), body: updateSignerBody(good.publicKey, proof) });
        console.log('\n  admin staged a clean key. Everything the THIEF can try:');
        const tries: [string, () => Promise<any>][] = [
            ['CancelSigner', () => thief.send({ to: s.registrar, value: GRAM('1'), body: cancelSignerBody() })],
            ['UpdateSigner(thiefKey)', () => {
                const tk = keyPairFromSeed(Buffer.alloc(32, 44));
                return thief.send({ to: s.registrar, value: GRAM('1'),
                    body: updateSignerBody(tk.publicKey, sign(srcRotationHash(tk.publicKey, s.registrar), tk.secretKey)) });
            }],
            ['SetAdminTimelock(30d) to stall', () => thief.send({ to: s.registrar, value: GRAM('1'),
                body: setAdminTimelockBody(2592000) })],
            ['re-stage the OLD (leaked) key', () => thief.send({ to: s.registrar, value: GRAM('1'),
                body: updateSignerBody(s.signer.publicKey,
                    sign(srcRotationHash(s.signer.publicKey, s.registrar), s.signer.secretKey)) })],
            ['ApplySigner early', () => thief.send({ to: s.registrar, value: GRAM('1'), body: applySignerBody() })],
        ];
        for (const [label, run] of tries) {
            const before = await pendingSigner(s.bc, s.registrar);
            const r = await run();
            const after = await pendingSigner(s.bc, s.registrar);
            console.log(`  ${label.padEnd(34)} -> ${String(exitOrRefusal(r, s.registrar)).padStart(4)}   ` +
                        `staged key unchanged: ${before.key === after.key && before.at === after.at}`);
            expect(before.key === after.key && before.at === after.at).toBe(true);
        }
        s.bc.now! += TL;
        await thief.send({ to: s.registrar, value: GRAM('1'), body: applySignerBody() });
        console.log(`  rotation completed (by the thief's own gas): live key == clean key: ` +
                    `${await signerKey(s.bc, s.registrar) === keyOf(good.publicKey)}`);
        expect(await signerKey(s.bc, s.registrar)).toBe(keyOf(good.publicKey));
        console.log('  => the unrotatable-admin problem does NOT extend to the signer. The signer');
        console.log('     key has ZERO authority over its own replacement.');
    });

    it('E3 — leaked-key blast radius, with numbers', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        await wire(s);
        const thief = await s.bc.treasury('thief', { balance: GRAM('500000') });

        // what a leaked signer key alone (no admin) can reach
        const prices: Record<number, bigint> = {};
        for (let t = 1; t <= 7; t++) prices[t] = await num(s.bc, s.registrar, 'priceRegister', [BigInt(t), 1n]);
        console.log('\n  tier  1y list price   reachable with the SIGNER KEY ALONE');
        for (let t = 1; t <= 7; t++) {
            const reach = t === 1 ? 'NO  — singles are Reveal-locked (427); auction/AdminMint only'
                                  : 'YES — Reveal is permissionless';
            console.log(`  ${t}     ${g(prices[t]).padStart(13)}   ${reach}`);
        }

        // drive: three names taken in one 60s commit window
        const batch = [NAMES.a, NAMES.b, NAMES.c, NAMES.d, NAMES.e];
        const t0 = s.bc.now!;
        let commitCost = 0n;
        const b0 = await bal(s.bc, thief.address);
        for (const n of batch) {
            await thief.send({ to: s.registrar, value: GRAM('0.1'),
                body: commitBody(commitmentHash(regNameHash(n), 7n, thief.address)) });
        }
        s.bc.now! = t0 + 60;
        let spent = 0n, got = 0;
        for (const n of batch) {
            const h = regNameHash(n), c = uriSuffixCell(n);
            const until = s.bc.now! + 1800;
            const price = await num(s.bc, s.registrar, 'priceRegister', [2n, 1n]);
            const ops = await registerOps(s.bc, s.registrar, n);
            const r = await thief.send({ to: s.registrar, value: price + ops + GRAM('1'),
                body: revealBody({ nameHash: h, salt: 7n, emojiCount: 2, numYears: 1,
                    sigValidUntil: until, newOwner: thief.address, name: n, content: c,
                    signature: srcSign(s.signer.secretKey, h, 2, c, until, s.registrar, 0n,
                                       SRC.PURPOSE.reveal, thief.address) }) });
            if (exitOrRefusal(r, s.registrar) === 0) got++;
        }
        const b1 = await bal(s.bc, thief.address);
        console.log(`\n  drive: ${got}/${batch.length} tier-2 names taken in ONE 60s window; cost ${g(b0 - b1)} GRAM`);
        console.log(`  per name: ${g((b0 - b1) / BigInt(batch.length))} GRAM  (list price ${g(prices[2])} + ops + gas)`);
        expect(got).toBe(5);

        // rate: the only clocks are commitMinDelay and the block rate
        const [minDelay, maxAge] = await s.bc.runGetMethod(s.registrar, 'commitTiming', [])
            .then(r => [r.stackReader.readNumber(), r.stackReader.readNumber()]);
        console.log(`  commitTiming = (minDelay ${minDelay}s, maxAge ${maxAge}s). Commits are parallel and`);
        console.log(`  reveal nothing, so the throughput bound is TON's, not the contract's.`);
        console.log(`  Over a 48h (DEFAULT_ADMIN_TIMELOCK) rotation window the thief has`);
        console.log(`  ${Math.floor(TL / minDelay)} sequential commit rounds at the default minDelay.`);

        // detection
        console.log('\n  DETECTABILITY');
        console.log('   - every reveal is a public, paid transaction; the names appear in totalNames()');
        console.log('   - the SIGNATURE is in the body, so an operator can diff on-chain reveals against');
        console.log('     the signer service\'s own issuance log — a reveal with no matching log entry is');
        console.log('     proof of a leak. Nothing in the repo does this (no such monitor exists).');
        console.log('   - signerKey() and pendingSigner() only move on ROTATION, not on abuse.');
        const tn = await num(s.bc, s.registrar, 'totalNames');
        console.log(`   - totalNames() after the drive = ${tn}`);

        console.log('\n  WHAT THE LEAKED KEY DOES *NOT* GET');
        console.log('   - no free names: Reveal is a paid path at list price, full stop');
        console.log('   - no singles (427), no permanence, no term > MAX_YEARS, no reserved flag');
        console.log('   - no ability to take a name that is already registered and unexpired');
        console.log('   - no admin op, no withdrawal, no rotation');
    });

    it('E4 — lost-key blast radius: what stops, what keeps working, and can it be recovered', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        await wire(s);
        const buyer = await s.bc.treasury('buyer');
        // pre-existing estate: one registered name + one live auction lot
        const { h } = await register(s, NAMES.a, 2, buyer);
        const lot = NAMES.single, lh = regNameHash(lot), lc = uriSuffixCell(lot);
        const lu = s.bc.now! + 1800;
        await s.admin.send({ to: s.registrar, value: GRAM('2'),
            body: startAuctionBody({ nameHash: lh, emojiCount: 1, numYears: 1, startBid: GRAM('200'),
                duration: 86400, sigValidUntil: lu, name: lot, content: lc,
                signature: srcSign(s.signer.secretKey, lh, 1, lc, lu, s.registrar, 0n,
                                   SRC.PURPOSE.startAuction, s.admin.address) }) });
        const whale = await s.bc.treasury('whale', { balance: GRAM('5000') });
        await whale.send({ to: s.registrar, value: GRAM('300'), body: placeBidBody(lh) });

        // --- the key is now LOST. Nobody can produce an attestation. ---
        const dead = Buffer.alloc(64, 0);   // any non-signature stands in
        console.log('\n  op                          needs an attestation?  result with no signer key');
        const probes: [string, boolean, () => Promise<any>][] = [
            ['Reveal (new name)', true, async () => {
                const n = NAMES.b, hh = regNameHash(n);
                await commit(s, hh, buyer, 9n);
                s.bc.now! += 120;
                return reveal(s, { who: buyer, name: n, nameHash: hh, salt: 9n, emojiCount: 2,
                                   sigValidUntil: s.bc.now! + 1800, content: uriSuffixCell(n),
                                   signature: dead });
            }],
            ['StartAuction', true, () => s.admin.send({ to: s.registrar, value: GRAM('2'),
                body: startAuctionBody({ nameHash: regNameHash(NAMES.c), emojiCount: 2, numYears: 1,
                    startBid: GRAM('200'), duration: 86400, sigValidUntil: s.bc.now! + 1800,
                    name: NAMES.c, content: uriSuffixCell(NAMES.c), signature: dead }) })],
            ['AdminMint', true, () => s.admin.send({ to: s.registrar, value: GRAM('3'),
                body: adminMintBody({ nameHash: regNameHash(NAMES.d), emojiCount: 2, numYears: 1,
                    sigValidUntil: s.bc.now! + 1800, owner: buyer.address, name: NAMES.d,
                    content: uriSuffixCell(NAMES.d), signature: dead }) })],
            ['AdminImport', true, () => s.admin.send({ to: s.registrar, value: GRAM('3'),
                body: adminImportBody({ nameHash: regNameHash(NAMES.e), emojiCount: 2,
                    expiresAt: s.bc.now! + 86400 * 300, sigValidUntil: s.bc.now! + 1800,
                    owner: buyer.address, name: NAMES.e, content: uriSuffixCell(NAMES.e),
                    signature: dead }) })],
            ['RenewName (existing)', false, () => buyer.send({ to: s.registrar, value: GRAM('40'),
                body: renewV2Body({ nameHash: h, numYears: 1 }) })],
            ['SettleAuction (already-listed lot)', false, async () => {
                s.bc.now! += 86401;
                return buyer.send({ to: s.registrar, value: GRAM('0.2'), body: settleAuctionBody(lh) });
            }],
        ];
        for (const [label, needs, run] of probes) {
            const r = await run();
            const code = exitOrRefusal(r, s.registrar);
            console.log(`  ${label.padEnd(28)} ${String(needs).padEnd(22)} ${code}` +
                        `${needs ? '  (402 — permanently, for every name, forever)' : '  (works)'}`);
            expect(needs ? code === 402 : code === 0, label).toBe(true);
        }
        console.log('  => a LOST signer key freezes ISSUANCE ONLY. The existing estate — renewals,');
        console.log('     transfers, records, settlements, withdrawals — is untouched.');

        // recovery: rotation does NOT need the old key
        const nk = keyPairFromSeed(Buffer.alloc(32, 55));
        await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: updateSignerBody(nk.publicKey, sign(srcRotationHash(nk.publicKey, s.registrar), nk.secretKey)) });
        s.bc.now! += TL;
        await buyer.send({ to: s.registrar, value: GRAM('1'), body: applySignerBody() });
        const n2 = NAMES.b, h2 = regNameHash(n2), c2 = uriSuffixCell(n2);
        await commit(s, h2, buyer, 13n);
        s.bc.now! += 120;
        const u2 = s.bc.now! + 1800;
        const r2 = await reveal(s, { who: buyer, name: n2, nameHash: h2, salt: 13n, emojiCount: 2,
            sigValidUntil: u2, content: c2,
            signature: srcSign(nk.secretKey, h2, 2, c2, u2, s.registrar, 0n, SRC.PURPOSE.reveal, buyer.address) });
        console.log(`  recovery: rotate (48h) with only the NEW key's proof -> issuance resumes: ` +
                    `${exitOrRefusal(r2, s.registrar)}`);
        expect(exitOrRefusal(r2, s.registrar)).toBe(0);
        console.log('  => recoverable in 48h WITHOUT the old key. Lose the ADMIN key as well and');
        console.log('     issuance is over permanently (no SETCODE, no other rotation path).');
    });

    it('E5 — the admin -> signer coupling: fastest seizure from a stolen admin key', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const attacker = keyPairFromSeed(Buffer.alloc(32, 66));
        const proof = sign(srcRotationHash(attacker.publicKey, s.registrar), attacker.secretKey);
        const t0 = s.bc.now!;
        console.log('\n  step                                  t (s)   exit  live signer');
        // 1. lower the timelock — V7-19b makes this STAGED, so it costs the current one
        const r1 = await s.admin.send({ to: s.registrar, value: GRAM('1'), body: setAdminTimelockBody(0) });
        console.log(`  SetAdminTimelock(0)  [staged]         ${String(s.bc.now! - t0).padStart(6)}  ` +
                    `${String(exitOrRefusal(r1, s.registrar)).padStart(4)}  own`);
        const r2 = await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: updateSignerBody(attacker.publicKey, proof) });
        const ps = await pendingSigner(s.bc, s.registrar);
        console.log(`  UpdateSigner(attacker)                ${String(s.bc.now! - t0).padStart(6)}  ` +
                    `${String(exitOrRefusal(r2, s.registrar)).padStart(4)}  own   (matures in ${ps.at - s.bc.now!}s)`);
        expect(ps.at - s.bc.now!).toBe(TL);       // the staged 0 has NOT landed yet
        s.bc.now! += TL;
        await s.admin.send({ to: s.registrar, value: GRAM('1'), body: applySignerBody() });
        const live = await signerKey(s.bc, s.registrar);
        console.log(`  ApplySigner                           ${String(s.bc.now! - t0).padStart(6)}     0  ` +
                    `${live === keyOf(attacker.publicKey) ? 'ATTACKER' : 'own'}`);
        expect(live).toBe(keyOf(attacker.publicKey));
        console.log(`  => a stolen ADMIN key gets the signer key in ${TL}s (48h), never faster:`);
        console.log('     the timelock decrease is itself timelocked (V7-19b), and UpdateSigner no');
        console.log('     longer commits a matured decrease as a side effect (R14B1-10).');
        console.log('     pendingSigner() is non-zero for the whole 48h — that is the alarm.');
    });

    it('E6 — the proof of possession has no expiry and no nonce: it is a permanent public credential', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const partner = keyPairFromSeed(Buffer.alloc(32, 77));   // e.g. a signing vendor
        const proof = sign(srcRotationHash(partner.publicKey, s.registrar), partner.secretKey);
        console.log('\n  rotation preimage = H(0x454E5302 | registrar | newKey)  — no timestamp, no nonce,');
        console.log('  no old key, no seqno. It is a pure function of (registrar, newKey).');

        // install, then retire
        await s.admin.send({ to: s.registrar, value: GRAM('1'), body: updateSignerBody(partner.publicKey, proof) });
        s.bc.now! += TL;
        await s.admin.send({ to: s.registrar, value: GRAM('1'), body: applySignerBody() });
        const own = keyPairFromSeed(Buffer.alloc(32, 88));
        await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: updateSignerBody(own.publicKey, sign(srcRotationHash(own.publicKey, s.registrar), own.secretKey)) });
        s.bc.now! += TL;
        await s.admin.send({ to: s.registrar, value: GRAM('1'), body: applySignerBody() });
        console.log(`  vendor installed, then retired. live = own key: ${await signerKey(s.bc, s.registrar) === keyOf(own.publicKey)}`);

        // the SAME proof, lifted from the first UpdateSigner's public body, re-installs them
        s.bc.now! += 86400 * 365;
        const r = await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: updateSignerBody(partner.publicKey, proof) });
        s.bc.now! += TL;
        await s.admin.send({ to: s.registrar, value: GRAM('1'), body: applySignerBody() });
        console.log(`  one year later, the ORIGINAL proof bytes re-stage them -> ` +
                    `${exitOrRefusal(r, s.registrar)}, live = vendor: ` +
                    `${await signerKey(s.bc, s.registrar) === keyOf(partner.publicKey)}`);
        expect(await signerKey(s.bc, s.registrar)).toBe(keyOf(partner.publicKey));
        console.log('  => "possession" is proven ONCE, publicly, and forever. A departed signing');
        console.log('     party cannot revoke their own proof; a compromised admin can reinstate any');
        console.log('     key that ever held the role using bytes that are already on chain.');
    });
});
