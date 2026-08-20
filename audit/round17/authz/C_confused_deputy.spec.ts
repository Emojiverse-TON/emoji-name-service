// R17/authz C — CONFUSED DEPUTY (TOB-MSIG-6/7) AND SELF-ADDRESSING.
//
// TOB-MSIG-6: a privileged contract induced to send messages that authenticate
// as itself. This system has three such couplings by construction:
//   registrar   is `minter` on the collection
//   collection  is `collection` on every item
//   registrar   is `registrar` on every resolver
// and FIVE admin setters that write one of those addresses with no check that
// the value is not the writer's own address (or a sibling's).
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    deployStack, GRAM, YEAR, legacyFees, drive, sendFrom, num, bal, g, stateHash,
    register, wire, NAMES, R, N, V, regNameHash, uriSuffixCell, attest, ATT_PURPOSE,
    sigUntil, exitOf, exitOrRefusal, registerOps, Labels, printSends, sendsOf, phasesOf,
} from './_authz';

describe('R17-C · confused deputy / self-addressing', () => {

    it('C1 SELF-REFERENTIAL POINTERS: which setters accept the writer\'s own address?', async () => {
        const s = await deployStack({ withResolver: true });
        const bc = s.bc;
        legacyFees(bc);
        const snap = bc.snapshot();
        type T = [string, Address, Address, Cell, string];
        const cases: T[] = [
            ['reg.SetNftCollection(registrar)',  s.admin.address, s.registrar,  R.setNftCollectionBody(s.registrar), 'self'],
            ['reg.SetNftCollection(resolver)',   s.admin.address, s.registrar,  R.setNftCollectionBody(s.resolver),  'sibling'],
            ['reg.SetFeeDestination(registrar)', s.admin.address, s.registrar,  R.setFeeDestinationBody(s.registrar), 'self'],
            ['reg.SetFeeDestination(collection)',s.admin.address, s.registrar,  R.setFeeDestinationBody(s.collection), 'sibling'],
            ['reg.AddResolver(registrar)',       s.admin.address, s.registrar,  R.addResolverBody(s.registrar), 'self'],
            ['reg.AddResolver(collection)',      s.admin.address, s.registrar,  R.addResolverBody(s.collection), 'sibling'],
            ['reg.SetPartner(registrar,1000)',   s.admin.address, s.registrar,  R.setPartnerBody(s.registrar, 1000), 'self'],
            ['reg.SetReferrerRate(registrar)',   s.admin.address, s.registrar,  R.setReferrerRateBody(s.registrar, 3000), 'self'],
            ['reg.InitiateAdminTransfer(reg)',   s.admin.address, s.registrar,  R.initiateAdminTransferBody(s.registrar), 'self'],
            ['col.SetMinter(collection)',        s.admin.address, s.collection, N.setMinterBody(s.collection), 'self'],
            ['col.SetResolver(collection)',      s.admin.address, s.collection, N.setResolverBody(s.collection), 'self'],
            ['col.ChangeAdmin(collection)',      s.admin.address, s.collection, N.changeAdminBody(s.collection), 'self'],
            ['res.SetRegistrar(resolver)',       s.admin.address, s.resolver,   V.setResolverRegistrarBody(s.resolver), 'self'],
            ['res.ChangeAdmin(resolver)',        s.admin.address, s.resolver,   V.resolverChangeAdminBody(s.resolver), 'self'],
        ];
        console.log('\n  setter                              | kind    | exit | storage written');
        console.log('  ------------------------------------+---------+------+----------------');
        const accepted: string[] = [];
        for (const [label, from, to, body, kind] of cases) {
            await bc.loadFrom(snap);
            const d = await drive(bc, from, to, GRAM('0.3'), body);
            console.log(`  ${label.padEnd(35)} | ${kind.padEnd(7)} | ${String(d.exit).padStart(4)} | ${d.changed}`);
            if (d.exit === 0 && d.changed) accepted.push(label);
        }
        console.log('\n  ACCEPTED SELF/SIBLING POINTERS:', accepted);
        expect(accepted.length).toBeGreaterThan(0);   // documentary, not a pass/fail gate
    }, 300000);

    it('C2 nftCollection == registrar: every registration becomes a self-refund ping-pong', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const alice = await bc.treasury('alice');
        // the V7-18b carve-out: first wiring is always allowed, so this lands.
        const w = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'),
            R.setNftCollectionBody(s.registrar));
        expect(w.exit).toBe(0);
        console.log('  SetNftCollection(registrar) accepted, exit', w.exit);

        const L = new Labels().add(s.registrar, 'registrar').add(alice.address, 'alice')
                              .add(s.collection, 'collection');
        const before = await bal(bc, s.registrar);
        const { h, r } = await register(s, NAMES.A, 2, alice);
        const after = await bal(bc, s.registrar);
        const ops = sendsOf(r, L);
        const selfSends = ops.filter(x => x.src === 'registrar' && x.dest === 'registrar');
        console.log(`  registration produced ${r.transactions.length} transactions`);
        console.log(`  registrar->registrar messages: ${selfSends.length}`);
        console.log(`  ops seen: ${[...new Set(selfSends.map(x => x.op))].join(', ')}`);
        console.log(`  registrar balance delta ${g(after - before)}`);
        // the name IS registered, the NFT never exists, and the mint value is burned
        expect(await num(bc, s.registrar, 'isRegistered', [h])).toBe(-1n);
        expect(selfSends.length).toBeGreaterThan(2);
        const itemState = (await bc.getContract(s.itemAddr(h))).accountState as any;
        console.log('  item account state:', itemState?.type ?? 'none');

        // and now V7-18b's own gate has closed behind the mistake: totalNames > 0,
        // so the pointer can never be corrected.
        console.log('  totalNames:', (await num(bc, s.registrar, 'totalNames')).toString());
        const fix = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'),
            R.setNftCollectionBody(s.collection));
        console.log(`  SetNftCollection(the REAL collection) to repair it: exit ${fix.exit} changed=${fix.changed}`);
        expect(fix.exit).toBe(405);
        const ad = await drive(bc, alice.address, s.registrar, GRAM('0.2'), R.adoptItemBody(h));
        console.log(`  AdoptItem heal: registrar exit ${ad.exit}, txs ${ad.txs} `
            + '(it re-enters the same ping-pong)');
        console.log('  => one wrong address at bootstrap is PERMANENT and silent: names sell, no NFT');
        console.log('     ever exists, and every repair op burns its own value in the loop.');
    }, 300000);

    it('C3 the ping-pong is unbounded in the value it burns (317 tx / GRAM)', async () => {
        const s = await deployStack({ withResolver: false, withCollection: false });
        const bc = s.bc;
        legacyFees(bc);
        const snap = bc.snapshot();
        const body = beginCell().storeUint(0x7e3a11c5, 32).storeUint(0, 64)
            .storeUint(999, 32).endCell();
        console.log('\n  value(GRAM) | transactions | registrar balance delta');
        for (const v of ['0.01', '0.05', '0.2', '1']) {
            await bc.loadFrom(snap);
            const before = await bal(bc, s.registrar);
            const res = await sendFrom(bc, s.registrar, s.registrar, GRAM(v), body);
            const after = await bal(bc, s.registrar);
            console.log(`  ${v.padStart(11)} | ${String(res.transactions.length).padStart(12)} `
                + `| ${g(after - before)}`);
            expect(res.transactions.length).toBeGreaterThan(1);
        }
        console.log('  (value is fully consumed as gas; every hop is a real on-chain tx)');
    }, 300000);

    it('C4 feeDestination = a sibling contract: WithdrawFees strands the treasury', async () => {
        const s = await deployStack({ withResolver: true });
        const bc = s.bc;
        legacyFees(bc);
        const alice = await bc.treasury('alice');
        await wire(s);
        await register(s, NAMES.A, 2, alice);
        const free = await num(bc, s.registrar, 'freeBalance');
        console.log('  freeBalance before:', g(free));
        for (const [label, dest] of [['collection', s.collection], ['resolver', s.resolver]] as [string, Address][]) {
            const snap = bc.snapshot();
            const set = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setFeeDestinationBody(dest));
            expect(set.exit).toBe(0);
            const before = await bal(bc, dest);
            const amt = free / 2n;
            const wres = await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'),
                R.withdrawFeesBody(amt, s.admin.address));
            const after = await bal(bc, dest);
            console.log(`  SetFeeDestination(${label}) -> WithdrawFees(${g(amt)}): `
                + `registrar exit ${exitOf(wres, s.registrar)}, ${label} received ${g(after - before)}`);
            expect(after - before).toBeGreaterThan(0n);
            await bc.loadFrom(snap);
        }
        console.log('  NOTE: neither the collection nor the resolver has ANY op that sends its own');
        console.log('  balance out. The whole withdrawal is permanently stranded on receipt.');
    }, 300000);

    it('C5 every permissionless op, and what the privileged contract it drives emits', async () => {
        const s = await deployStack({ withResolver: true });
        const bc = s.bc;
        legacyFees(bc);
        const mallory = await bc.treasury('mallory');
        const alice   = await bc.treasury('alice');
        await wire(s);
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.addResolverBody(s.resolver) });
        const { h } = await register(s, NAMES.A, 2, alice);
        const item = s.itemAddr(h);
        // a stale commitment to sweep
        const victim = R.commitmentHash(h, 4242n, alice.address);
        await alice.send({ to: s.registrar, value: GRAM('0.15'), body: R.commitBody(victim) });
        // an auction that can be settled
        const hAuc = regNameHash(NAMES.S1);
        {
            const c = uriSuffixCell(NAMES.S1);
            const sig = attest(hAuc, 1, c, s.signer.secretKey, sigUntil(bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
            await s.admin.send({ to: s.registrar, value: GRAM('1'),
                body: R.startAuctionBody({ nameHash: hAuc, emojiCount: 1, numYears: 1,
                    startBid: R.MIN_AUCTION_START_BID, duration: 21600,
                    sigValidUntil: sigUntil(bc), name: NAMES.S1, content: c, signature: sig }) });
        }
        await alice.send({ to: s.registrar, value: R.MIN_AUCTION_START_BID, body: R.placeBidBody(hAuc) });
        // a staged signer
        const { keyPairFromSeed } = await import('@ton/crypto');
        const nk = keyPairFromSeed(Buffer.alloc(32, 3));
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: R.updateSignerBody(nk.publicKey, R.signSignerRotation(nk.secretKey, nk.publicKey, s.registrar)) });
        bc.now! += 172800 + 100;
        const snap = bc.snapshot();

        const L = new Labels().add(s.registrar, 'registrar').add(s.collection, 'collection')
            .add(s.resolver, 'resolver').add(item, 'item').add(mallory.address, 'mallory')
            .add(alice.address, 'alice').add(s.admin.address, 'admin');

        const cases: [string, Address, Cell, bigint][] = [
            ['SweepCommitment', s.registrar, R.sweepCommitmentBody(victim),          GRAM('0.05')],
            ['PushTerm',        s.registrar, R.pushTermBody(h),                      GRAM('0.1')],
            ['AdoptItem',       s.registrar, R.adoptItemBody(h),                     GRAM('0.15')],
            ['SettleAuction',   s.registrar, R.settleAuctionBody(hAuc),              GRAM('0.3')],
            ['ApplySigner',     s.registrar, R.applySignerBody(),                    GRAM('0.3')],
            ['ResyncOwner',     item,        N.resyncOwnerBody(),                    GRAM('0.3')],
        ];
        console.log('\n  === permissionless op -> emissions from a privileged sender ===');
        for (const [label, to, body, value] of cases) {
            await bc.loadFrom(snap);
            const res = await sendFrom(bc, mallory.address, to, value, body);
            console.log(`\n  [${label}] driver=mallory target=${L.of(to)} `
                + `exit=${exitOrRefusal(res, to)} txs=${res.transactions.length}`);
            printSends(label, res, L);
        }
    }, 600000);

    it('C6 AdoptItem cannot seize a live, in-sync name (R14-3 nonce partition)', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const mallory = await bc.treasury('mallory');
        const alice   = await bc.treasury('alice');
        const bob     = await bc.treasury('bob');
        await wire(s);
        const { h } = await register(s, NAMES.A, 2, alice);
        const item = s.itemAddr(h);
        // alice sells the NFT to bob; the registry follows via OwnerSynced
        await alice.send({ to: item, value: GRAM('0.5'),
            body: N.transferBody({ newOwner: bob.address, responseDestination: bob.address, forwardAmount: 0n }) });
        const regOwner = (await bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
            .stackReader.readAddress();
        console.log('  after sale, registry owner =', regOwner.toString() === bob.address.toString() ? 'bob' : 'alice');
        expect(regOwner.toString()).toBe(bob.address.toString());
        // mallory now tries the sale-reversal: adopt from `names`
        const res = await sendFrom(bc, mallory.address, s.registrar, GRAM('0.2'), R.adoptItemBody(h));
        const itemOwner = (await bc.runGetMethod(item, 'get_nft_data', [])).stackReader;
        itemOwner.readBoolean(); itemOwner.readBigNumber(); itemOwner.readAddress();
        const io = itemOwner.readAddressOpt()!;
        console.log('  after AdoptItem: registrar exit', exitOrRefusal(res, s.registrar),
                    ' item exit', exitOf(res, item),
                    ' item owner =', io.toString() === bob.address.toString() ? 'bob' : 'alice');
        expect(io.toString()).toBe(bob.address.toString());
    }, 300000);

    it('C7 collection admin can inflate an item term the registrar can never pull back', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const alice = await bc.treasury('alice');
        const colAdmin = await bc.treasury('coladmin');
        await wire(s);
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: N.changeAdminBody(colAdmin.address) });
        await colAdmin.send({ to: s.collection, value: GRAM('0.3'), body: N.lockHandoverBody() });
        const { h } = await register(s, NAMES.A, 2, alice);
        const item = s.itemAddr(h);
        const t0 = (await bc.runGetMethod(item, 'get_name_record', [])).stackReader.readNumber();
        const regExp = Number(await num(bc, s.registrar, 'expiryOf', [h]));
        console.log(`  registry expiry ${regExp}   item expiry ${t0}   (equal: ${regExp === t0})`);

        // R9-5 gated the PERMANENT sentinel on minter origin. The finite horizon
        // is still admin-writable, instantly, with no lock and no timelock.
        const far = bc.now! + 10 * YEAR;      // MAX_TOTAL_TERM
        const d = await drive(bc, colAdmin.address, s.collection, GRAM('0.3'),
            N.updateExpiryBody({ nameHash: h, newExpiresAt: far, syncNonce: 1 }));
        const t1 = (await bc.runGetMethod(item, 'get_name_record', [])).stackReader.readNumber();
        console.log(`  UpdateExpiryReq(now+10y) from COLLECTION ADMIN: collection exit ${d.exit}, `
            + `item expiry ${t0} -> ${t1} (+${((t1 - t0) / 31536000).toFixed(2)} years)`);
        expect(t1).toBeGreaterThan(t0);

        // the registrar cannot pull it back: PushTerm is extend-only at the item
        const p = await sendFrom(bc, alice.address, s.registrar, GRAM('0.2'), R.pushTermBody(h));
        const t2 = (await bc.runGetMethod(item, 'get_name_record', [])).stackReader.readNumber();
        console.log(`  PushTerm heal: registrar exit ${exitOrRefusal(p, s.registrar)}, `
            + `item exit ${exitOf(p, item)}, item expiry now ${t2} (unchanged: ${t2 === t1})`);
        expect(t2).toBe(t1);

        // consequence: past the REGISTRY term + grace the name is free, but the
        // item still answers dnsresolve for the lapsed holder and is transferable.
        bc.now! = regExp + 7776000 + 60;
        const avail = await num(bc, s.registrar, 'isAvailable', [h]);
        const rec = (await bc.runGetMethod(item, 'get_name_record', [])).stackReader;
        rec.readNumber(); rec.readBoolean();
        const inGrace = rec.readBoolean();
        console.log(`  past registry expiry+grace: registrar isAvailable=${avail !== 0n}, `
            + `item still isWithinGrace=${inGrace}`);
        const bob = await bc.treasury('bob');
        const tr = await sendFrom(bc, alice.address, item, GRAM('0.5'),
            N.transferBody({ newOwner: bob.address, responseDestination: bob.address, forwardAmount: 0n }));
        console.log(`  lapsed holder can still SELL the NFT: item exit ${exitOf(tr, item)}`);
        expect(avail).not.toBe(0n);
        expect(inGrace).toBe(true);
        expect(exitOf(tr, item)).toBe(0);

        // ...and the marketplace buyer of that NFT loses it the moment anyone
        // registers the name honestly: issueName mints AUTHORITATIVE, which is the
        // one path that skips the item's ERR_STILL_VALID reassign guard (R7-10).
        const carol = await bc.treasury('carol');
        const { h: h2, r: rr } = await register(s, NAMES.A, 2, carol);
        expect(h2).toBe(h);
        const d2 = await bc.runGetMethod(item, 'get_nft_data', []);
        d2.stackReader.readBoolean(); d2.stackReader.readBigNumber(); d2.stackReader.readAddress();
        const nowOwner = d2.stackReader.readAddressOpt()!;
        console.log(`  carol registers the lapsed name: reveal verdict ${exitOrRefusal(rr, s.registrar)};`
            + ` the NFT bob just bought is reassigned to carol: ${nowOwner.toString() === carol.address.toString()}`);
        expect(nowOwner.toString()).toBe(carol.address.toString());
    }, 300000);
});
