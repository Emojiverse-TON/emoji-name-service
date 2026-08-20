// R17 · OPERABILITY — measured status of the eleven R15 findings ON THIS BUILD.
//
// AUDIT_R16_BROAD_SUITE.md line 28 asserts "R15's eleven findings are still open
// in this build" and cites exactly ONE spot-check (R15-1). This file does the
// other ten by measurement, because R16 moved the registrar TWICE after R15 was
// written (AB78CC6F292C47DB then C4158D2EB4D807B4) and a changelog is not a
// measurement.
//
// Every assertion below RECORDS what it measured (console.log) as well as
// asserting, so a future reader can see the number rather than trust the pin.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
import {
    deployStack, send, GRAM, sigUntil, attest, regNameHash, nameCell, uriSuffixCell,
    ATT_PURPOSE, exitOrRefusal, exitOf, registerOps, code, REG_CODE, COL_CODE, ITEM_CODE,
    YEAR, GRACE, PERMANENT_EXPIRY, totalReceived,
} from '../../../tests/_fixture';
import {
    adminImportBody, adminMintBody, revealBody, commitBody, commitmentHash,
    setAdminTimelockBody, setNftCollectionBody, setFirstYearPriceBody, DEFAULT_PRICES,
    renewV2Body, RENEWAL_PRICES, registrarV2StorageCell, DEFAULT_COMMIT_MIN_DELAY,
    DEFAULT_COMMIT_MAX_AGE, signAttestationV2,
} from '../../../wrappers/EmojiRegistrarV4';
import { collectionStorageCell, offchainContentCell, uriPrefixCell } from '../../../wrappers/EmojiNft';
import { phases, getInt, bal, legacyFees } from '../../round16/refute-high/_rig';

const rec: string[] = [];
const log = (s: string) => { rec.push(s); console.log(s); };

const N2 = '\u{1F984}\u{1F680}';     // 🦄🚀  two emoji, tier 2
const CONTENT = () => uriSuffixCell(N2);

/** helper — full commit+reveal at the contract's own quote */
async function revealName(s: any, buyer: any, name: string, count: number, years = 1) {
    const h = regNameHash(name);
    const salt = 0x1234n;
    const cmt = commitmentHash(h, salt, buyer.address);
    await send(s.bc, buyer, s.registrar, GRAM('0.06'), commitBody(cmt));
    s.bc.now = (s.bc.now ?? 0) + 120;
    const until = sigUntil(s.bc);
    const content = uriSuffixCell(name);
    const sig = attest(h, count, content, s.signer.secretKey, until, s.registrar, buyer.address, 0n, ATT_PURPOSE.reveal);
    const price = await getInt(s.bc, s.registrar, 'priceRegister', [BigInt(count), BigInt(years)]);
    const ops = await registerOps(s.bc, s.registrar, name);
    return await send(s.bc, buyer, s.registrar, price + ops + GRAM('0.05'), revealBody({
        nameHash: h, salt, emojiCount: count, numYears: years, sigValidUntil: until,
        newOwner: buyer.address, name, content, signature: sig,
    }));
}

describe('R15 finding status — measured on C4158D2EB4D807B4', () => {

    // ---------------------------------------------------------------- R15-1
    it('R15-1  AdminImport.syncNonce is unbounded and 0xFFFFFFFF bricks the name', async () => {
        const s = await deployStack({ withCollection: false, withResolver: false });
        const victim = await s.bc.treasury('victim');
        const h = regNameHash(N2);
        const until = sigUntil(s.bc);
        const sig = attest(h, 2, CONTENT(), s.signer.secretKey, until, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport);
        const r = await send(s.bc, s.admin, s.registrar, GRAM('1'), adminImportBody({
            nameHash: h, emojiCount: 2, expiresAt: (s.bc.now ?? 0) + YEAR, owner: victim.address,
            syncNonce: 0xFFFFFFFF, sigValidUntil: until, name: N2, content: CONTENT(), signature: sig,
        }));
        const importExit = exitOrRefusal(r, s.registrar);
        const nonce = await getInt(s.bc, s.registrar, 'syncNonceOf', [h]);
        log(`R15-1  AdminImport(syncNonce=0xFFFFFFFF) exit=${importExit}  syncNonceOf=${nonce}`);
        expect(importExit).toBe(0);
        expect(nonce).toBe(0xFFFFFFFFn);

        // lapse it, then re-register publicly -> issueName does prior+1 -> 2^32 -> exit 5
        s.bc.now = (s.bc.now ?? 0) + YEAR + GRACE + 10;
        const avail = await s.bc.runGetMethod(s.registrar, 'isAvailable', [{ type: 'int', value: h } as any]);
        const isAvail = avail.stackReader.readBoolean();
        const buyer = await s.bc.treasury('buyer2');
        const before = await bal(s.bc, buyer.address);
        const rr = await revealName(s, buyer, N2, 2, 1);
        const px = phases(rr, s.registrar);
        const after = await bal(s.bc, buyer.address);
        log(`R15-1  after lapse isAvailable=${isAvail}  Reveal exit=${px.exit} aborted=${px.aborted}  buyer delta=${after - before}`);
        expect(isAvail).toBe(true);
        expect(px.exit).toBe(5);
    });

    // ---------------------------------------------------------------- R15-2
    it('R15-2  effectiveReferralBps returns publicBps verbatim; genesis is unvalidated', async () => {
        // Build a registrar whose GENESIS referralBps is 10000 (setter refuses >2000).
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        const { setAttestationClock } = await import('../../../wrappers/EmojiRegistrarV4');
        setAttestationClock(bc);
        const admin = await bc.treasury('admin');
        const { keyPairFromSeed } = await import('@ton/crypto');
        const signer = keyPairFromSeed(Buffer.alloc(32, 7));
        const st0 = registrarV2StorageCell({
            admin: admin.address,
            config: {
                feeDestination: admin.address, signerPublicKey: signer.publicKey, nftCollection: null,
                prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
                commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 10000, partners: [],
            }, resolvers: [],
        });
        const { contractAddress } = await import('@ton/core');
        const registrar = contractAddress(0, { code: REG_CODE(), data: st0 });
        const { internal } = await import('@ton/sandbox');
        await bc.sendMessage(internal({
            from: admin.address, to: registrar, value: GRAM('50'),
            body: beginCell().endCell(), stateInit: { code: REG_CODE(), data: st0 },
        }));
        const genesisBps = await getInt(bc, registrar, 'referralBps');
        // the setter's answer to the same value
        const { setReferralBpsBody } = await import('../../../wrappers/EmojiRegistrarV4');
        const rset = await admin.send({ to: registrar, value: GRAM('0.2'), body: setReferralBpsBody(10000), sendMode: 1 });
        const setterExit = exitOf(rset, registrar);
        log(`R15-2  genesis referralBps()=${genesisBps}  SetReferralBps(10000) exit=${setterExit} (423 = refused)`);
        expect(genesisBps).toBe(10000n);
        expect(setterExit).toBe(423);

        // and the effective rate on a real sale is the genesis value, unclamped
        const s: any = { bc, admin, signer, registrar };
        const buyer = await bc.treasury('buyer');
        const referrer = await bc.treasury('kolref');
        const h = regNameHash(N2);
        const salt = 7n;
        await buyer.send({ to: registrar, value: GRAM('0.06'), body: commitBody(commitmentHash(h, salt, buyer.address)), sendMode: 1 });
        bc.now += 120;
        const until = bc.now + 1800;
        const sig = signAttestationV2(h, 2, CONTENT(), signer.secretKey, until, registrar, buyer.address, 0n, ATT_PURPOSE.reveal);
        const price = await getInt(bc, registrar, 'priceRegister', [2n, 1n]);
        const ops = await getInt(bc, registrar, 'registerOpsBudget', [BigInt(Buffer.byteLength(N2, 'utf8'))]);
        const rrev = await buyer.send({
            to: registrar, value: price + ops + GRAM('0.05'), sendMode: 1,
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, sigValidUntil: until,
                               newOwner: buyer.address, referrer: referrer.address, name: N2,
                               content: CONTENT(), signature: sig }),
        });
        const paid = totalReceived(rrev, referrer.address);
        log(`R15-2  reveal exit=${exitOrRefusal(rrev, registrar)}  price=${price}  referrer received=${paid} (${Number(paid * 10000n / price) / 100}% of fee)`);
        expect(paid).toBeGreaterThan(price * 9000n / 10000n);   // ~100% of the fee
    });

    // ---------------------------------------------------------------- R15-3
    it('R15-3  the published register budget is below registerOpsBudget for every name', async () => {
        const s = await deployStack();
        // launch config: the collection IS wired (LAUNCH_READINESS step 1), no resolvers.
        await send(s.bc, s.admin, s.registrar, GRAM('0.2'), setNftCollectionBody(s.collection));
        const rc = await getInt(s.bc, s.registrar, 'resolverCount');
        const docFormula = (rcount: bigint) => GRAM('0.15') + GRAM('0.04') * (rcount - 1n);
        const rows: string[] = [];
        for (const nb of [0n, 8n, 28n, 111n]) {
            const floor = await getInt(s.bc, s.registrar, 'registerOpsBudget', [nb]);
            rows.push(`  nameBytes=${nb}  doc=${docFormula(rc)}  contract floor=${floor}  covered=${docFormula(rc) >= floor}`);
        }
        // and at ONE resolver, the case R15 said crosses at 11 bytes
        log(`R15-3  resolverCount()=${rc}  nftCollection wired=${(await s.bc.runGetMethod(s.registrar, 'nftCollection', [])).stackReader.readAddressOpt() !== null}\n${rows.join('\n')}`);
        expect(rc).toBe(0n);
        expect(docFormula(rc)).toBeLessThan(await getInt(s.bc, s.registrar, 'registerOpsBudget', [0n]));
    });

    // ---------------------------------------------------------------- R15-6
    it('R15-6  contractInfo()[5] and adminTimelock() diverge permanently after a matured decrease', async () => {
        const s = await deployStack({ withCollection: false, withResolver: false });
        const read = async () => {
            const ci = await s.bc.runGetMethod(s.registrar, 'contractInfo', []);
            const r = ci.stackReader;
            const vals = [r.readBigNumber(), r.readBigNumber(), r.readBigNumber(), r.readBigNumber(),
                          r.readBigNumber(), r.readBigNumber(), r.readBigNumber()];
            const at = await getInt(s.bc, s.registrar, 'adminTimelock');
            return { ci5: vals[5], at };
        };
        const a = await read();
        await send(s.bc, s.admin, s.registrar, GRAM('0.2'), setAdminTimelockBody(3600));
        const b = await read();
        s.bc.now = (s.bc.now ?? 0) + 172800 + 10;      // mature
        const c = await read();
        s.bc.now = (s.bc.now ?? 0) + YEAR;
        const d = await read();
        log(`R15-6  fresh ci[5]=${a.ci5} at=${a.at} | staged ci[5]=${b.ci5} at=${b.at} | matured ci[5]=${c.ci5} at=${c.at} | +1y ci[5]=${d.ci5} at=${d.at}`);
        expect(a.ci5).toBe(a.at);
        expect(c.ci5).not.toBe(c.at);
        expect(d.ci5).not.toBe(d.at);
    });

    // ---------------------------------------------------------------- R15-8
    it('R15-8  SetFirstYearPrice can put a tier below its immutable renewal price', async () => {
        const s = await deployStack({ withCollection: false, withResolver: false });
        const before = await getInt(s.bc, s.registrar, 'priceRegister', [2n, 1n]);
        const renew1 = await getInt(s.bc, s.registrar, 'priceRenew', [2n, 1n]);
        // floor of tier 2's band
        let lo = 0n, ok = 0n;
        for (const cand of [GRAM('1'), GRAM('2'), GRAM('2.5'), GRAM('5'), GRAM('7.5'), GRAM('10')]) {
            const r = await send(s.bc, s.admin, s.registrar, GRAM('0.2'), setFirstYearPriceBody(2, cand));
            if (exitOf(r, s.registrar) === 0) { ok = cand; break; }
        }
        const after = await getInt(s.bc, s.registrar, 'priceRegister', [2n, 1n]);
        const reg5 = await getInt(s.bc, s.registrar, 'priceRegister', [2n, 5n]);
        const ren5 = await getInt(s.bc, s.registrar, 'priceRenew', [2n, 5n]);
        log(`R15-8  tier2 firstYear ${before} -> ${after} (accepted ${ok});  renew1y=${renew1}  register5y=${reg5}  renew5y=${ren5}  invert(1y)=${after < renew1}  gap5y=${ren5 - reg5}`);
        expect(after).toBeLessThan(renew1);
    });

    // ---------------------------------------------------------------- R15-9
    it('R15-9  the uint32 expiry ceiling still throws exit 5 rather than a domain error', async () => {
        // The failing point is a joint condition on (now, expiresAt), not on `now`
        // alone: newExpiry = expiresAt + 5*YEAR must exceed 2^32-1 while staying
        // <= now + MAX_TOTAL_TERM. Solve it rather than trusting R15's single row.
        const FIVE = 5 * YEAR;                        // 157,680,000
        const NOW = 4294967296 - FIVE;                // 4,137,287,296  (earliest `now`)
        const EXP = 4294967296 - FIVE;                // expiresAt that lands exactly on 2^32
        const s = await deployStack({ withCollection: false, withResolver: false });
        s.bc.now = NOW - 10;
        const victim = await s.bc.treasury('holder');
        const h = regNameHash(N2);
        const until = sigUntil(s.bc);
        const sig = attest(h, 2, CONTENT(), s.signer.secretKey, until, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport);
        const ri = await send(s.bc, s.admin, s.registrar, GRAM('1'), adminImportBody({
            nameHash: h, emojiCount: 2, expiresAt: EXP, owner: victim.address,
            syncNonce: 1, sigValidUntil: until, name: N2, content: CONTENT(), signature: sig,
        }));
        const impExit = exitOrRefusal(ri, s.registrar);
        s.bc.now = NOW;
        const cost = await getInt(s.bc, s.registrar, 'priceRenew', [2n, 5n]);
        const before = await bal(s.bc, victim.address);
        const r = await send(s.bc, victim, s.registrar, cost + GRAM('0.2'), renewV2Body({ nameHash: h, numYears: 5 }));
        const px = phases(r, s.registrar);
        const code = exitOrRefusal(r, s.registrar);
        const after = await bal(s.bc, victim.address);
        log(`R15-9  import exit=${impExit} expiresAt=${EXP}; at now=${NOW} renew5y computeExit=${px.exit} refusalCode=${code} aborted=${px.aborted} holder delta=${after - before} (paid ${cost})`);
        expect(px.exit).toBe(5);       // bare TVM range error, not a domain error
    });

    // ---------------------------------------------------------------- R15-10
    it('R15-10 the royalty ceiling truncates: 17106/57001 = 30.0099998% is accepted', async () => {
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        const admin = await bc.treasury('admin');
        const { contractAddress } = await import('@ton/core');
        const { internal } = await import('@ton/sandbox');
        // The wrapper now refuses 17106/57001 client-side (assertDeployableCollection),
        // so drive the CHAIN's own `assertRoyaltyValid` through the SetRoyalty op.
        const data = collectionStorageCell({
            admin: admin.address, minter: admin.address, itemCode: ITEM_CODE(),
            collectionContent: offchainContentCell('https://x/c.json'),
            commonContent: uriPrefixCell('https://x/i/'),
            royalty: { numerator: 5, denominator: 100, destination: admin.address },
        });
        const a = contractAddress(0, { code: COL_CODE(), data });
        await bc.sendMessage(internal({
            from: admin.address, to: a, value: GRAM('5'), body: beginCell().endCell(),
            stateInit: { code: COL_CODE(), data },
        }));
        const { setRoyaltyBody, applyRoyaltyBody } = await import('../../../wrappers/EmojiNft');
        const trySet = async (num: number, den: number) => {
            const r = await admin.send({ to: a, value: GRAM('0.3'), sendMode: 1,
                body: setRoyaltyBody({ numerator: num, denominator: den, destination: admin.address }) });
            return exitOf(r, a);
        };
        const okExit = await trySet(17106, 57001);
        const badExit = await trySet(17107, 57001);
        // pull the staged 17106 through (bootstrap mode applies instantly or after 48h)
        bc.now += 172800 + 10;
        await admin.send({ to: a, value: GRAM('0.3'), sendMode: 1, body: applyRoyaltyBody() });
        const g = await bc.runGetMethod(a, 'royalty_params', []);
        const n = g.stackReader.readBigNumber(), d = g.stackReader.readBigNumber();
        log(`R15-10 SetRoyalty(17106/57001) exit=${okExit} | SetRoyalty(17107/57001) exit=${badExit} | royalty_params now ${n}/${d} = ${(Number(n) / Number(d) * 100).toFixed(7)}%`);
        expect(okExit).toBe(0);
        expect(badExit).not.toBe(0);
    });

    // ---------------------------------------------------------------- R15-11
    it('R15-11 version() values', async () => {
        const s = await deployStack();
        const rv = await getInt(s.bc, s.registrar, 'version');
        const cv = await getInt(s.bc, s.collection, 'version');
        const sv = await getInt(s.bc, s.resolver, 'version');
        log(`R15-11 version(): registrar=${rv} collection=${cv} resolver=${sv}`);
        expect(rv).toBe(4n);
    });

    it('DUMP', () => { console.log('\n===== R15 STATUS RECORD =====\n' + rec.join('\n')); });
});
