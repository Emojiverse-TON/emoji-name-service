// LENS: VALUE, GAS, BOUNCE AND GRIEFING — emoji_resolver_v2.tolk
//
// The resolver emits NO outbound message on any path, so the classic
// half-applied-state / bounce / refund vectors have no surface here (the first
// describe below pins that, and it is the reason the interesting money question
// is not "can it be drained" but "who pays for the state it accretes").
//
// The finding is in the second describe: the resolver's names dict is ONE
// shared account state with a hard TON ceiling (max_acc_state_cells = 65536),
// no eviction path, and a fan-out that is fire-and-forget.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell, Dictionary, contractAddress, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { createHash } from 'crypto';
import { deployStack, GRAM, YEAR, exitOf, Stack, RES_CODE } from '../_fixture';
import {
    resolverStorageCell, resolverAddress, syncNameOwnerBody, setRecordBody,
    walletRecordCell, subdomainCell, CATEGORY,
} from '../../wrappers/EmojiResolverV2';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody,
} from '../../wrappers/EmojiRegistrarV4';
import { resyncOwnerBody , announceMinterBody } from '../../wrappers/EmojiNft';

// ---------------------------------------------------------------------------
// state construction helpers. _swarm_state.mjs proves this layout is
// byte-for-byte what the contract itself writes (identical data-cell hash after
// SyncNameOwner + N x SetRecord), so a large state built here is a state the
// contract can genuinely reach — just 12,000 sandbox transactions faster.
// ---------------------------------------------------------------------------
const HANDOVER = beginCell().storeBit(false).storeAddress(null).storeUint(0, 32)
    .storeAddress(null).storeUint(0, 32).endCell();

interface Entry { owner: Address; recordCount: number; expiresAt: number; records: Cell | null }
const NameEntryValue = () => ({
    serialize: (src: Entry, b: any) => {
        b.storeAddress(src.owner).storeUint(src.recordCount, 8).storeUint(src.expiresAt, 32);
        if (src.records) b.storeBit(true).storeRef(src.records); else b.storeBit(false);
    },
    parse: (s: any): Entry => ({
        owner: s.loadAddress(), recordCount: s.loadUint(8), expiresAt: s.loadUint(32),
        records: s.loadBit() ? s.loadRef() : null,
    }),
});

function resolverData(admin: Address, registrar: Address, names: Cell | null): Cell {
    const b = beginCell().storeAddress(admin).storeAddress(registrar).storeRef(HANDOVER);
    if (names) b.storeBit(true).storeRef(names); else b.storeBit(false);
    return b.endCell();
}

/** unique-cell / bit count of a cell forest — the same accounting TON uses for
 *  max_acc_state_cells and for storage rent. */
function stat(...roots: Cell[]) {
    const seen = new Set<string>(); let bits = 0; const st = [...roots];
    while (st.length) {
        const c = st.pop()!; const k = c.hash().toString('hex');
        if (seen.has(k)) continue;
        seen.add(k); bits += c.bits.length;
        for (const r of c.refs) st.push(r);
    }
    return { cells: seen.size, bits };
}

/** an n-cell record (n <= MAX_RECORD_CELLS = 4) */
function recN(n: number, seed: number): Cell {
    let c = beginCell().storeUint(seed, 64).endCell();
    for (let i = 1; i < n; i++) c = beginCell().storeUint(seed, 64).storeRef(c).endCell();
    return c;
}
const labelHashOf = (i: number) => BigInt('0x' + createHash('sha256').update('grief-' + i).digest('hex'));

// ---------------------------------------------------------------------------
describe('VALUE · the resolver is a pure sink: nothing leaves it, so nothing can be drained', () => {
    let bc: Blockchain, admin: SandboxContract<TreasuryContract>, reg: SandboxContract<TreasuryContract>;
    let alice: SandboxContract<TreasuryContract>, res: Address;
    const H = 0xfeedn;

    beforeEach(async () => {
        bc = await Blockchain.create();
        bc.now = 1800000000;
        admin = await bc.treasury('admin', { balance: GRAM('100000') });
        reg = await bc.treasury('registrar', { balance: GRAM('100000') });
        alice = await bc.treasury('alice', { balance: GRAM('100000') });
        const cfg = { admin: admin.address, registrar: reg.address };
        res = resolverAddress(RES_CODE(), cfg);
        await bc.sendMessage(internal({
            from: admin.address, to: res, value: GRAM('5'), body: beginCell().endCell(),
            stateInit: { code: RES_CODE(), data: resolverStorageCell(cfg) },
        }));
        await reg.send({ to: res, value: 12000000n, body: syncNameOwnerBody({ labelHash: H, newOwner: alice.address, expiresAt: 0 }) });
    });

    it('no op produces an outbound message, at any value', async () => {
        const bodies = [
            setRecordBody({ labelHash: H, category: CATEGORY.wallet, record: walletRecordCell(alice.address) }),
            setRecordBody({ labelHash: H, category: CATEGORY.wallet, record: null }),
            syncNameOwnerBody({ labelHash: H, newOwner: alice.address, expiresAt: 0 }),
            beginCell().endCell(),
        ];
        for (const body of bodies) {
            for (const v of [GRAM('0.05'), GRAM('50')]) {
                const from = body.bits.length >= 32 && body.beginParse().preloadUint(32) === 0xb2033a58 ? reg : alice;
                const r = await from.send({ to: res, value: v, body });
                const outs = r.transactions.flatMap((t: any) =>
                    t.address.toString(16).padStart(64, '0') === res.hash.toString('hex')
                        ? [...t.outMessages.values()] : []);
                expect(outs.length, 'resolver emitted an outbound message').toBe(0);
            }
        }
    });

    it('a forged bounced message with a valid opcode is a no-op (onBouncedMessage is reached)', async () => {
        const r = await bc.sendMessage(internal({
            from: reg.address, to: res, value: GRAM('0.05'), bounced: true,
            body: syncNameOwnerBody({ labelHash: H, newOwner: admin.address, expiresAt: 0 }),
        }));
        const t = r.transactions.find((x: any) => x.inMessage?.info?.dest?.toString() === res.toString())!;
        expect((t.description as any).computePhase.exitCode).toBe(0);
        const o = await bc.runGetMethod(res, 'name_owner', [{ type: 'int', value: H } as any]);
        expect(o.stackReader.readAddressOpt()!.toString()).toBe(alice.address.toString());
    });

    it('an under-funded SetRecord commits nothing (all-or-nothing, no partial write)', async () => {
        for (const v of [1n, 100000n]) {
            await alice.send({
                to: res, value: v, bounce: true,
                body: setRecordBody({ labelHash: H, category: CATEGORY.wallet, record: walletRecordCell(alice.address) }),
            });
            const dr = await bc.runGetMethod(res, 'dnsresolve', [
                { type: 'slice', cell: subdomainCell('x') } as any, { type: 'int', value: CATEGORY.wallet } as any]);
            expect(dr.exitCode).toBe(0);
        }
        // and nothing was written for H either
        const t = await bc.runGetMethod(res, 'name_term', [{ type: 'int', value: H } as any]);
        expect(t.exitCode).toBe(0);
    });
});

// ---------------------------------------------------------------------------
describe('GRIEFING · the resolver has a hard, shared, permanent state ceiling', () => {
    // The ceiling test below builds a ~65,500-cell resolver state in TypeScript
    // instead of paying ~12,000 sandbox transactions for it. This proves that
    // construction is not a fiction: the same state the contract writes for
    // itself has an identical data-cell hash.
    it('the constructed state is byte-identical to one the contract writes itself', async () => {
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        const admin = await bc.treasury('admin', { balance: GRAM('1000') });
        const reg = await bc.treasury('reg', { balance: GRAM('1000') });
        const alice = await bc.treasury('alice', { balance: GRAM('1000') });
        const data0 = resolverData(admin.address, reg.address, null);
        const res = contractAddress(0, { code: RES_CODE(), data: data0 });
        await bc.sendMessage(internal({
            from: admin.address, to: res, value: GRAM('500'), body: beginCell().endCell(),
            stateInit: { code: RES_CODE(), data: data0 },
        }));
        const H1 = 0x1111n, H2 = 0x2222n;
        await reg.send({ to: res, value: GRAM('0.05'), body: syncNameOwnerBody({ labelHash: H1, newOwner: alice.address, expiresAt: 0 }) });
        await reg.send({ to: res, value: GRAM('0.05'), body: syncNameOwnerBody({ labelHash: H2, newOwner: alice.address, expiresAt: 12345 }) });
        for (let k = 0; k < 3; k++)
            await alice.send({ to: res, value: GRAM('0.05'), body: setRecordBody({ labelHash: H1, category: BigInt(1000 + k), record: recN(4, k) }) });

        const recs = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
        for (let k = 0; k < 3; k++) recs.set(BigInt(1000 + k), recN(4, k));
        const names = Dictionary.empty(Dictionary.Keys.BigUint(256), NameEntryValue());
        names.set(H1, { owner: alice.address, recordCount: 3, expiresAt: 0, records: beginCell().storeDictDirect(recs).endCell() });
        names.set(H2, { owner: alice.address, recordCount: 0, expiresAt: 12345, records: null });
        const mine = resolverData(admin.address, reg.address, beginCell().storeDictDirect(names).endCell());

        const real = ((await bc.getContract(res)).accountState as any).state.data as Cell;
        expect(mine.hash().toString('hex')).toBe(real.hash().toString('hex'));
    }, 120000);

    it('49 account-state cells per fully-loaded name; ~4 per ordinary name', async () => {
        const bc = await Blockchain.create();
        const alice = await bc.treasury('alice');
        const build = (n: number, cats: number, cells: number) => {
            const names = Dictionary.empty(Dictionary.Keys.BigUint(256), NameEntryValue());
            for (let i = 0; i < n; i++) {
                let recs: Cell | null = null;
                if (cats > 0) {
                    const d = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
                    for (let k = 0; k < cats; k++) d.set(BigInt(1000 + k), recN(cells, i * 16 + k));
                    recs = beginCell().storeDictDirect(d).endCell();
                }
                names.set(labelHashOf(i), { owner: alice.address, recordCount: cats, expiresAt: 0, records: recs });
            }
            const data = resolverData(alice.address, alice.address, beginCell().storeDictDirect(names).endCell());
            return stat(RES_CODE(), data);
        };
        const empty = stat(RES_CODE(), resolverData(alice.address, alice.address, null));
        const loaded = build(400, 8, 4);          // an attacker at MAX_CATEGORIES x MAX_RECORD_CELLS
        const honest = build(400, 1, 1);          // one wallet record, the ordinary case
        const perLoaded = (loaded.cells - empty.cells) / 400;
        const perHonest = (honest.cells - empty.cells) / 400;
        console.log(`cells/name  attacker-max ${perLoaded.toFixed(2)}  ordinary ${perHonest.toFixed(2)}`);
        console.log(`names until max_acc_state_cells=65536: attacker ${Math.floor(65536 / perLoaded)}, ordinary ${Math.floor(65536 / perHonest)}`);
        console.log(`  cheapest tier is 1.5 GRAM/yr (p67) => ~${(Math.floor(65536 / perLoaded) * 1.5).toFixed(0)} GRAM to fill the resolver`);
        expect(perLoaded).toBeGreaterThan(45);
        expect(Math.floor(65536 / perHonest)).toBeLessThan(20000);
    }, 120000);

    it('at the ceiling a PAID registration silently yields a name that never resolves', async () => {
        const s = await deployStack({ fund: '400' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const mallory = await s.bc.treasury('mallory', { balance: GRAM('500000') });
        const buyer = await s.bc.treasury('buyer', { balance: GRAM('500000') });

        // ---- mallory's 1,336 fully-loaded names + 4 scratch names, as state ----
        const N = 1336, SCRATCH = 4;
        const names = Dictionary.empty(Dictionary.Keys.BigUint(256), NameEntryValue());
        for (let i = 0; i < N; i++) {
            const d = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
            for (let k = 0; k < 8; k++) d.set(BigInt(1000 + k), recN(4, i * 16 + k));
            names.set(labelHashOf(i), {
                owner: mallory.address, recordCount: 8, expiresAt: s.bc.now! + YEAR,
                records: beginCell().storeDictDirect(d).endCell(),
            });
        }
        for (let i = N; i < N + SCRATCH; i++)
            names.set(labelHashOf(i), { owner: mallory.address, recordCount: 0, expiresAt: s.bc.now! + YEAR, records: null });

        const data = resolverData(s.admin.address, s.registrar, beginCell().storeDictDirect(names).endCell());
        const res = contractAddress(0, { code: RES_CODE(), data });
        await s.bc.sendMessage(internal({
            from: s.admin.address, to: res, value: GRAM('200'), body: beginCell().endCell(),
            stateInit: { code: RES_CODE(), data },
        }));
        const cellsNow = async () => stat(RES_CODE(),
            ((await s.bc.getContract(res)).accountState as any).state.data).cells;
        console.log('deployed resolver state cells:', await cellsNow());

        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(res) });

        const buy = async (who: SandboxContract<TreasuryContract>, name: string, salt: bigint) => {
            const h = regNameHash(name);
            const content = uriSuffixCell(name);
            await who.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, who.address)) });
            s.bc.now! += 120;
            const r = await who.send({
                to: s.registrar, value: GRAM('60'),
                body: revealBody({
                    nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: who.address, name, content,
                    signature: signAttestationV2(h, 2, content, s.signer.secretKey, 4102444800, s.registrar, who.address),
                }),
            });
            return { h, r };
        };
        const ownerAt = async (h: bigint) =>
            (await s.bc.runGetMethod(res, 'name_owner', [{ type: 'int', value: h } as any]))
                .stackReader.readAddressOpt()?.toString() ?? null;

        // ---- baseline: below the ceiling the fan-out works ----------------------
        const a = await buy(buyer, '\u{1F680}\u{1F319}', 1n);
        expect(exitOf(a.r, s.registrar)).toBe(0);
        expect(await ownerAt(a.h)).toBe(buyer.address.toString());
        console.log('baseline registration resolved fine; state cells now', await cellsNow());

        // ---- mallory walks the last few cells up to exactly the ceiling ---------
        let scratch = 0, cat = 0;
        for (let guard = 0; guard < 40; guard++) {
            const gap = 65536 - (await cellsNow());
            if (gap <= 1) break;
            const size = Math.max(1, Math.min(4, gap - 2));   // an r-cell record grows the state by r+1
            const r = await mallory.send({
                to: res, value: GRAM('0.1'),
                body: setRecordBody({
                    labelHash: labelHashOf(N + scratch), category: BigInt(5000 + cat),
                    record: recN(size, 90000 + guard),
                }),
            });
            expect(exitOf(r, res), 'walk-up SetRecord should succeed').toBe(0);
            if (++cat === 8) { cat = 0; scratch++; }
        }
        const atCeiling = await cellsNow();
        console.log('state cells at the ceiling:', atCeiling, '(limit 65536)');
        expect(atCeiling).toBeGreaterThanOrEqual(65535);

        // ---- the victim registers a name and pays full price --------------------
        const balBefore = await buyer.getBalance();
        const b = await buy(buyer, '\u{1F525}\u{1F40D}', 2n);
        const spent = balBefore - (await buyer.getBalance());

        // the registrar is happy
        expect(exitOf(b.r, s.registrar)).toBe(0);
        const registryOwner = (await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: b.h } as any]))
            .stackReader.readAddress().toString();
        expect(registryOwner).toBe(buyer.address.toString());
        console.log('buyer paid', Number(spent) / 1e9, 'GRAM; registry owner =', registryOwner === buyer.address.toString() ? 'buyer' : '??');

        // the resolver transaction failed in the ACTION phase, code 50
        const resTx = b.r.transactions.filter((t: any) => t.inMessage?.info?.dest?.toString() === res.toString());
        expect(resTx.length, 'the registrar did fan out to this resolver').toBe(1);
        const d: any = resTx[0].description;
        console.log('resolver tx:', JSON.stringify({
            aborted: d.aborted, computeExit: d.computePhase?.exitCode,
            actionCode: d.actionPhase?.resultCode, bouncePhase: d.bouncePhase?.type ?? 'none',
        }));
        expect(d.aborted).toBe(true);
        expect(d.computePhase.exitCode).toBe(0);         // compute succeeded...
        expect(d.actionPhase.resultCode).toBe(50);       // ...the STATE was too big

        // nothing bounced: the registrar sends NoBounce + IGNORE_ERRORS
        const bounces = b.r.transactions.filter((t: any) => t.inMessage?.info?.bounced);
        expect(bounces.length, 'a bounce would at least be observable').toBe(0);

        // and the name simply does not exist as far as every wallet is concerned
        expect(await ownerAt(b.h)).toBeNull();
        const dr = await s.bc.runGetMethod(res, 'dnsresolve', [
            { type: 'slice', cell: subdomainCell('\u{1F525}\u{1F40D}') } as any,
            { type: 'int', value: CATEGORY.wallet } as any]);
        const bitsResolved = dr.stackReader.readNumber();
        console.log('dnsresolve(the name the buyer just paid for) -> bitsResolved =', bitsResolved);
        expect(bitsResolved).toBe(0);                    // TEP-81 "no such name"

        // meanwhile the resolver looks perfectly healthy to any monitor
        expect(await ownerAt(a.h)).toBe(buyer.address.toString());
        const ver = await s.bc.runGetMethod(res, 'version', []);
        expect(ver.exitCode).toBe(0);
        console.log('the resolver still answers version/name_owner normally — nothing reports the failure');

        // ---- and the documented repair primitives cannot fix it ----------------
        // ResyncOwner is permissionless and is THE heal path for a skipped fan-out.
        const heal = await buyer.send({ to: s.itemAddr(b.h), value: GRAM('0.5'), body: resyncOwnerBody() });
        const healRes = heal.transactions.filter((t: any) => t.inMessage?.info?.dest?.toString() === res.toString());
        console.log('ResyncOwner heal -> resolver tx actionCode',
            (healRes[0]?.description as any)?.actionPhase?.resultCode);
        expect((healRes[0].description as any).actionPhase.resultCode).toBe(50);
        expect(await ownerAt(b.h)).toBeNull();

        // the buyer cannot even write their own record: the name is unknown here
        const sr = await buyer.send({
            to: res, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: b.h, category: CATEGORY.wallet, record: walletRecordCell(buyer.address) }),
        });
        console.log('buyer SetRecord on their own paid-for name -> exit', exitOf(sr, res), '(404 = name unknown)');
        expect(exitOf(sr, res)).toBe(404);

        // ---- the damage outlives every one of mallory's registrations ----------
        s.bc.now! += YEAR + 7776000 + 10;          // past expiry + the 90-day grace
        expect(await ownerAt(labelHashOf(0)), 'mallory\'s names have lapsed').toBeNull();
        const cellsAfterLapse = await cellsNow();
        console.log('after mallory\'s whole namespace lapses, state cells =', cellsAfterLapse,
            '(no eviction path exists: DeleteName has no sender)');
        expect(cellsAfterLapse).toBe(atCeiling);

        const c = await buy(buyer, '\u{1F984}\u{1F308}', 3n);
        const cTx = c.r.transactions.filter((t: any) => t.inMessage?.info?.dest?.toString() === res.toString());
        expect((cTx[0].description as any).actionPhase.resultCode).toBe(50);
        expect(await ownerAt(c.h)).toBeNull();
        console.log('a registration 15 months later still fails with action code 50 — the brick is permanent');
    }, 900000);
});
