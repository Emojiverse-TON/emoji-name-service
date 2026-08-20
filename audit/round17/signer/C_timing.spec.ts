// R17-SIGNER C. TIMING: the window, its two boundaries, clock skew, and whether
// anything at all prevents replay INSIDE the window.
//
// telemint bounds both ends (`valid_since < now < valid_till`) and carries NO
// seqno — replay is made harmless instead. This contract bounds only the far end
// (`sigValidUntil`), and derives the near end from it (`sigValidUntil <= now +
// MAX_SIG_WINDOW`). There is no seqno and no consumed-signature set, so
// "harmless" has to be measured, not assumed.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { Cell, beginCell } from '@ton/core';
import {
    deployStack, GRAM, legacyFees, srcSign, SRC, MAX_SIG_WINDOW,
    regNameHash, uriSuffixCell, commit, reveal, num, bal, g,
    exitOrRefusal, isAvailable, regOwner, phases, NAMES,
    adminMintBody, adminImportBody, startAuctionBody, wire,
} from './_sg';
import { setCommitTimingBody } from '../../../wrappers/EmojiRegistrarV4';

const REG_SRC = readFileSync('contracts/emoji_registrar_v4.tolk', 'utf-8');

describe('R17-SIGNER C — timing', () => {
    it('C1 — both boundaries, to the second, on all four doors', async () => {
        // deltas relative to the block clock at the moment the message lands
        const deltas = [-1, 0, 1, MAX_SIG_WINDOW - 1, MAX_SIG_WINDOW, MAX_SIG_WINDOW + 1];
        const rows: Record<string, Record<number, number | undefined>> = {};
        for (const door of ['Reveal', 'StartAuction', 'AdminMint', 'AdminImport'] as const) {
            rows[door] = {};
            for (const d of deltas) {
                const s = await deployStack();
                legacyFees(s.bc);
                await wire(s);
                const who = await s.bc.treasury('who');
                const h = regNameHash(NAMES.a), content = uriSuffixCell(NAMES.a);
                let code: number | undefined;
                if (door === 'Reveal') {
                    await commit(s, h, who);
                    s.bc.now! += 120;
                    const until = s.bc.now! + d;
                    const sig = srcSign(s.signer.secretKey, h, 2, content, until, s.registrar, 0n,
                                        SRC.PURPOSE.reveal, who.address);
                    const r = await reveal(s, { who, name: NAMES.a, nameHash: h, emojiCount: 2,
                                                sigValidUntil: until, content, signature: sig });
                    code = exitOrRefusal(r, s.registrar);
                } else if (door === 'StartAuction') {
                    const until = s.bc.now! + d;
                    const r = await s.admin.send({ to: s.registrar, value: GRAM('2'),
                        body: startAuctionBody({ nameHash: h, emojiCount: 2, numYears: 1,
                            startBid: GRAM('200'), duration: 86400, sigValidUntil: until,
                            name: NAMES.a, content,
                            signature: srcSign(s.signer.secretKey, h, 2, content, until, s.registrar,
                                               0n, SRC.PURPOSE.startAuction, s.admin.address) }) });
                    code = exitOrRefusal(r, s.registrar);
                } else if (door === 'AdminMint') {
                    const until = s.bc.now! + d;
                    const r = await s.admin.send({ to: s.registrar, value: GRAM('3'),
                        body: adminMintBody({ nameHash: h, emojiCount: 2, numYears: 1,
                            sigValidUntil: until, owner: who.address, name: NAMES.a, content,
                            signature: srcSign(s.signer.secretKey, h, 2, content, until, s.registrar,
                                               0n, SRC.PURPOSE.adminMint, s.admin.address) }) });
                    code = exitOrRefusal(r, s.registrar);
                } else {
                    const until = s.bc.now! + d;
                    const r = await s.admin.send({ to: s.registrar, value: GRAM('3'),
                        body: adminImportBody({ nameHash: h, emojiCount: 2,
                            expiresAt: s.bc.now! + 86400 * 300, sigValidUntil: until,
                            owner: who.address, name: NAMES.a, content,
                            signature: srcSign(s.signer.secretKey, h, 2, content, until, s.registrar,
                                               0n, SRC.PURPOSE.adminImport, s.admin.address) }) });
                    code = exitOrRefusal(r, s.registrar);
                }
                rows[door][d] = code;
            }
        }
        console.log('\n  sigValidUntil - now:      -1     0    +1  +3599  +3600  +3601');
        for (const door of Object.keys(rows)) {
            console.log(`  ${door.padEnd(22)} ` + deltas.map(d =>
                String(rows[door][d]).padStart(5)).join('  '));
        }
        console.log('  425 = ERR_SIG_EXPIRED (both directions share ONE code — no way to tell');
        console.log('        "too old" from "window too wide" off the wire).');
        for (const door of Object.keys(rows)) {
            expect(rows[door][-1], `${door} at -1`).toBe(425);
            expect(rows[door][0], `${door} at 0`).toBe(0);            // inclusive: nowTime > until
            expect(rows[door][MAX_SIG_WINDOW], `${door} at +3600`).toBe(0); // inclusive
            expect(rows[door][MAX_SIG_WINDOW + 1], `${door} at +3601`).toBe(425);
        }
        console.log('  => closed interval [now, now+3600]. Both ends inclusive.');
    });

    it('C2 — no valid_since, no seqno, no consumed-signature set: source scan', () => {
        // R24: THE SCAN NOW READS CODE, NOT PROSE.
        //
        // It grepped the raw file, so R24-6's handler comment — which cites
        // telemint running its settlement on `recv_external` as the ecosystem
        // precedent for permissionless-after-a-timeout — counted as an external
        // entry point in THIS contract. That is a false positive of the scan, not
        // a property change: stripping line comments first makes the claim the
        // one the test's name makes. (Block comments are not used in this file.)
        const CODE = REG_SRC.split('\n').map(l => l.replace(/\/\/.*$/, '')).join('\n');
        const grep = (re: RegExp) => (CODE.match(re) ?? []).length;
        const table = [
            ['sigValidUntil (upper bound field)', /sigValidUntil/g],
            ['valid_since / sigValidFrom / notBefore', /validSince|sigValidFrom|notBefore/g],
            ['seqno', /\bseqno\b/gi],
            ['used-signature / nonce dict', /usedSig|spentSig|sigNonce|attNonce/gi],
            ['isSignatureValid call sites', /isSignatureValid\(/g],
            ['accept_message / recv_external / onExternalMessage', /acceptMessage|recv_external|onExternalMessage/g],
        ] as const;
        console.log('\n  construct                                  occurrences in emoji_registrar_v4.tolk (CODE only)');
        for (const [label, re] of table) {
            console.log(`  ${label.padEnd(42)} ${grep(re)}`);
        }
        expect(grep(/validSince|sigValidFrom|notBefore/g)).toBe(0);
        expect(grep(/usedSig|spentSig|sigNonce|attNonce/gi)).toBe(0);
        expect(grep(/acceptMessage|recv_external|onExternalMessage/g)).toBe(0);
        expect(grep(/isSignatureValid\(/g)).toBe(5);   // 4 attestation doors + rotation proof
        // no external entry point anywhere in the tree => accept_message() gating n/a
        for (const f of ['emoji_nft_collection', 'emoji_nft_item', 'emoji_resolver_v2', 'dns_parent']) {
            const t = readFileSync(`contracts/${f}.tolk`, 'utf-8')
                .split('\n').map(l => l.replace(/\/\/.*$/, '')).join('\n');   // R24: code, not prose
            const ext = /onExternalMessage|acceptMessage|isSignatureValid/.test(t);
            console.log(`  contracts/${f}.tolk  external-entry-or-signature: ${ext}`);
            expect(ext).toBe(false);
        }
        console.log('  => the registrar is the ONLY signature verifier in the system, and every');
        console.log('     verification is on an INTERNAL message. accept_message() gating: N/A.');
    });

    // R24-1 INVERTED THE SECOND HALF OF THIS TEST IN PLACE.
    //
    // ORIGINAL CLOSING LINES: "the signature verifies BOTH times. What stops the
    // double-issue is ERR_NAME_TAKEN (405) on the registry, not any signature
    // bookkeeping." That was the finding — the same 64 bytes were spendable by
    // any holder of a matching commitment, and the only thing between a
    // harvested attestation and a stolen name was whether the name happened to
    // be taken already. Since R24-1 the preimage ends with
    // `.storeAddress(boundSender)`, so `b` re-derives a different hash and is
    // refused 402 — and refused EARLIER: the signature check runs before the
    // availability check, so 402 now arrives where 405 used to.
    it('C3 — one attestation, two transactions in the same second (same shard, sequential lt)', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const a = await s.bc.treasury('a');
        const b = await s.bc.treasury('b');
        const h = regNameHash(NAMES.a), content = uriSuffixCell(NAMES.a);
        await commit(s, h, a, 0x1111n);
        await commit(s, h, b, 0x2222n);
        s.bc.now! += 120;
        const t0 = s.bc.now!;
        const until = t0 + 1800;
        const sig = srcSign(s.signer.secretKey, h, 2, content, until, s.registrar, 0n, SRC.PURPOSE.reveal, a.address);

        const r1 = await reveal(s, { who: a, name: NAMES.a, nameHash: h, salt: 0x1111n, emojiCount: 2,
                                     sigValidUntil: until, content, signature: sig });
        const r2 = await reveal(s, { who: b, name: NAMES.a, nameHash: h, salt: 0x2222n, emojiCount: 2,
                                     sigValidUntil: until, content, signature: sig });
        console.log(`\n  bc.now unchanged across both: ${s.bc.now === t0}`);
        console.log(`  tx1 (a) -> ${exitOrRefusal(r1, s.registrar)}    tx2 (b, same second, same sig) -> ${exitOrRefusal(r2, s.registrar)}`);
        console.log(`  owner   -> ${(await regOwner(s.bc, s.registrar, h))?.equals(a.address) ? 'a' : 'b'}`);
        console.log('  => R24-1: the signature verifies ONCE, for the payer it names. `b` is');
        console.log('     refused 402 by the signature itself, before ERR_NAME_TAKEN is reached.');
        expect(exitOrRefusal(r1, s.registrar)).toBe(0);
        // was 405 (the registry happened to stop it); now 402 (the signature does)
        expect(exitOrRefusal(r2, s.registrar)).toBe(402);
        expect((await regOwner(s.bc, s.registrar, h))!.equals(a.address)).toBe(true);
        // ...and the 405 path is still there for the case it was written for: `a`
        // re-spending their OWN signature on the name they already own. (A fresh
        // commitment is needed — the first reveal CONSUMED 0x1111, so replaying
        // that salt would answer 413 NO_COMMITMENT before availability is read.)
        await commit(s, h, a, 0x3333n);
        s.bc.now! += 120;
        const r3 = await reveal(s, { who: a, name: NAMES.a, nameHash: h, salt: 0x3333n, emojiCount: 2,
                                     sigValidUntil: until, content, signature: sig });
        console.log(`  tx3 (a again, own sig, own name) -> ${exitOrRefusal(r3, s.registrar)} (405)`);
        expect(exitOrRefusal(r3, s.registrar)).toBe(405);
    });

    // R24-1 FIXED THIS AND THE TEST IS INVERTED IN PLACE.
    //
    // ORIGINAL TITLE: 'C4 — within-window replay after a FAILED reveal: the
    // signature survives its own transaction'. It measured the scavenger
    // SUCCEEDING (exit 0, owner = SCAVENGER) 1,700 seconds after the victim's
    // 406, and closed with "the ONLY replay defence inside the window is 'the
    // name got taken'". That is the R24-1 finding stated exactly: roughly
    // fifteen refund paths publish the signature without consuming it, and
    // nothing bound who could spend it. The binding makes the harvested bytes
    // useless to anyone but the victim, so the scavenger is refused 402 and the
    // victim can still complete their own purchase afterwards — which is the
    // property that actually matters and is asserted below.
    it('C4 — R24-1 REGRESSION PIN: a signature published by a FAILED reveal is unspendable by anyone else', async () => {
        // The realistic replay. A reveal that is REFUSED still publishes its
        // signature in a public message body, and the name is still available.
        // Before R24-1, anyone holding a matching commitment could spend the same
        // bytes for the rest of the hour.
        const s = await deployStack();
        legacyFees(s.bc);
        const victim = await s.bc.treasury('victim');
        const scav = await s.bc.treasury('scavenger');
        const h = regNameHash(NAMES.a), content = uriSuffixCell(NAMES.a);
        await commit(s, h, victim, 0x1111n);
        await commit(s, h, scav, 0x2222n);
        s.bc.now! += 120;
        const until = s.bc.now! + 1800;
        const sig = srcSign(s.signer.secretKey, h, 2, content, until, s.registrar, 0n, SRC.PURPOSE.reveal, victim.address);

        // the victim underpays by 1 nanoton -> 406, refunded, name still free
        const price = await num(s.bc, s.registrar, 'priceRegister', [2n, 1n]);
        const ops = await num(s.bc, s.registrar, 'registerOpsBudget',
                              [BigInt(Buffer.byteLength(NAMES.a, 'utf8'))]);
        const r1 = await reveal(s, { who: victim, name: NAMES.a, nameHash: h, salt: 0x1111n,
                                     emojiCount: 2, sigValidUntil: until, content, signature: sig,
                                     value: price + ops - 1n });
        console.log(`\n  victim reveal underfunded by 1 nanoton -> ${exitOrRefusal(r1, s.registrar)} (406)`);
        console.log(`  name still available: ${await isAvailable(s.bc, s.registrar, h)}`);
        console.log(`  the signature is now in a landed, public message body.`);

        // 29 minutes later the scavenger spends it
        s.bc.now! += 1700;
        const r2 = await reveal(s, { who: scav, name: NAMES.a, nameHash: h, salt: 0x2222n,
                                     emojiCount: 2, sigValidUntil: until, content, signature: sig });
        console.log(`  +1700s scavenger replays the same 64 bytes -> ${exitOrRefusal(r2, s.registrar)}`);
        console.log(`  owner = ${(await regOwner(s.bc, s.registrar, h))?.equals(scav.address) ? 'SCAVENGER' : 'nobody'}`);
        expect(exitOrRefusal(r1, s.registrar)).toBe(406);
        // was 0 (the scavenger took the name); now 402, and the name is still free
        expect(exitOrRefusal(r2, s.registrar)).toBe(402);
        expect(await isAvailable(s.bc, s.registrar, h)).toBe(true);
        // ...and the victim, who was refused for underfunding, can still buy the
        // name their signature was issued for. The fix costs the honest party
        // nothing, which is the half of the claim that is easy to lose.
        const rV = await reveal(s, { who: victim, name: NAMES.a, nameHash: h, salt: 0x1111n,
                                     emojiCount: 2, sigValidUntil: until, content, signature: sig });
        console.log(`  victim retries, properly funded             -> ${exitOrRefusal(rV, s.registrar)} (0)`);
        expect(exitOrRefusal(rV, s.registrar)).toBe(0);
        expect((await regOwner(s.bc, s.registrar, h))!.equals(victim.address)).toBe(true);

        // ...and one second past the window it stops
        const s2 = await deployStack();
        legacyFees(s2.bc);
        const v2 = await s2.bc.treasury('victim');
        const sc2 = await s2.bc.treasury('scavenger');
        await commit(s2, h, v2, 0x1111n);
        await commit(s2, h, sc2, 0x2222n);
        s2.bc.now! += 120;
        const u2 = s2.bc.now! + 1800;
        const sig2 = srcSign(s2.signer.secretKey, h, 2, content, u2, s2.registrar, 0n, SRC.PURPOSE.reveal, v2.address);
        await reveal(s2, { who: v2, name: NAMES.a, nameHash: h, salt: 0x1111n, emojiCount: 2,
                           sigValidUntil: u2, content, signature: sig2, value: price + ops - 1n });
        s2.bc.now! = u2 + 1;
        const r3 = await reveal(s2, { who: sc2, name: NAMES.a, nameHash: h, salt: 0x2222n,
                                      emojiCount: 2, sigValidUntil: u2, content, signature: sig2 });
        console.log(`  same replay one second past sigValidUntil -> ${exitOrRefusal(r3, s2.registrar)} (425)`);
        // Still 425, not 402: `sigValidUntil` is checked BEFORE the signature, so
        // the expiry keeps its own distinguishable code. Both guards hold.
        expect(exitOrRefusal(r3, s2.registrar)).toBe(425);
        console.log('  => R24-1 removed the within-window exposure entirely; R14B1-16\'s 3600 s');
        console.log('     ceiling is now the second bound rather than the only one.');
    });

    it('C4b — the other within-window replay: cancel a lot and re-list it on the same bytes', async () => {
        // StartAuction binds (name, tier, uri, until, policy, purpose). It does NOT
        // bind startBid, duration or numYears (see B1's logic applied to this door).
        // CancelAuction is legal while the lot holds no bid, so one attestation can
        // list the same name repeatedly on different terms for the whole hour.
        const s = await deployStack();
        legacyFees(s.bc);
        const h = regNameHash(NAMES.a), c = uriSuffixCell(NAMES.a);
        const until = s.bc.now! + 1800;
        const sig = srcSign(s.signer.secretKey, h, 2, c, until, s.registrar, 0n, SRC.PURPOSE.startAuction, s.admin.address);
        const { cancelAuctionBody } = await import('../../../wrappers/EmojiRegistrarV4');
        console.log('\n  attempt  startBid  duration  years  exit   auctionOf(startBid, years)');
        const terms: [bigint, number, number][] = [
            [GRAM('200'), 86400, 1], [GRAM('1000'), 2592000, 5], [GRAM('150'), 21600, 3],
        ];
        for (const [bid, dur, yrs] of terms) {
            const r = await s.admin.send({ to: s.registrar, value: GRAM('2'),
                body: startAuctionBody({ nameHash: h, emojiCount: 2, numYears: yrs,
                    startBid: bid, duration: dur, sigValidUntil: until, name: NAMES.a,
                    content: c, signature: sig }) });
            const a = await s.bc.runGetMethod(s.registrar, 'auctionOf', [{ type: 'int', value: h } as any]);
            a.stackReader.readAddressOpt(); a.stackReader.readBigNumber();
            const start = a.stackReader.readBigNumber(); a.stackReader.readNumber();
            const years = a.stackReader.readNumber();
            console.log(`  same sig ${String(Number(bid) / 1e9).padStart(8)}  ${String(dur).padStart(8)}  ` +
                        `${String(yrs).padStart(5)}  ${String(exitOrRefusal(r, s.registrar)).padStart(4)}   ` +
                        `(${Number(start) / 1e9}, ${years})`);
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
            await s.admin.send({ to: s.registrar, value: GRAM('0.5'), body: cancelAuctionBody(h) });
        }
        console.log('  => the lot TERMS are the admin\'s alone; the attestation only says the name');
        console.log('     and the tier are real. Correct as designed, but it is not a second factor.');
    });

    it('C5 — clock skew: the tolerated band, measured', async () => {
        // signer clock = chain clock + delta. Signer signs `signerNow + W`.
        const W = 1800;
        const deltas = [-3600, -1801, -1800, -1799, 0, 1799, 1800, 1801, 3600];
        console.log(`\n  signer window W = ${W}s (the wrapper default), attestation used immediately`);
        console.log('  signer-clock skew   sigValidUntil-now   result');
        const out: Record<number, number | undefined> = {};
        for (const delta of deltas) {
            const s = await deployStack();
            legacyFees(s.bc);
            const who = await s.bc.treasury('who');
            const h = regNameHash(NAMES.a), content = uriSuffixCell(NAMES.a);
            await commit(s, h, who);
            s.bc.now! += 120;
            const until = s.bc.now! + delta + W;      // what a skewed signer would emit
            const sig = srcSign(s.signer.secretKey, h, 2, content, until, s.registrar, 0n,
                                SRC.PURPOSE.reveal, who.address);
            const r = await reveal(s, { who, name: NAMES.a, nameHash: h, emojiCount: 2,
                                        sigValidUntil: until, content, signature: sig });
            out[delta] = exitOrRefusal(r, s.registrar);
            console.log(`  ${String(delta).padStart(10)}s ${String(delta + W).padStart(19)}s   ${out[delta]}`);
        }
        expect(out[-1800]).toBe(0); expect(out[-1801]).toBe(425);
        expect(out[1800]).toBe(0);  expect(out[1801]).toBe(425);
        console.log(`  => tolerated skew band at W=${W}: [-${W}, +${MAX_SIG_WINDOW - W}] seconds.`);
        console.log('     Both ends fail CLOSED (425), and both report the same code. There is no');
        console.log('     explicit skew allowance — the band is purely a side effect of W.');
    });

    it('C6 — MAX_SIG_WINDOW == COMMIT_MIN_DELAY_CEIL: at the admin ceiling the flow is unsatisfiable', async () => {
        // COMMIT_MIN_DELAY_CEIL is 3600 and MAX_SIG_WINDOW is 3600. A buyer who
        // obtains the attestation at commit time can NEVER reveal with it: the
        // earliest legal reveal is commit+3600, and the widest legal window ends
        // at commit+3600 — the two touch at exactly one second, and `nowTime <
        // committedAt + minDelay` is a strict `<`.
        const s = await deployStack();
        legacyFees(s.bc);
        const who = await s.bc.treasury('who');
        const r0 = await s.admin.send({ to: s.registrar, value: GRAM('0.5'),
            body: setCommitTimingBody(3600, 86400) });
        console.log(`\n  SetCommitTiming(minDelay=3600, maxAge=86400) -> ${exitOrRefusal(r0, s.registrar)}`);
        const h = regNameHash(NAMES.a), content = uriSuffixCell(NAMES.a);
        const tCommit = s.bc.now!;
        await commit(s, h, who);
        // sign at commit time, the widest window the chain will accept
        const until = tCommit + 3600;
        // (unused in the loop below, which re-signs per chain; kept for the log's
        // "sign at commit time" narrative. R24-1: bound to `who`, the committer.)
        const sig = srcSign(s.signer.secretKey, h, 2, content, until, s.registrar, 0n,
                            SRC.PURPOSE.reveal, who.address);
        for (const dt of [3599, 3600, 3601]) {
            const st = await deployStack();
            legacyFees(st.bc);
            const w2 = await st.bc.treasury('who');
            await st.admin.send({ to: st.registrar, value: GRAM('0.5'), body: setCommitTimingBody(3600, 86400) });
            const t0 = st.bc.now!;
            await commit(st, h, w2);
            const u = t0 + 3600;
            const sg = srcSign(st.signer.secretKey, h, 2, content, u, st.registrar, 0n, SRC.PURPOSE.reveal, w2.address);
            st.bc.now! = t0 + dt;
            const r = await reveal(st, { who: w2, name: NAMES.a, nameHash: h, emojiCount: 2,
                                         sigValidUntil: u, content, signature: sg });
            console.log(`  commit@t0, sign@t0 (until t0+3600), reveal@t0+${dt} -> ` +
                        `${exitOrRefusal(r, st.registrar)}  ` +
                        `${dt < 3600 ? '(414 commit too new)' : dt === 3600 ? '(the ONE legal second)' : '(425 expired)'}`);
        }
        console.log('  => an attestation fetched before the commit lands is usable in exactly one');
        console.log('     second at the admin ceiling. Sign at REVEAL time, never at commit time.');
    });
});
