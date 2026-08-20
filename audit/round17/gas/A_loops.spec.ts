// R17-A. LOOP CENSUS — measure the slope of every loop whose bound is not a
// compile-time constant, at the MAINNET gas schedule.
//
// The loops in the registrar are:
//   L1  checkCanonicalName / assertCanonicalName   per name BYTE          (bound MAX_NAME_BYTES=110, R24-3)
//   L2  checkUriSuffix                             per content BYTE       (bound: one cell, 1023 bits)
//   L3  emojiUnitsOf  (get)                        per name BYTE          (NO bound but root cell)
//   L4  checkName second walk (encoded URI)        per name BYTE          (bound 110 via L1)
//   L5  countResolvers                             per RESOLVER           (bound MAX_RESOLVERS=3)
//   L6  partnerCutOf / payPartner / SetPartner     per PARTNER            (bound MAX_PARTNERS=4)
//   L7  escrowAndCount / totalEscrowed             per AUCTION LOT        (UNBOUNDED - admin-created)
//   L8  syncAllResolvers                           per RESOLVER           (bound 3)
//   collection L9  dnsresolve label walk           per label BYTE         (bound by query slice)
//   item       L10 dnsresolve                      none (single lookup)
//
// Everything here is a real transaction or a real get-method call.
import { describe, it, expect } from 'vitest';
import { Address, Cell, beginCell, contractAddress, toNano } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import {
    legacyFees, LEGACY_GAS, NANOTON_PER_GAS, gasAt, gasTotal, phasesAt, treeStats, g, pad, padr,
} from './_g17';
import {
    deployStack, GRAM, REG_CODE, ITEM_CODE, regNameHash, uriSuffixCell, attest,
    exitOrRefusal, registerOps, registerComputePerByte, nameCell,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody, addResolverBody,
    setPartnerBody, withdrawFeesBody, sweepCommitmentBody, startAuctionBody,
    placeBidBody, settleAuctionBody, ATT_PURPOSE, registrarV2StorageCell,
    DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
} from '../../../wrappers/EmojiRegistrarV4';
import {
    bigRegistrarStorage, emptyNames, emptyAuctions, keyAt, addrOf, implant,
    AuctionDict,
} from '../../../tests/_scale';
import { resolverStorageCell } from '../../../wrappers/EmojiResolverV2';
import { announceMinterBody } from '../../../wrappers/EmojiNft';
import { RES_CODE } from '../../../tests/_fixture';

const GAS_LIMIT = 1_000_000;   // config param 21 gas_limit, verified in Z_config
const gramForGas = (gas: number) => BigInt(gas) * NANOTON_PER_GAS;

/** run a get method and return its gas */
async function getGas(bc: Blockchain, a: Address, m: string, args: any[]) {
    const r: any = await bc.runGetMethod(a, m, args);
    return { gas: Number(r.gasUsed ?? 0), exit: r.exitCode, stack: r.stackReader };
}

describe('R17-A loop census, measured at mainnet gas', () => {

    it('A1. L1/L3/L4 — the name byte-walks: gas per byte and the 110-byte worst case', async () => {
        const s = await deployStack({ fund: '200' });
        legacyFees(s.bc);
        // names of increasing byte length, all legal, all count-consistent
        const cases: [string, number][] = [
            ['\u{1F680}\u{1F319}', 2],                                        // 8 B
            ['\u{1F680}'.repeat(7), 7],                                       // 28 B
            ['❤️'.repeat(7), 7],                                    // 42 B
            ['\u{1F1EE}\u{1F1F9}'.repeat(7), 7],                              // 56 B
            ['\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}'.repeat(4), 4],  // 100 B
            // R24-3: MAX_NAME_BYTES is 110, not 111. The old row here was
            // 4 family-ZWJ (100 B) + 1 flag (8 B) + U+2764 (3 B) = 111 B, which
            // `checkName` now answers 451 for — the TEP-81 budget forgot the
            // leading self byte. The worst case that is still ISSUABLE is the
            // same shape without the ❤: 4 family-ZWJ (100 B) + 1 flag (8 B) =
            // 108 B, 5 units. The 111-byte row is kept below as a refusal probe,
            // so the walk's ceiling is still driven, just from the other side.
            ['\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}'.repeat(4) + '\u{1F1EE}\u{1F1F9}', 5],
        ];
        console.log('\nL1/L4  checkName(rawName, count) — the full on-chain name rule as a get method');
        console.log('  ' + padr('name', 16) + pad('rawB', 6) + pad('units', 7) + pad('gas', 10) + pad('nanoton@mainnet', 18) + '  exit');
        const pts: { b: number; gas: number }[] = [];
        for (const [nm, cnt] of cases) {
            const b = Buffer.byteLength(nm, 'utf8');
            const cell = (() => { try { return nameCell(nm); } catch { return null; } })();
            if (!cell) { console.log(`  ${padr(nm.slice(0, 6), 16)}${pad(b, 6)}  <cell build failed>`); continue; }
            const r: any = await s.bc.runGetMethod(s.registrar, 'checkName',
                [{ type: 'cell', cell } as any, { type: 'int', value: BigInt(cnt) } as any]);
            const gas = Number(r.gasUsed ?? 0);
            if (r.exitCode === 0) pts.push({ b, gas });
            console.log(`  ${padr(JSON.stringify(nm).slice(1, 15), 16)}${pad(b, 6)}${pad(cnt, 7)}${pad(gas, 10)}${pad(String(gramForGas(gas)), 18)}  ${r.exitCode}`);
        }
        const lo = pts[0], hi = pts[pts.length - 1];
        const slope = (hi.gas - lo.gas) / (hi.b - lo.b);
        console.log(`  slope ${slope.toFixed(1)} gas/byte; intercept ~${(lo.gas - slope * lo.b).toFixed(0)}`);
        console.log(`  worst legal (108 B) measured: ${hi.gas} gas = ${g(gramForGas(hi.gas))} GRAM at 400 nanoton/gas`);
        console.log(`  vs gas_limit ${GAS_LIMIT}: ${(hi.gas / GAS_LIMIT * 100).toFixed(2)}% of the hard ceiling`);
        // R24-3, driven rather than asserted: one byte over the cap and the walk
        // does not run at all — the length bound is checked before the byte walk,
        // which is what keeps the worst case above a real worst case.
        {
            const over = '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}'.repeat(4)
                       + '\u{1F1EE}\u{1F1F9}' + '❤';
            expect(Buffer.byteLength(over, 'utf8')).toBe(111);
            // `checkName` THROWS on this one rather than returning a code, so
            // the exit is read off the sandbox error the same way the getter's
            // other refusals are.
            let code = 0;
            try {
                const ro: any = await s.bc.runGetMethod(s.registrar, 'checkName',
                    [{ type: 'cell', cell: nameCell(over) } as any, { type: 'int', value: 6n } as any]);
                code = ro.exitCode === 0 ? ro.stackReader.readNumber() : ro.exitCode;
            } catch (e: any) {
                code = Number(/exit_code:\s*(-?\d+)/.exec(e.message)?.[1] ?? -1);
            }
            console.log(`  111 B (one over MAX_NAME_BYTES): ${code}`);
            expect(code, 'R24-3: 111 bytes is 451 ERR_NAME_TOO_LONG, not walked').toBe(451);
        }

        // L3: emojiUnitsOf is the same walk with NO length bound of its own. The
        // only bound is the root cell (1023 bits = 127 bytes). Push it there.
        console.log('\nL3  emojiUnitsOf(rawName) — segmenter get method, bounded only by the cell');
        for (const nBytes of [8, 110, 124, 127]) {
            // 127 bytes of pure continuers is not valid UTF-8; use single-byte
            // codepoints (namespace floor is NOT applied by this getter).
            const buf = Buffer.alloc(nBytes, 0x30);
            const cell = beginCell().storeBuffer(buf).endCell();
            const r: any = await s.bc.runGetMethod(s.registrar, 'emojiUnitsOf', [{ type: 'cell', cell } as any]);
            console.log(`  ${pad(nBytes, 5)} B (ASCII '0'): gas ${pad(Number(r.gasUsed ?? 0), 8)} exit ${r.exitCode} units ${r.exitCode === 0 ? r.stackReader.readBigNumber() : '-'}`);
        }
        // and a cell with REFS — bitsHash/beginParse only see the root, so refs are
        // free-riding data. Does anything walk them?
        const deep = (() => {
            let c = beginCell().endCell();
            for (let i = 0; i < 200; i++) c = beginCell().storeBuffer(Buffer.alloc(127, 0x30)).storeRef(c).endCell();
            return c;
        })();
        const rd: any = await s.bc.runGetMethod(s.registrar, 'emojiUnitsOf', [{ type: 'cell', cell: deep } as any]);
        console.log(`  200-deep ref chain, 127B root: gas ${Number(rd.gasUsed ?? 0)} exit ${rd.exitCode}  (refs NOT walked => O(root) only)`);
    });

    it('A2. L1 in a real Reveal — marginal gas per name byte vs the per-byte allowance', async () => {
        const s = await deployStack({ fund: '200' });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const rows: { b: number; gas: number; fee: bigint }[] = [];
        console.log('\nL1 in Reveal — registrar compute gas by NAME LENGTH (collection wired, 0 resolvers)');
        console.log('  ' + pad('rawB', 6) + pad('reg gas', 10) + pad('tree gas', 10) + pad('gas GRAM', 14) + pad('opsBudget', 14) + '  exit');
        const cases: [string, number][] = [
            ['\u{1F680}\u{1F319}', 2],
            ['\u{1F680}'.repeat(7), 7],
            ['\u{1F1EE}\u{1F1F9}'.repeat(7), 7],
            ['\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}'.repeat(4), 4],
        ];
        for (const [nm, cnt] of cases) {
            const buyer = await s.bc.treasury('b' + nm.length + cnt);
            const h = regNameHash(nm), content = uriSuffixCell(nm), salt = BigInt(nm.length) * 7919n + 3n;
            await buyer.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
            s.bc.now! += 120;
            const ops = await registerOps(s.bc, s.registrar, nm);
            const r = await buyer.send({ to: s.registrar, value: GRAM('150'),
                body: revealBody({ nameHash: h, salt, emojiCount: cnt, numYears: 1, newOwner: buyer.address, name: nm, content,
                    signature: attest(h, cnt, content, s.signer.secretKey, undefined, s.registrar, buyer.address) }) });
            const b = Buffer.byteLength(nm, 'utf8');
            const gas = gasAt(r, s.registrar);
            rows.push({ b, gas, fee: ops });
            console.log(`  ${pad(b, 6)}${pad(gas, 10)}${pad(gasTotal(r), 10)}${pad(g(gramForGas(gas)), 14)}${pad(g(ops), 14)}  ${exitOrRefusal(r, s.registrar)}`);
        }
        const lo = rows[0], hi = rows[rows.length - 1];
        const slope = (hi.gas - lo.gas) / (hi.b - lo.b);
        // R23b: priced from the row this spec installs, and the allowance is ASKED
        // OF THE CHAIN. Both were literals — `* 400` for the price and a typed
        // "0.002000000" for the allowance — and the second went stale the moment
        // R23 took REGISTER_COMPUTE_PER_BYTE to 0.003, leaving this line printing
        // a ratio against a number the contract no longer holds.
        const marginal = LEGACY_GAS(BigInt(Math.round(slope)));
        const allowance = await registerComputePerByte(s.bc, s.registrar);
        console.log(`  marginal ${slope.toFixed(1)} gas/byte = ${g(marginal)} GRAM/byte`);
        console.log(`  REGISTER_COMPUTE_PER_BYTE allowance = ${g(allowance)} GRAM/byte`
                  + `  -> ratio ${(Number(allowance) / Number(marginal)).toFixed(3)}x`);
        console.log(`  extrapolated registrar gas at 110 B: ${(lo.gas + slope * (110 - lo.b)).toFixed(0)}`);
    });

    it('A3. L5/L8 — resolver fan-out: gas and action count vs resolver set size', async () => {
        const s = await deployStack({ fund: '500' });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        console.log('\nL5/L8  resolvers added one at a time; each one is a countResolvers step + a fan-out send');
        console.log('  ' + pad('resolvers', 10) + pad('reveal gas', 12) + pad('actions', 9) + pad('opsBudget', 14) + pad('AddResolver gas', 17) + '  exit');
        for (let n = 0; n <= 4; n++) {
            if (n > 0) {
                const rdata = resolverStorageCell({ admin: s.admin.address, registrar: s.registrar });
                // distinct resolver addresses: vary the storage so the address moves
                const rd = beginCell().storeSlice(rdata.beginParse()).storeUint(n, 8).endCell();
                const ra = contractAddress(0, { code: RES_CODE(), data: rd });
                const ar = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(ra) });
                const ex = exitOrRefusal(ar, s.registrar);
                if (ex !== 0) { console.log(`  ${pad(n, 10)} AddResolver REFUSED exit ${ex} (MAX_RESOLVERS)`); continue; }
            }
            const nm = '\u{1F3A8}\u{1F3AD}' + String.fromCodePoint(0x1F340 + n);
            const buyer = await s.bc.treasury('r' + n);
            const h = regNameHash(nm), content = uriSuffixCell(nm), salt = BigInt(n) * 131n + 5n;
            await buyer.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
            s.bc.now! += 120;
            const ops = await registerOps(s.bc, s.registrar, nm);
            const r = await buyer.send({ to: s.registrar, value: GRAM('150'),
                body: revealBody({ nameHash: h, salt, emojiCount: 3, numYears: 1, newOwner: buyer.address, name: nm, content,
                    signature: attest(h, 3, content, s.signer.secretKey, undefined, s.registrar, buyer.address) }) });
            const ph = phasesAt(r, s.registrar);
            console.log(`  ${pad(n, 10)}${pad(gasAt(r, s.registrar), 12)}${pad(ph?.totalActions ?? '-', 9)}${pad(g(ops), 14)}${pad('-', 17)}  ${exitOrRefusal(r, s.registrar)}`);
        }
    });

    it('A4. L6 — partners: gas per partner on SetPartner, Reveal and RenewName', async () => {
        const s = await deployStack({ fund: '500' });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        console.log('\nL6  partners (MAX_PARTNERS=4, combined bps ceiling 3000)');
        console.log('  ' + pad('partners', 9) + pad('SetPartner gas', 16) + pad('reveal gas', 12) + pad('actions', 9) + '  exit');
        for (let n = 0; n <= 5; n++) {
            let spGas = 0, spExit: any = '-';
            if (n > 0) {
                const p = addrOf(5000 + n);
                const r0 = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(p, 700) });
                spGas = gasAt(r0, s.registrar); spExit = exitOrRefusal(r0, s.registrar);
                if (spExit !== 0) { console.log(`  ${pad(n, 9)}${pad(spGas, 16)} SetPartner REFUSED exit ${spExit}`); continue; }
            }
            const nm = '\u{1F984}' + String.fromCodePoint(0x1F350 + n);
            const buyer = await s.bc.treasury('p' + n);
            const h = regNameHash(nm), content = uriSuffixCell(nm), salt = BigInt(n) * 977n + 11n;
            await buyer.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
            s.bc.now! += 120;
            const r = await buyer.send({ to: s.registrar, value: GRAM('150'),
                body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address, name: nm, content,
                    signature: attest(h, 2, content, s.signer.secretKey, undefined, s.registrar, buyer.address) }) });
            const ph = phasesAt(r, s.registrar);
            console.log(`  ${pad(n, 9)}${pad(spGas, 16)}${pad(gasAt(r, s.registrar), 12)}${pad(ph?.totalActions ?? '-', 9)}  ${exitOrRefusal(r, s.registrar)}`);
        }
    });

    it('A5. L7 — the auctions walk: WithdrawFees / SweepCommitment / freeBalance() vs live lots', async () => {
        // Implant a registrar holding N live auction lots and drive the three
        // callers of escrowAndCount. This is R11-2's "~887" claim.
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        legacyFees(bc);
        const admin = await bc.treasury('admin');
        const kp = keyPairFromSeed(Buffer.alloc(32, 7));
        const cfg0 = registrarV2StorageCell({
            admin: admin.address,
            config: { feeDestination: admin.address, signerPublicKey: kp.publicKey, nftCollection: null,
                prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
                commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [] },
            resolvers: [],
        });
        const cfgRef = cfg0.refs[0];
        const content = uriSuffixCell('\u{1F680}');

        console.log('\nL7  escrowAndCount() walk — one pass over EVERY auction lot');
        console.log('  ' + pad('lots', 7) + pad('WithdrawFees gas', 18) + pad('exit', 6)
                  + pad('Sweep gas', 12) + pad('exit', 6) + pad('freeBalance() gas', 19) + pad('exit', 6));
        const results: { n: number; wGas: number; wExit: any; sGas: number; sExit: any; gGas: number; gExit: any }[] = [];
        for (const n of [0, 100, 400, 700, 800, 900, 1000, 1200]) {
            const auctions = emptyAuctions();
            for (let i = 0; i < n; i++) {
                auctions.set(keyAt(1_000_000 + i), {
                    // R24-6: `listedAt` is the struct's FIRST field now.
                    listedAt: 1800000000, highBidder: addrOf(i % 501), highBid: 150_000_000_000n, startBid: 150_000_000_000n,
                    duration: 86400, endsAt: 1800100000, numYears: 1, emojiCount: 1,
                    content, label: content,   // R20-7  (R24-7 removed policyHash)
                });
            }
            const commitments = (() => {
                const d = emptyNames();  // placeholder; we build the aux dict separately below
                return undefined;
            })();
            const data = bigRegistrarStorage({ admin: admin.address, config: cfgRef, names: emptyNames(), auctions, totalNames: 0 });
            const addr = contractAddress(0, { code: REG_CODE(), data });
            await implant(bc, addr, REG_CODE(), data, GRAM('300000'));

            const w = await admin.send({ to: addr, value: GRAM('1'), body: withdrawFeesBody(1n, admin.address) });
            const wPh = phasesAt(w, addr);
            const sw = await admin.send({ to: addr, value: GRAM('1'), body: sweepCommitmentBody(12345n) });
            const swPh = phasesAt(sw, addr);
            let gGas = 0, gExit: any = '-';
            try { const r: any = await bc.runGetMethod(addr, 'freeBalance', []); gGas = Number(r.gasUsed ?? 0); gExit = r.exitCode; }
            catch (e: any) { gExit = 'THROW ' + (e?.message ?? e); }
            results.push({ n, wGas: wPh?.gasUsed ?? 0, wExit: wPh?.exit, sGas: swPh?.gasUsed ?? 0, sExit: swPh?.exit, gGas, gExit });
            console.log(`  ${pad(n, 7)}${pad(wPh?.gasUsed ?? 0, 18)}${pad(wPh?.exit, 6)}${pad(swPh?.gasUsed ?? 0, 12)}${pad(swPh?.exit, 6)}${pad(gGas, 19)}${pad(gExit, 6)}`);
        }
        const a = results.find(r => r.n === 100)!, b = results.find(r => r.n === 700)!;
        const slope = (b.wGas - a.wGas) / (b.n - a.n);
        const intercept = a.wGas - slope * a.n;
        console.log(`  WithdrawFees slope ${slope.toFixed(1)} gas/lot, intercept ${intercept.toFixed(0)}`);
        console.log(`  -> gas_limit ${GAS_LIMIT} reached at ~${Math.floor((GAS_LIMIT - intercept) / slope)} lots`);
        console.log(`  -> at 1 GRAM of message value (2,500,000 gas at mainnet price) the cap is the 1M global limit`);
    });

    it('A6. L7 — how much VALUE does WithdrawFees need at N lots, and is 1 GRAM enough?', async () => {
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        legacyFees(bc);
        const admin = await bc.treasury('admin', { balance: GRAM('1000000') });
        const kp = keyPairFromSeed(Buffer.alloc(32, 7));
        const cfg0 = registrarV2StorageCell({
            admin: admin.address,
            config: { feeDestination: admin.address, signerPublicKey: kp.publicKey, nftCollection: null,
                prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
                commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [] },
            resolvers: [],
        });
        const cfgRef = cfg0.refs[0];
        const content = uriSuffixCell('\u{1F680}');
        console.log('\nL7b  binary search for the exact lot count at which WithdrawFees stops completing');
        let lastOk = 0, firstFail = -1;
        for (const n of [800, 850, 875, 887, 900, 950, 1000, 1100]) {
            const auctions = emptyAuctions();
            for (let i = 0; i < n; i++) {
                auctions.set(keyAt(1_000_000 + i), {
                    // R24-6: `listedAt` is the struct's FIRST field now.
                    listedAt: 1800000000, highBidder: addrOf(i % 501), highBid: 150_000_000_000n, startBid: 150_000_000_000n,
                    duration: 86400, endsAt: 1800100000, numYears: 1, emojiCount: 1, content, label: content,   // R20-7
                });
            }
            const data = bigRegistrarStorage({ admin: admin.address, config: cfgRef, names: emptyNames(), auctions, totalNames: 0 });
            const addr = contractAddress(0, { code: REG_CODE(), data });
            await implant(bc, addr, REG_CODE(), data, GRAM('300000'));
            const w = await admin.send({ to: addr, value: GRAM('10'), body: withdrawFeesBody(1n, admin.address) });
            const ph = phasesAt(w, addr);
            const ok = ph?.exit === 0;
            if (ok) lastOk = n; else if (firstFail < 0) firstFail = n;
            console.log(`  lots ${pad(n, 5)}: exit ${pad(ph?.exit, 5)} gas ${pad(ph?.gasUsed, 9)} (limit ${ph?.gasLimit}) aborted=${ph?.aborted}`);
        }
        console.log(`  => last completing lot count seen: ${lastOk}; first failure at ${firstFail}`);
    });
});
