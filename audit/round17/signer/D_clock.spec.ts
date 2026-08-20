// R17-SIGNER D. R16-12 — the module-global attestation clock, re-measured.
//
// The claim under test: `signAttestationV2` writes a module-global
// `_lastAttested`, and every body builder defaults `sigValidUntil` to
// `attestedSigValidUntil()` = that global. Sign A, sign B, build A's body -> A
// ships B's window.
//
// Two things wave-1/R16 did not separate and this does:
//   (1) the defect is NOT about the clock. It fires with a FROZEN clock the
//       moment two signatures use different explicit windows.
//   (2) the stale-global case (`build a body with no fresh signature`) is a
//       different failure with a different exit code.
// Then: which SHIPPED code paths actually reach it.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { Cell } from '@ton/core';
import {
    deployStack, GRAM, legacyFees, srcSign, srcAttestationHash, SRC,
    regNameHash, uriSuffixCell, commit, reveal, num, exitOrRefusal, isAvailable,
    NAMES, signAttestationV2, attestedSigValidUntil, defaultSigValidUntil,
    setAttestationClock, attestationNow, SIG_WINDOW_DEFAULT, registerOps,
} from './_sg';
import { revealBody, adminImportBody } from '../../../wrappers/EmojiRegistrarV4';

// R24-1: every signature below binds `s.admin` as the payer. This file is about
// the wrapper's module-global `_lastAttested`, not about who spends — so the
// binding is held CONSTANT across every row and the only variable stays the
// window. (D3's AdminImport batch really is admin-sent, so it is also correct.)
describe('R17-SIGNER D — the module-global attestation window', () => {
    it('D1 — CONFIRMED, and it does not need a moving clock: two explicit windows, frozen bc.now', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const t0 = s.bc.now!;
        const hA = regNameHash(NAMES.a), cA = uriSuffixCell(NAMES.a);
        const hB = regNameHash(NAMES.b), cB = uriSuffixCell(NAMES.b);

        // a signer that gives A a 10-minute window and B a 20-minute one — a
        // completely ordinary policy (different tiers, different risk).
        const untilA = t0 + 600, untilB = t0 + 1200;
        signAttestationV2(hA, 2, cA, s.signer.secretKey, untilA, s.registrar, s.admin.address, 0n, SRC.PURPOSE.reveal);
        const globalAfterA = attestedSigValidUntil();
        const sigB = signAttestationV2(hB, 2, cB, s.signer.secretKey, untilB, s.registrar, s.admin.address, 0n, SRC.PURPOSE.reveal);
        const globalAfterB = attestedSigValidUntil();
        console.log(`\n  bc.now frozen at ${t0}`);
        console.log(`  sign A (until ${untilA}) -> _lastAttested = ${globalAfterA}`);
        console.log(`  sign B (until ${untilB}) -> _lastAttested = ${globalAfterB}`);
        const bodyA = revealBody({ nameHash: hA, salt: 1n, emojiCount: 2, numYears: 1,
            newOwner: s.admin.address, name: NAMES.a, content: cA,
            signature: signAttestationV2(hA, 2, cA, s.signer.secretKey, untilA, s.registrar, s.admin.address, 0n,
                                         SRC.PURPOSE.reveal) });
        // re-do the interleave properly: sign A, sign B, THEN build A's body
        signAttestationV2(hA, 2, cA, s.signer.secretKey, untilA, s.registrar, s.admin.address, 0n, SRC.PURPOSE.reveal);
        const sA = signAttestationV2(hA, 2, cA, s.signer.secretKey, untilA, s.registrar, s.admin.address, 0n, SRC.PURPOSE.reveal);
        signAttestationV2(hB, 2, cB, s.signer.secretKey, untilB, s.registrar, s.admin.address, 0n, SRC.PURPOSE.reveal);
        const interleaved = revealBody({ nameHash: hA, salt: 1n, emojiCount: 2, numYears: 1,
            newOwner: s.admin.address, name: NAMES.a, content: cA, signature: sA });
        const sl = interleaved.beginParse();
        sl.loadUint(32); sl.loadUint(64); sl.loadUintBig(256); sl.loadUintBig(256);
        sl.loadUint(16); sl.loadUint(16);
        const shipped = sl.loadUint(64);
        console.log(`  A's body (built after B was signed) ships sigValidUntil = ${shipped}`);
        console.log(`  A's signature covers                 sigValidUntil = ${untilA}`);
        console.log(`  mismatch: ${shipped !== untilA}  (${shipped - untilA}s of B's window)`);
        expect(shipped).toBe(untilB);
        expect(shipped).not.toBe(untilA);

        // and the chain refuses it
        const buyer = await s.bc.treasury('buyer');
        await commit(s, hA, buyer, 1n);
        s.bc.now! += 120;
        const r = await buyer.send({ to: s.registrar,
            value: await num(s.bc, s.registrar, 'priceRegister', [2n, 1n])
                 + await registerOps(s.bc, s.registrar, NAMES.a) + GRAM('1'),
            body: interleaved });
        console.log(`  chain verdict: ${exitOrRefusal(r, s.registrar)} (402 ERR_BAD_SIGNATURE)`);
        expect(exitOrRefusal(r, s.registrar)).toBe(402);
    });

    it('D2 — the clock form R16 measured: sign A, tick, sign B, build A', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        setAttestationClock(s.bc);
        const hA = regNameHash(NAMES.a), cA = uriSuffixCell(NAMES.a);
        const hB = regNameHash(NAMES.b), cB = uriSuffixCell(NAMES.b);
        console.log('\n  tick  A.until  B.until  A-body ships  matches A?');
        for (const tick of [0, 1, 5, 60]) {
            const t0 = s.bc.now!;
            const sA = signAttestationV2(hA, 2, cA, s.signer.secretKey, undefined as any,
                                         s.registrar, s.admin.address, 0n, SRC.PURPOSE.reveal);
            const uA = attestedSigValidUntil();
            s.bc.now = t0 + tick;                             // the clock moves
            signAttestationV2(hB, 2, cB, s.signer.secretKey, undefined as any,
                              s.registrar, s.admin.address, 0n, SRC.PURPOSE.reveal);
            const uB = attestedSigValidUntil();
            const body = revealBody({ nameHash: hA, salt: 1n, emojiCount: 2, numYears: 1,
                newOwner: s.admin.address, name: NAMES.a, content: cA, signature: sA });
            const sl = body.beginParse();
            sl.loadUint(32); sl.loadUint(64); sl.loadUintBig(256); sl.loadUintBig(256);
            sl.loadUint(16); sl.loadUint(16);
            const shipped = sl.loadUint(64);
            console.log(`  ${String(tick).padStart(4)}  ${uA}  ${uB}  ${String(shipped).padStart(12)}  ${shipped === uA}`);
            expect(shipped).toBe(uB);
            if (tick > 0) expect(shipped).not.toBe(uA);
        }
        console.log('  frozen clock (tick 0) hides it exactly as R16 said — the two windows coincide.');
    });

    it('D3 — the batch shape: MIGRATION_RUNBOOK phase C, sign N then send N', async () => {
        // "For each name in the snapshot, send AdminImport ... Batch these."
        // A batching driver that signs the sub-batch and then builds the bodies
        // gets ONE usable body: the last one signed.
        const s = await deployStack();
        legacyFees(s.bc);
        setAttestationClock(s.bc);
        const names = [NAMES.a, NAMES.b, NAMES.c, NAMES.d, NAMES.e];
        const owner = (await s.bc.treasury('migrant')).address;

        // phase 1: sign the batch (each name gets its own window, one second apart —
        // a real signer signing 5 requests takes more than 0 seconds)
        const signed = names.map((n, i) => {
            s.bc.now = s.bc.now! + 1;
            const h = regNameHash(n), c = uriSuffixCell(n);
            const sig = signAttestationV2(h, 2, c, s.signer.secretKey, undefined as any,
                                          s.registrar, s.admin.address, 0n, SRC.PURPOSE.adminImport);
            return { n, h, c, sig, until: attestedSigValidUntil() };
        });
        // phase 2: build + send the bodies, sigValidUntil omitted (the wrapper's
        // documented default)
        console.log('\n  name        signed-until  body ships  exit');
        const codes: number[] = [];
        for (const x of signed) {
            const body = adminImportBody({ nameHash: x.h, emojiCount: 2,
                expiresAt: s.bc.now! + 86400 * 300, owner, name: x.n, content: x.c,
                signature: x.sig });
            const sl = body.beginParse();
            sl.loadUint(32); sl.loadUint(64); sl.loadUintBig(256); sl.loadUint(16);
            sl.loadUint(32); sl.loadBit(); sl.loadBit(); sl.loadUint(32);
            const shipped = sl.loadUint(64);
            const r = await s.admin.send({ to: s.registrar, value: GRAM('3'), body });
            const code = exitOrRefusal(r, s.registrar)!;
            codes.push(code);
            console.log(`  ${x.n.padEnd(10)}  ${x.until}    ${shipped}  ${code}`);
        }
        const ok = codes.filter(c => c === 0).length;
        console.log(`  ${ok}/${codes.length} imports landed. The rest are 402 ERR_BAD_SIGNATURE.`);
        expect(ok).toBe(1);
        console.log('  Sign-then-send loses the whole batch but the last entry. It is LOUD (402),');
        console.log('  it costs the admin the gas, and MIGRATION_RUNBOOK step 10 would catch it.');
    });

    it('D4 — the stale-global case: a body built with no fresh signature at all', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        setAttestationClock(s.bc);
        const h = regNameHash(NAMES.a), c = uriSuffixCell(NAMES.a);
        const sig = signAttestationV2(h, 2, c, s.signer.secretKey, undefined as any,
                                      s.registrar, s.admin.address, 0n, SRC.PURPOSE.reveal);
        const signedUntil = attestedSigValidUntil();
        s.bc.now = s.bc.now! + 7200;      // two hours pass; nothing re-signs
        const stale = attestedSigValidUntil();
        const fresh = defaultSigValidUntil();
        console.log(`\n  signed at t, until          = ${signedUntil}`);
        console.log(`  two hours later, the global = ${stale}   (unchanged: it is never invalidated)`);
        console.log(`  defaultSigValidUntil() now  = ${fresh}`);
        expect(stale).toBe(signedUntil);
        console.log('  a body builder reading the global would ship an expired window -> 425,');
        console.log('  which is a DIFFERENT code from the interleave case (402). Both are the');
        console.log('  same defect: a value that is neither an argument nor a return value.');
    });

    it('D5 — reachability: which shipped code actually calls the defaulted path?', () => {
        const roots = ['scripts', 'wrappers', 'integration', 'tools'];
        const BODY = /\b(revealBody|startAuctionBody|adminMintBody|adminImportBody)\s*\(/;
        const SIGN = /\b(signAttestationV2|attest)\s*\(/;
        console.log('\n  file                                   body-calls  omit sigValidUntil  >1 sign before a body  RISK');
        let risky = 0, total = 0;
        for (const root of roots) {
            let files: string[] = [];
            try { files = readdirSync(root).filter(f => /\.(ts|mjs|js)$/.test(f)); } catch { continue; }
            for (const f of files) {
                const src = readFileSync(`${root}/${f}`, 'utf-8');
                if (!BODY.test(src)) continue;
                total++;
                // split into body-builder call sites and inspect each argument object
                const lines = src.split('\n');
                let bodyCalls = 0, omits = 0, interleave = 0;
                for (let i = 0; i < lines.length; i++) {
                    if (!BODY.test(lines[i])) continue;
                    bodyCalls++;
                    // the argument object: from this line to the next line whose
                    // indentation returns to the call's, capped at 20 lines
                    const chunk = lines.slice(i, Math.min(i + 20, lines.length)).join('\n');
                    const arg = chunk.slice(0, chunk.indexOf('}) ') + 2 || chunk.length);
                    const hasUntil = /sigValidUntil\s*:/.test(arg);
                    if (!hasUntil) {
                        omits++;
                        // how many signAttestationV2 calls appear between the last
                        // body build and this one?
                        const before = lines.slice(Math.max(0, i - 25), i).join('\n');
                        const n = (before.match(new RegExp(SIGN.source, 'g')) ?? []).length
                                + (arg.match(new RegExp(SIGN.source, 'g')) ?? []).length;
                        if (n > 1) interleave++;
                    }
                }
                const risk = interleave > 0 ? 'INTERLEAVE' : omits > 0 ? 'omits-default' : 'explicit';
                if (interleave > 0) risky++;
                console.log(`  ${(root + '/' + f).padEnd(38)} ${String(bodyCalls).padStart(10)}  ` +
                            `${String(omits).padStart(18)}  ${String(interleave).padStart(21)}  ${risk}`);
            }
        }
        console.log(`\n  files building message bodies: ${total};  with an interleaved-sign pattern: ${risky}`);
        // the migration path itself: is there ANY shipped driver for phase C?
        const anyImport = roots.flatMap(r => {
            try { return readdirSync(r).map(f => `${r}/${f}`); } catch { return []; }
        }).filter(p => /\.(ts|mjs|js)$/.test(p))
          .filter(p => p !== 'wrappers/EmojiRegistrarV4.ts')   // the definition site
          .filter(p => readFileSync(p, 'utf-8').includes('adminImportBody'));
        console.log(`  shipped files that call adminImportBody at all: ${anyImport.length ? anyImport.join(', ') : 'NONE'}`);
        console.log('  => MIGRATION_RUNBOOK phase C ("batch these") has no shipped driver. The bulk');
        console.log('     signing it describes is a procedure the operator writes fresh — against a');
        console.log('     wrapper whose default window comes from an undocumented module-global.');
        expect(anyImport.length).toBe(0);
    });
});
