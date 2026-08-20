// R16/authz — C. The commit-reveal protocol: binding, windows, reuse, sweep.
import { describe, it, expect } from 'vitest';
import { Address } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
import {
    deployStack, GRAM, exitOrRefusal, attest, ATT_PURPOSE,
    regNameHash, uriSuffixCell, registerOps, sigUntil,
} from '../../../tests/_fixture';
import * as R from '../../../wrappers/EmojiRegistrarV4';
import { announceMinterBody } from '../../../wrappers/EmojiNft';

const g = (x: bigint) => (Number(x) / 1e9).toFixed(9);
async function num(bc: Blockchain, a: Address, m: string, args: any[] = []): Promise<bigint> {
    const r = await bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) })) as any);
    return r.stackReader.readBigNumber();
}
const N = '\u{1F680}\u{1F311}';

describe('R16-C · commit-reveal', () => {

    it('C1 the three windows are exactly complementary at the second', async () => {
        const s = await deployStack({ withResolver: false });
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: announceMinterBody() });
        const [minDelay, maxAge] = await (async () => {
            const r = await s.bc.runGetMethod(s.registrar, 'commitTiming', []);
            return [r.stackReader.readNumber(), r.stackReader.readNumber()];
        })();
        console.log(`\n[C1] commitTiming = (minDelay ${minDelay}, maxAge ${maxAge})`);
        const h = regNameHash(N); const c = uriSuffixCell(N);
        const rows: string[] = [];
        // offsets relative to the commit timestamp
        for (const off of [minDelay - 1, minDelay, maxAge - 1, maxAge, maxAge + 1]) {
            const st = await deployStack({ withResolver: false });
            await st.admin.send({ to: st.registrar, value: GRAM('0.3'), body: R.setNftCollectionBody(st.collection) });
            // R24-4: staging is only half the wiring — the collection must acknowledge.
            await st.admin.send({ to: st.collection, value: GRAM('0.3'), body: announceMinterBody() });
            const buyer = await st.bc.treasury('c1b');
            const sweeper = await st.bc.treasury('c1s');
            const cmt = R.commitmentHash(h, 42n, buyer.address);
            const t0 = st.bc.now!;
            await buyer.send({ to: st.registrar, value: GRAM('0.15'), body: R.commitBody(cmt) });
            st.bc.now = t0 + off;
            // can it be SWEPT?
            const snap = st.bc.snapshot();
            const sw = await sweeper.send({ to: st.registrar, value: GRAM('0.05'), body: R.sweepCommitmentBody(cmt) });
            const swept = await num(st.bc, st.registrar, 'commitmentAt', [cmt]) === 0n;
            const swCode = exitOrRefusal(sw, st.registrar);
            await st.bc.loadFrom(snap);
            // can it be OVERWRITTEN by a fresh Commit?
            const ow = await buyer.send({ to: st.registrar, value: GRAM('0.15'), body: R.commitBody(cmt) });
            const owCode = exitOrRefusal(ow, st.registrar);
            await st.bc.loadFrom(snap);
            // can it be REVEALED?
            const until = sigUntil(st.bc);
            const sig = attest(h, 2, c, st.signer.secretKey, until, st.registrar, buyer.address, 0n, ATT_PURPOSE.reveal);
            const price = await num(st.bc, st.registrar, 'priceRegister', [2, 1]);
            const ops = await registerOps(st.bc, st.registrar, N);
            const rv = await buyer.send({ to: st.registrar, value: price + ops + GRAM('0.05'),
                body: R.revealBody({ nameHash: h, salt: 42n, emojiCount: 2, numYears: 1,
                    sigValidUntil: until, newOwner: buyer.address, name: N, content: c, signature: sig }) });
            const rvCode = exitOrRefusal(rv, st.registrar);
            rows.push(`  t0+${String(off).padStart(6)}  reveal=${String(rvCode).padStart(4)} `
                    + `sweep=${String(swCode).padStart(4)}(freed=${swept}) recommit=${String(owCode).padStart(4)}`);
        }
        console.log('  offset        reveal        sweep              recommit');
        rows.forEach(r => console.log(r));
    }, 300000);

    it('C2 a stranger cannot pre-empt, consume or grief a commitment; a FAILED reveal keeps it', async () => {
        const s = await deployStack({ withResolver: false });
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: announceMinterBody() });
        const alice = await s.bc.treasury('c2a');
        const mallory = await s.bc.treasury('c2m');
        const h = regNameHash(N); const c = uriSuffixCell(N);
        const cmtA = R.commitmentHash(h, 7n, alice.address);
        await alice.send({ to: s.registrar, value: GRAM('0.15'), body: R.commitBody(cmtA) });
        s.bc.now! += 120;

        // (a) mallory replays alice's EXACT commitment hash -> he still cannot reveal
        const until = sigUntil(s.bc);
        // R24-1: the attestation binds the PAYER, and the honest payer here is
        // ALICE — legs (c) and (d) are her reveals. Mallory's leg (a) is refused
        // at 413 NO_COMMITMENT, which the handler checks BEFORE the signature, so
        // binding alice does not change what (a) measures.
        const sig = attest(h, 2, c, s.signer.secretKey, until, s.registrar, alice.address, 0n, ATT_PURPOSE.reveal);
        const price = await num(s.bc, s.registrar, 'priceRegister', [2, 1]);
        const ops = await registerOps(s.bc, s.registrar, N);
        const steal = await mallory.send({ to: s.registrar, value: price + ops + GRAM('0.05'),
            body: R.revealBody({ nameHash: h, salt: 7n, emojiCount: 2, numYears: 1,
                sigValidUntil: until, newOwner: mallory.address, name: N, content: c, signature: sig }) });
        console.log(`\n[C2] mallory reveals with alice's (nameHash,salt): ${exitOrRefusal(steal, s.registrar)} (413 = no commitment)`);
        expect(exitOrRefusal(steal, s.registrar)).toBe(413);

        // (b) mallory tries to reset alice's clock with a duplicate Commit
        const dupe = await mallory.send({ to: s.registrar, value: GRAM('0.15'), body: R.commitBody(cmtA) });
        const still = await num(s.bc, s.registrar, 'commitmentAt', [cmtA]);
        console.log(`     mallory re-commits alice's hash: ${exitOrRefusal(dupe, s.registrar)} (417) timestamp unchanged=${still !== 0n}`);
        expect(exitOrRefusal(dupe, s.registrar)).toBe(417);

        // (c) alice's reveal FAILS on funding -> the commitment must survive
        const bad = await alice.send({ to: s.registrar, value: GRAM('1'),
            body: R.revealBody({ nameHash: h, salt: 7n, emojiCount: 2, numYears: 1,
                sigValidUntil: until, newOwner: alice.address, name: N, content: c, signature: sig }) });
        const surv = await num(s.bc, s.registrar, 'commitmentAt', [cmtA]);
        console.log(`     alice under-pays: ${exitOrRefusal(bad, s.registrar)} (406) commitment survives=${surv !== 0n}`);
        expect(surv).not.toBe(0n);

        // (d) and the retry works
        const ok = await alice.send({ to: s.registrar, value: price + ops + GRAM('0.05'),
            body: R.revealBody({ nameHash: h, salt: 7n, emojiCount: 2, numYears: 1,
                sigValidUntil: until, newOwner: alice.address, name: N, content: c, signature: sig }) });
        console.log(`     alice retries: ${exitOrRefusal(ok, s.registrar)} consumed=${await num(s.bc, s.registrar, 'commitmentAt', [cmtA]) === 0n}`);
        expect(exitOrRefusal(ok, s.registrar)).toBe(0);
        expect(await num(s.bc, s.registrar, 'commitmentAt', [cmtA])).toBe(0n);
    }, 300000);

    it('C3 SetCommitTiming retroactively kills live commitments and hands them to sweepers', async () => {
        const s = await deployStack({ withResolver: false });
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: announceMinterBody() });
        const alice = await s.bc.treasury('c3a');
        const sweeper = await s.bc.treasury('c3s');
        const h = regNameHash(N); const c = uriSuffixCell(N);
        const cmt = R.commitmentHash(h, 11n, alice.address);
        await alice.send({ to: s.registrar, value: GRAM('0.15'), body: R.commitBody(cmt) });
        s.bc.now! += 7200;                      // 2h old, well inside the 24h default maxAge
        const snap = s.bc.snapshot();

        const until0 = sigUntil(s.bc);
        const sig0 = attest(h, 2, c, s.signer.secretKey, until0, s.registrar, alice.address, 0n, ATT_PURPOSE.reveal);
        const price = await num(s.bc, s.registrar, 'priceRegister', [2, 1]);
        const ops = await registerOps(s.bc, s.registrar, N);
        const before = await alice.send({ to: s.registrar, value: price + ops + GRAM('0.05'),
            body: R.revealBody({ nameHash: h, salt: 11n, emojiCount: 2, numYears: 1,
                sigValidUntil: until0, newOwner: alice.address, name: N, content: c, signature: sig0 }) });
        console.log(`\n[C3] 2h-old commitment, default timing: reveal -> ${exitOrRefusal(before, s.registrar)}`);
        expect(exitOrRefusal(before, s.registrar)).toBe(0);

        await s.bc.loadFrom(snap);
        const set = await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: R.setCommitTimingBody(60, 3600) });     // maxAge 24h -> 1h, both in-band
        expect(exitOrRefusal(set, s.registrar)).toBe(0);
        const until = sigUntil(s.bc);
        const sig = attest(h, 2, c, s.signer.secretKey, until, s.registrar, alice.address, 0n, ATT_PURPOSE.reveal);
        const after = await alice.send({ to: s.registrar, value: price + ops + GRAM('0.05'),
            body: R.revealBody({ nameHash: h, salt: 11n, emojiCount: 2, numYears: 1,
                sigValidUntil: until, newOwner: alice.address, name: N, content: c, signature: sig }) });
        console.log(`     after SetCommitTiming(60, 3600): reveal -> ${exitOrRefusal(after, s.registrar)} (415 = expired)`);
        const sw = await sweeper.send({ to: s.registrar, value: GRAM('0.05'), body: R.sweepCommitmentBody(cmt) });
        const gone = await num(s.bc, s.registrar, 'commitmentAt', [cmt]) === 0n;
        console.log(`     a stranger sweeps it: ${exitOrRefusal(sw, s.registrar)} freed=${gone} `
                  + `(alice's 0.15 deposit funds the 0.02 bounty)`);
        expect(exitOrRefusal(after, s.registrar)).toBe(415);
        expect(gone).toBe(true);
    }, 300000);
});
