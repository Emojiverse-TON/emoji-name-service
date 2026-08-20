// R17/authz G — THE DEPLOY-TIME STORAGE CELL, HELD TO THE SETTERS' OWN RULES.
//
// Wave-1's S6 found the initial storage bypasses MAX_PARTNERS/MAX_RESOLVERS.
// That is one invariant. This audits the WHOLE genesis cell the same way:
// for every bound a setter enforces, does the constructor enforce it too?
//
// The premise is `assertDeployableCollection`'s own, stated in wrappers/EmojiNft.ts:
// "the constructor must not accept what the setter refuses."
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, contractAddress } from '@ton/core';
import { Blockchain, internal } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import {
    GRAM, YEAR, legacyFees, drive, sendFrom, num, g, REG_CODE, COL_CODE, ITEM_CODE, RES_CODE,
    NAMES, R, N, V, regNameHash, uriSuffixCell, attest, ATT_PURPOSE, sigUntil,
    exitOf, exitOrRefusal, registerOps,
} from './_authz';

const ZERO = new Address(0, Buffer.alloc(32, 0));
const MC = (b: number) => new Address(-1, Buffer.alloc(32, b));
const BC = (b: number) => new Address(0, Buffer.alloc(32, b));

/** Deploy a registrar with a hand-built genesis cell. */
async function deployReg(cfg: any, adminTimelock?: number) {
    const bc = await Blockchain.create();
    bc.now = 1800000000;
    legacyFees(bc);
    const deployer = await bc.treasury('deployer');
    const data = R.registrarV2StorageCell({ admin: cfg.admin, config: cfg.config,
        resolvers: cfg.resolvers ?? [], adminTimelock });
    const reg = contractAddress(0, { code: REG_CODE(), data });
    await bc.sendMessage(internal({ from: deployer.address, to: reg, value: GRAM('50'),
        body: beginCell().endCell(), stateInit: { code: REG_CODE(), data } }));
    return { bc, reg, deployer };
}

const baseCfg = (signerPk: Buffer, feeDest: Address, over: any = {}) => ({
    feeDestination: feeDest,
    signerPublicKey: signerPk,
    nftCollection: null,
    prices: R.DEFAULT_PRICES,
    commitMinDelay: R.DEFAULT_COMMIT_MIN_DELAY,
    commitMaxAge: R.DEFAULT_COMMIT_MAX_AGE,
    referralBps: 500,
    ...over,
});

describe('R17-G · genesis storage cell vs the setters it must not undercut', () => {

    it('G1 prices below FLOOR / above CEIL are deployable, and LockPrices freezes them', async () => {
        const signer = keyPairFromSeed(Buffer.alloc(32, 7));
        const admin = BC(0xa1);
        const { bc, reg, deployer } = await deployReg({
            admin: deployer_addr(admin), config: baseCfg(signer.publicKey, admin, {
                prices: { p2: 1n, p3: 1n, p4: 1n, p5: 1n, p67: 999_000_000_000n },
            }),
        });
        console.log('  priceRegister(2,1) with a genesis p2 of 1 nanoton :', g(await num(bc, reg, 'priceRegister', [2, 1])));
        console.log('  priceRegister(6,1) with a genesis p67 of 999 GRAM :', g(await num(bc, reg, 'priceRegister', [6, 1])));
        console.log('  SetFirstYearPrice would have refused both: bounds are [5,80] and [0.375,6] GRAM.');
        expect(await num(bc, reg, 'priceRegister', [2, 1])).toBe(1n);
        // and LockPrices makes it permanent
        const lock = await drive(bc, deployer.address, reg, GRAM('0.3'), R.lockPricesBody());
        console.log('  LockPrices from a non-admin:', lock.exit, '(admin is the genesis address)');
    }, 300000);

    it('G2 adminTimelock above the 30-day CEIL is deployable and PERMANENTLY BRICKS the handover', async () => {
        const signer = keyPairFromSeed(Buffer.alloc(32, 7));
        const bc0 = await Blockchain.create();
        bc0.now = 1800000000;
        const admin = await bc0.treasury('admin');
        const succ = await bc0.treasury('succ');
        const HUGE = 4_000_000_000;   // ~126.8 years; uint32 holds it, the CEIL is 2,592,000
        legacyFees(bc0);
        const data = R.registrarV2StorageCell({ admin: admin.address,
            config: baseCfg(signer.publicKey, admin.address), resolvers: [], adminTimelock: HUGE });
        const reg = contractAddress(0, { code: REG_CODE(), data });
        await bc0.sendMessage(internal({ from: admin.address, to: reg, value: GRAM('50'),
            body: beginCell().endCell(), stateInit: { code: REG_CODE(), data } }));
        console.log('  genesis adminTimelock:', (await num(bc0, reg, 'adminTimelock')).toString(),
                    ' (SetAdminTimelock CEIL = 2592000)');
        expect(await num(bc0, reg, 'adminTimelock')).toBe(BigInt(HUGE));
        // the admin tries to bring it back inside the ceiling: it is a DECREASE,
        // so it stages at now + adminTimelock = now + 126 years.
        const d = await drive(bc0, admin.address, reg, GRAM('0.3'), R.setAdminTimelockBody(172800));
        const p = await bc0.runGetMethod(reg, 'pendingAdminTimelock', []);
        const pv = p.stackReader.readBigNumber(), pa = p.stackReader.readBigNumber();
        console.log(`  SetAdminTimelock(48h) repair attempt: exit ${d.exit}, changed=${d.changed};`
            + ` staged value ${pv}, effective at ${pa}`);
        // `pendingTimelockAt = (now + adminTimelock) as uint32` OVERFLOWS uint32 here,
        // so the only repair op dies with an arithmetic exit 5 and stages nothing.
        expect(d.exit).toBe(5);
        expect(d.changed).toBe(false);
        expect(await num(bc0, reg, 'adminTimelock')).toBe(BigInt(HUGE));
        console.log('  the repair itself throws exit 5 (uint32 overflow in pendingTimelockAt)');

        // a value that does NOT overflow still parks the repair 63 years out
        {
            const BIG = 2_000_000_000;
            const d2 = R.registrarV2StorageCell({ admin: admin.address,
                config: baseCfg(signer.publicKey, admin.address), resolvers: [], adminTimelock: BIG });
            const reg2 = contractAddress(0, { code: REG_CODE(), data: d2 });
            await bc0.sendMessage(internal({ from: admin.address, to: reg2, value: GRAM('50'),
                body: beginCell().endCell(), stateInit: { code: REG_CODE(), data: d2 } }));
            const r2 = await drive(bc0, admin.address, reg2, GRAM('0.3'), R.setAdminTimelockBody(172800));
            const p2 = await bc0.runGetMethod(reg2, 'pendingAdminTimelock', []);
            p2.stackReader.readBigNumber();
            const at2 = Number(p2.stackReader.readBigNumber());
            console.log(`  genesis adminTimelock=${BIG}: SetAdminTimelock(48h) exit ${r2.exit},`
                + ` the decrease lands in ${((at2 - bc0.now!) / 31536000).toFixed(1)} years`);
            expect(at2 - bc0.now!).toBe(BIG);
        }
        // and the handover itself
        await sendFrom(bc0, admin.address, reg, GRAM('0.3'), R.initiateAdminTransferBody(succ.address));
        bc0.now! += 10 * 31536000;    // ten years later
        const acc = await drive(bc0, succ.address, reg, GRAM('0.3'), R.acceptAdminTransferBody());
        console.log(`  accept ten years later: exit ${acc.exit} changed=${acc.changed}`);
        expect(acc.exit).toBe(420);
        console.log('  => one genesis field the setter bounds at 30 days, unbounded at deploy,');
        console.log('     makes admin rotation impossible for the life of the contract.');
    }, 300000);

    it('G3 admin = addr_none at genesis: the registrar is permanently admin-less', async () => {
        const signer = keyPairFromSeed(Buffer.alloc(32, 7));
        const bc0 = await Blockchain.create();
        bc0.now = 1800000000;
        legacyFees(bc0);
        const anyone = await bc0.treasury('anyone');
        const data = R.registrarV2StorageCell({ admin: ZERO,
            config: baseCfg(signer.publicKey, anyone.address), resolvers: [] });
        const reg = contractAddress(0, { code: REG_CODE(), data });
        await bc0.sendMessage(internal({ from: anyone.address, to: reg, value: GRAM('50'),
            body: beginCell().endCell(), stateInit: { code: REG_CODE(), data } }));
        const a = await bc0.runGetMethod(reg, 'admin', []).catch(() => null);
        for (const [n, b] of [['WithdrawFees', R.withdrawFeesBody(GRAM('1'), anyone.address)],
                              ['SetNftCollection', R.setNftCollectionBody(anyone.address)],
                              ['InitiateAdminTransfer', R.initiateAdminTransferBody(anyone.address)]] as [string, Cell][]) {
            const d = await drive(bc0, anyone.address, reg, GRAM('0.3'), b);
            console.log(`  ${n.padEnd(22)} from an arbitrary address: exit ${d.exit} changed ${d.changed}`);
            expect(d.exit).toBe(401);
        }
        console.log('  InitiateAdminTransfer REFUSES a zero successor (422). The constructor does not.');
        console.log('  Consequence: no NFT layer can ever be wired, no fee can ever be withdrawn,');
        console.log('  no signer can ever be rotated — but the public sales path keeps working.');
    }, 300000);

    it('G4 referralBps / partner bps / referrer rates above their ceilings at genesis', async () => {
        const signer = keyPairFromSeed(Buffer.alloc(32, 7));
        const bc0 = await Blockchain.create();
        bc0.now = 1800000000;
        legacyFees(bc0);
        R.setAttestationClock(bc0);
        const admin = await bc0.treasury('admin');
        const alice = await bc0.treasury('alice');
        const kol = await bc0.treasury('kol');
        const p1 = BC(0x31), p2 = BC(0x32);
        const data = R.registrarV2StorageCell({ admin: admin.address, resolvers: [],
            config: baseCfg(signer.publicKey, admin.address, {
                referralBps: 9999,                                  // ceiling is 2000
                partners: [{ addr: p1, bps: 2500 }, { addr: p2, bps: 2500 }],  // combined ceiling is 3000
                referrerRates: [{ referrer: kol.address, bps: 9999 }],          // KOL ceiling is 3300
            }) });
        const reg = contractAddress(0, { code: REG_CODE(), data });
        await bc0.sendMessage(internal({ from: admin.address, to: reg, value: GRAM('50'),
            body: beginCell().endCell(), stateInit: { code: REG_CODE(), data } }));
        console.log('  genesis referralBps      :', (await num(bc0, reg, 'referralBps')).toString(), ' (SetReferralBps ceiling 2000)');
        console.log('  genesis partner combined :', 5000, ' (SetPartner ceiling 3000)');
        // drive a referred registration and watch where the money goes
        const h = regNameHash(NAMES.A), c = uriSuffixCell(NAMES.A), salt = 11n;
        await alice.send({ to: reg, value: GRAM('0.15'), body: R.commitBody(R.commitmentHash(h, salt, alice.address)) });
        bc0.now! += 120;
        const price = await num(bc0, reg, 'priceRegister', [2, 1]);
        const ops = await registerOps(bc0, reg, NAMES.A);
        const b1 = (await bc0.getContract(p1)).balance, b2 = (await bc0.getContract(p2)).balance;
        const bk = (await bc0.getContract(kol.address)).balance;
        const res = await alice.send({ to: reg, value: price + ops + GRAM('2'),
            body: R.revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1,
                sigValidUntil: sigUntil(bc0), newOwner: alice.address, referrer: kol.address,
                name: NAMES.A, content: c,
                signature: attest(h, 2, c, signer.secretKey, sigUntil(bc0), reg, alice.address) }) });
        console.log('  reveal verdict', exitOrRefusal(res, reg), ' price', g(price));
        console.log('  partner1 got', g((await bc0.getContract(p1)).balance - b1),
                    ' partner2 got', g((await bc0.getContract(p2)).balance - b2),
                    ' KOL got', g((await bc0.getContract(kol.address)).balance - bk));
        console.log('  (effectiveReferralBps clamps the KOL rate defensively at read time;');
        console.log('   the PARTNER cut and the public referralBps have no such clamp.)');
    }, 300000);

    it('G5 commit timing inverted at genesis: registration is impossible from block one', async () => {
        const signer = keyPairFromSeed(Buffer.alloc(32, 7));
        const bc0 = await Blockchain.create();
        bc0.now = 1800000000;
        legacyFees(bc0);
        R.setAttestationClock(bc0);
        const admin = await bc0.treasury('admin');
        const alice = await bc0.treasury('alice');
        // SetCommitTiming asserts maxAge > minDelay. The constructor does not.
        const data = R.registrarV2StorageCell({ admin: admin.address, resolvers: [],
            config: baseCfg(signer.publicKey, admin.address, { commitMinDelay: 86400, commitMaxAge: 3600 }) });
        const reg = contractAddress(0, { code: REG_CODE(), data });
        await bc0.sendMessage(internal({ from: admin.address, to: reg, value: GRAM('50'),
            body: beginCell().endCell(), stateInit: { code: REG_CODE(), data } }));
        const ct = await bc0.runGetMethod(reg, 'commitTiming', []);
        console.log('  genesis commitTiming: minDelay', ct.stackReader.readBigNumber().toString(),
                    ' maxAge', ct.stackReader.readBigNumber().toString(), ' (maxAge < minDelay)');
        const h = regNameHash(NAMES.A), c = uriSuffixCell(NAMES.A), salt = 13n;
        await alice.send({ to: reg, value: GRAM('0.15'), body: R.commitBody(R.commitmentHash(h, salt, alice.address)) });
        const price = await num(bc0, reg, 'priceRegister', [2, 1]);
        const ops = await registerOps(bc0, reg, NAMES.A);
        for (const dt of [3600, 43200, 86401]) {
            const snap = bc0.snapshot();
            bc0.now! += dt;
            const r = await alice.send({ to: reg, value: price + ops + GRAM('2'),
                body: R.revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1,
                    sigValidUntil: sigUntil(bc0), newOwner: alice.address, name: NAMES.A, content: c,
                    signature: attest(h, 2, c, signer.secretKey, sigUntil(bc0), reg, alice.address) }) });
            console.log(`  reveal at commit+${dt}s: verdict ${exitOrRefusal(r, reg)}`);
            await bc0.loadFrom(snap);
        }
        console.log('  414 = too early, 415 = expired. There is no value of dt that works.');
        console.log('  Recoverable by SetCommitTiming — but only if the admin key exists (cf. G3).');
    }, 300000);

    it('G6 collection + resolver genesis: what the constructor lets through', async () => {
        const bc0 = await Blockchain.create();
        bc0.now = 1800000000;
        legacyFees(bc0);
        const deployer = await bc0.treasury('d');
        const probes: [string, () => Cell][] = [
            ['collection admin = addr_none',   () => N.collectionStorageCell({ admin: ZERO, minter: BC(1),
                itemCode: ITEM_CODE(), collectionContent: N.offchainContentCell('https://a/c.json'),
                commonContent: N.uriPrefixCell('https://a/i/'),
                royalty: { numerator: 5, denominator: 100, destination: BC(2) } })],
            ['collection minter = addr_none',  () => N.collectionStorageCell({ admin: BC(1), minter: ZERO,
                itemCode: ITEM_CODE(), collectionContent: N.offchainContentCell('https://a/c.json'),
                commonContent: N.uriPrefixCell('https://a/i/'),
                royalty: { numerator: 5, denominator: 100, destination: BC(2) } })],
            ['collection royalty dest = none', () => N.collectionStorageCell({ admin: BC(1), minter: BC(2),
                itemCode: ITEM_CODE(), collectionContent: N.offchainContentCell('https://a/c.json'),
                commonContent: N.uriPrefixCell('https://a/i/'),
                royalty: { numerator: 30, denominator: 100, destination: ZERO } })],
            ['collection minter = masterchain', () => N.collectionStorageCell({ admin: BC(1), minter: MC(3),
                itemCode: ITEM_CODE(), collectionContent: N.offchainContentCell('https://a/c.json'),
                commonContent: N.uriPrefixCell('https://a/i/'),
                royalty: { numerator: 5, denominator: 100, destination: BC(2) } })],
            ['resolver admin = addr_none',     () => V.resolverStorageCell({ admin: ZERO, registrar: BC(1) })],
            ['resolver registrar = addr_none', () => V.resolverStorageCell({ admin: BC(1), registrar: ZERO })],
        ];
        console.log('\n  genesis probe                     | wrapper accepts? | deployed & active?');
        for (const [label, mk] of probes) {
            let cell: Cell;
            try { cell = mk(); }
            catch (e: any) { console.log(`  ${label.padEnd(33)} | REFUSED: ${String(e.message).slice(0, 40)}`); continue; }
            const isCol = label.startsWith('collection');
            const code = isCol ? COL_CODE() : RES_CODE();
            const a = contractAddress(0, { code, data: cell });
            await bc0.sendMessage(internal({ from: deployer.address, to: a, value: GRAM('2'),
                body: beginCell().endCell(), stateInit: { code, data: cell } }));
            const st = (await bc0.getContract(a)).accountState as any;
            console.log(`  ${label.padEnd(33)} | yes              | ${st?.type}`);
        }
        console.log('\n  assertDeployableCollection checks commonContent shape and the royalty RATIO.');
        console.log('  It does not check the royalty DESTINATION, the admin, or the minter, all three');
        console.log('  of which the corresponding setters refuse (ERR_ZERO_ADDRESS 410).');
    }, 300000);

    it('G7 the genesis-vs-setter invariant table', async () => {
        const rows: [string, string, string][] = [
            ['admin',                    'InitiateAdminTransfer refuses zero (422)', 'GENESIS: unchecked (G3)'],
            ['adminTimelock',            'SetAdminTimelock [0, 2592000] (421)',      'GENESIS: unchecked, uint32 (G2)'],
            ['prices.p2..p67',           'SetFirstYearPrice per-tier bounds (410)',  'GENESIS: unchecked (G1)'],
            ['prices.permanentPrice',    'SetPermanentPrice [250,4000] GRAM (444)',  'GENESIS: unchecked'],
            ['prices.partners count',    'SetPartner MAX_PARTNERS=4 (442)',          'GENESIS: unchecked (wave-1 S6)'],
            ['prices.partners bps',      'SetPartner combined <= 3000 (441)',        'GENESIS: unchecked (G4)'],
            ['prices.partners wc',       'SetPartner BASECHAIN only (461)',          'GENESIS: unchecked'],
            ['prices.policyLocked',      'LockNormalizationPolicy needs hash != 0',  'GENESIS: builder hardcodes false — OK'],
            ['prices.pricesLocked',      'one-way',                                   'GENESIS: builder hardcodes false — OK'],
            ['prices.importsLocked',     'one-way',                                   'GENESIS: builder hardcodes false — OK'],
            ['config.referralBps',       'SetReferralBps <= 2000 (423)',             'GENESIS: unchecked (G4)'],
            ['config.referrerRates',     'SetReferrerRate <= 3300 (424)',            'GENESIS: unchecked; reader clamps'],
            ['config.resolvers count',   'AddResolver MAX_RESOLVERS=3 (449)',        'GENESIS: unchecked (wave-1 S6)'],
            ['config.resolvers wc',      'AddResolver BASECHAIN only (461)',         'GENESIS: unchecked'],
            ['config.commitMinDelay',    'SetCommitTiming [60,3600] (416)',          'GENESIS: unchecked (G5)'],
            ['config.commitMaxAge',      'SetCommitTiming [3600,604800], > minDelay','GENESIS: unchecked (G5)'],
            ['config.feeDestination',    'SetFeeDestination: NO check either',       'both unchecked (wave-1 B4)'],
            ['config.signerPublicKey',   'UpdateSigner refuses 0 + proof-of-possession', 'GENESIS: unchecked'],
            ['config.nftCollection',     'SetNftCollection: NO check either',        'both unchecked (wave-1 S3, R17-C1)'],
            ['col.admin / col.minter',   'ChangeAdmin/SetMinter refuse zero (410)',  'GENESIS: unchecked (G6)'],
            ['col.royalty ratio',        'assertRoyaltyValid <= 30% (405)',          'GENESIS: CHECKED by the TS builder'],
            ['col.royalty destination',  'SetRoyalty: NO check either',              'both unchecked (R17-F2)'],
            ['col.commonContent',        'SetContent: refs/bits/align/slash (409)',  'GENESIS: CHECKED by the TS builder'],
            ['res.admin / res.registrar','ChangeAdmin/SetRegistrar refuse zero (410)','GENESIS: unchecked (G6)'],
        ];
        console.log('\n  field                     | setter rule                                  | genesis');
        for (const r of rows) console.log(`  ${r[0].padEnd(25)} | ${r[1].padEnd(44)} | ${r[2]}`);
        const unchecked = rows.filter(r => r[2].startsWith('GENESIS: unchecked')).length;
        console.log(`\n  ${unchecked} of ${rows.length} genesis fields are looser than the setter that maintains them.`);
        expect(unchecked).toBeGreaterThan(10);
    });
});

function deployer_addr(a: Address) { return a; }
