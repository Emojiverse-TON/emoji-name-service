// R17-SIGNER B. WHAT THE SIGNATURE BINDS, AND WHAT IT DOES NOT.
//
// Corpus, docs.ton.org: "Signed data must include the recipient, else a mempool
// observer swaps `to` and front-runs."  telemint's preimage does not bind the
// bidder either — but telemint makes replay HARMLESS (a second deploy hits an
// initialised item and refunds). Whether the same is true here is a measurement,
// not an argument.
//
// Each field below is varied in isolation, everything else held byte-identical.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, contractAddress, toNano } from '@ton/core';
import {
    deployStack, GRAM, legacyFees, srcSign, srcAttestationHash, SRC, ATT_PURPOSE,
    regNameHash, nameCell, uriSuffixCell, commit, reveal, register, num, bal, g,
    exitOrRefusal, rejectionReason, isAvailable, regOwner, phases, NAMES,
    adminMintBody, adminImportBody, startAuctionBody, cancelAuctionBody,
    updateSignerBody, applySignerBody, signerRotationHash, srcRotationHash,
    keyPairFromSeed, sign, wire, REG_CODE, ITEM_CODE, itemAddress, internal,
} from './_sg';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
} from '../../../wrappers/EmojiRegistrarV4';

describe('R17-SIGNER B — bound vs unbound', () => {
    it('B1 — Reveal: every wire field varied in isolation; which ones the signature catches', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const name = NAMES.a, h = regNameHash(name), content = uriSuffixCell(name);

        // one honest attestation, reused for every mutation.
        // `expect` is the guard that MUST catch the change:
        //   402  = the signature itself (the field is inside the preimage)
        //   NNN  = some other on-chain guard (bound indirectly)
        //   0    = accepted, i.e. the field is genuinely unconstrained
        type Row = { field: string; mutate: (p: any) => void; expect: number };
        const rows: Row[] = [
            { field: '(control — nothing changed)', mutate: () => {}, expect: 0 },
            { field: 'nameHash + rawName (different name)', expect: 402,
              mutate: (p) => { p.name = NAMES.b; p.nameHash = regNameHash(NAMES.b);
                               p.content = uriSuffixCell(NAMES.b); } },
            { field: 'rawName only (nameHash kept)', expect: 439,
              mutate: (p) => { p.rawName = nameCell(NAMES.b); } },
            { field: 'emojiCount (2 -> 3)', expect: 402, mutate: (p) => { p.emojiCount = 3; } },
            { field: 'content / metadata URI', expect: 402,
              mutate: (p) => { p.content = uriSuffixCell('attacker-uri'); } },
            { field: 'sigValidUntil (-1s)', expect: 402, mutate: (p) => { p.sigValidUntil -= 1; } },
            // STILL 0, AND DELIBERATELY SO. R24-1 binds the PAYER, not the
            // recipient: `parties.newOwner` stays unsigned so gifting works (pay
            // from A, deliver to B), and `StartAuction` attests a lot whose owner
            // is a bidder who does not exist yet. See the R24-1 note in the
            // contract for why a recipient-binding is not implementable across
            // the four doors while a sender-binding is.
            { field: 'newOwner  <<< THE RECIPIENT', expect: 0, mutate: (p) => { p.newOwner = p.thirdParty; } },
            { field: 'referrer (payout split)', expect: 0, mutate: (p) => { p.referrer = p.thirdParty; } },
            { field: 'numYears (1 -> 5, price scales)', expect: 0, mutate: (p) => { p.numYears = 5; } },
            { field: 'salt (with matching commitment)', expect: 0, mutate: (p) => { p.salt = 0xbeefn; } },
            { field: 'queryId', expect: 0, mutate: (p) => { p.queryId = 0xdeadn; } },
            // R24-1 INVERTED THIS ROW IN PLACE. It read `expect: 0` — "the sender
            // is genuinely unconstrained" — and that was the finding: the
            // attestation named a name, a door and a ruleset but not a SPENDER,
            // so it was a bearer credential and a harvested signature was
            // spendable by whoever held a matching commitment. The preimage now
            // ends with `.storeAddress(boundSender)`, so a different sender
            // re-derives a different hash and fails the existing
            // `isSignatureValid` -> 402, refunded. Same guard, no new error code.
            { field: 'sender / committer  <<< R24-1', expect: 402, mutate: (p) => { p.swapSender = true; } },
            { field: 'msg value (overpay 5 GRAM)', expect: 0, mutate: (p) => { p.extra = GRAM('5'); } },
        ];

        console.log('\n  field                                    exit/refusal  registered  caught-by         expected');
        for (const row of rows) {
            const st = await deployStack();       // fresh chain per row: no cross-talk
            legacyFees(st.bc);
            const buyer = await st.bc.treasury('buyer');
            const other = await st.bc.treasury('other');
            const p: any = {
                name, nameHash: h, content, emojiCount: 2, numYears: 1, salt: 0x5a17n,
                queryId: 0n, newOwner: buyer.address, referrer: null, rawName: undefined,
                thirdParty: other.address, swapSender: false, extra: 0n,
                sigValidUntil: st.bc.now! + 120 + 1800,
            };
            row.mutate(p);
            const sender = p.swapSender ? other : buyer;
            // The attestation is over the HONEST parameters, always — and since
            // R24-1 that includes the honest PAYER, which is `buyer`. The
            // 'sender / committer' row is exactly the one that spends it from
            // `other`, so binding `sender` here instead of `buyer` would sign the
            // mutation and defeat the row.
            const sig = srcSign(st.signer.secretKey, h, 2, content, st.bc.now! + 120 + 1800,
                                st.registrar, 0n, SRC.PURPOSE.reveal, buyer.address);
            await commit(st, p.nameHash, sender, p.salt);
            st.bc.now! += 120;
            const price = await num(st.bc, st.registrar, 'priceRegister',
                                    [BigInt(p.emojiCount), BigInt(p.numYears)]);
            const { registerOps, revealBody } = await import('../../../tests/_fixture')
                .then(async m => ({ registerOps: m.registerOps,
                                    revealBody: (await import('../../../wrappers/EmojiRegistrarV4')).revealBody }));
            const ops = await registerOps(st.bc, st.registrar, p.name);
            const r = await sender.send({
                to: st.registrar, value: price + ops + GRAM('1') + p.extra,
                body: revealBody({
                    queryId: p.queryId, nameHash: p.nameHash, salt: p.salt,
                    emojiCount: p.emojiCount, numYears: p.numYears,
                    sigValidUntil: p.sigValidUntil, newOwner: p.newOwner, referrer: p.referrer,
                    name: p.name, rawName: p.rawName, content: p.content, signature: sig }),
            });
            const code = exitOrRefusal(r, st.registrar);
            const reg = !(await isAvailable(st.bc, st.registrar, p.nameHash));
            const by = code === 402 ? 'SIGNATURE (bound)'
                     : code === 0 ? 'nothing (UNBOUND)'
                     : `guard ${code}`;
            console.log(`  ${row.field.padEnd(40)} ${String(code).padStart(12)}  ` +
                        `${String(reg).padEnd(10)}  ${by.padEnd(17)} ${row.expect}`);
            expect(code, `${row.field}`).toBe(row.expect);
        }
    });

    // R24-1 FIXED THIS AND THE TEST IS INVERTED IN PLACE.
    //
    // ORIGINAL TITLE: 'B2 — the recipient is unbound: a harvested signature
    // registers the name to the harvester'. It measured the front-runner
    // WINNING: exit 0, owner = FRONT-RUNNER, and the victim's own reveal coming
    // back 405 ERR_NAME_TAKEN. That is the R24-1 finding, and it is now a
    // regression pin for the fix: the preimage ends with
    // `.storeAddress(boundSender)`, so the harvested bytes only verify for the
    // payer they were issued to. The front-runner is refused 402 (refunded, the
    // signature check runs BEFORE the availability check) and the victim gets
    // the name they paid the signer for.
    //
    // The second half of the test is inverted the other way: gifting is
    // DELIBERATELY still open, because R24-1 binds the payer and leaves
    // `newOwner` unsigned. A spender may still name any recipient — they simply
    // have to be the spender the signer named.
    it('B2 — R24-1 REGRESSION PIN: a harvested signature is worthless to the harvester', async () => {
        // Threat model straight out of the corpus: the reveal body is public in
        // the mempool before it lands and public in the block after. An observer
        // who has SPECULATIVELY pre-committed the same nameHash lifts the
        // signature and reveals first. Commitments are hashes, so pre-committing
        // costs 0.1 GRAM and leaks nothing about which name.
        const s = await deployStack();
        legacyFees(s.bc);
        const victim = await s.bc.treasury('victim');
        const front = await s.bc.treasury('frontrunner');
        const name = NAMES.a, h = regNameHash(name), content = uriSuffixCell(name);

        // t0: BOTH parties commit (attacker speculatively, salt of their own)
        await commit(s, h, victim, 0x1111n);
        await commit(s, h, front, 0x2222n);
        s.bc.now! += 120;

        // the signer attests for the victim's purchase
        const until = s.bc.now! + 1800;
        const sig = srcSign(s.signer.secretKey, h, 2, content, until, s.registrar, 0n,
                            SRC.PURPOSE.reveal, victim.address);   // R24-1: for the VICTIM
        console.log(`\n  signer attested (name=${name}, tier=2, uri) for the VICTIM`);
        console.log(`  attestation body is public the moment the victim broadcasts`);

        // the front-runner's transaction lands first, naming ITSELF as newOwner
        const bFront = await bal(s.bc, front.address);
        const r1 = await reveal(s, { who: front, name, nameHash: h, salt: 0x2222n, emojiCount: 2,
                                     sigValidUntil: until, content, signature: sig,
                                     newOwner: front.address });
        const c1 = exitOrRefusal(r1, s.registrar);
        const owner1 = await regOwner(s.bc, s.registrar, h);
        console.log(`  front-runner reveal  -> ${c1}   owner = ${owner1?.equals(front.address) ? 'FRONT-RUNNER' : owner1?.toString()}`);

        // the victim's own reveal now lands
        const bVic = await bal(s.bc, victim.address);
        const r2 = await reveal(s, { who: victim, name, nameHash: h, salt: 0x1111n, emojiCount: 2,
                                     sigValidUntil: until, content, signature: sig,
                                     newOwner: victim.address });
        const c2 = exitOrRefusal(r2, s.registrar);
        const aVic = await bal(s.bc, victim.address);
        console.log(`  victim reveal        -> ${c2} (405 ERR_NAME_TAKEN)  victim net = ${g(aVic - bVic)} GRAM`);
        console.log(`  final owner          = ${(await regOwner(s.bc, s.registrar, h))?.equals(front.address) ? 'FRONT-RUNNER' : 'victim'}`);

        // R24-1: was `expect(c1).toBe(0)` / owner == front-runner / c2 == 405.
        expect(c1, 'the harvester must be refused by the signature itself').toBe(402);
        expect(owner1, 'the front-runner must own nothing').toBe(null);
        expect(c2, 'the victim the signer attested for must get the name').toBe(0);
        expect((await regOwner(s.bc, s.registrar, h))!.equals(victim.address)).toBe(true);

        // ...and the OTHER half of R24-1, stated as plainly: the credential is no
        // longer BEARER, but it is still ARBITRARY-RECIPIENT on purpose. A payer
        // the signer named may deliver the name to anyone — that is gifting, and
        // R24-1 keeps it working by binding the payer instead of the recipient.
        console.log('\n  --- same door, fresh chain: the NAMED payer may still gift ---');
        const s2 = await deployStack();
        legacyFees(s2.bc);
        // (must be the same registrar address for the domain to match)
        expect(s2.registrar.equals(s.registrar)).toBe(true);
        const rando = await s2.bc.treasury('rando');
        const mule = await s2.bc.treasury('mule');
        await commit(s2, h, rando, 0x3333n);
        s2.bc.now! += 120;
        const until2 = s2.bc.now! + 1800;
        const sig2 = srcSign(s2.signer.secretKey, h, 2, content, until2, s2.registrar, 0n,
                             SRC.PURPOSE.reveal, rando.address);
        const r3 = await reveal(s2, { who: rando, name, nameHash: h, salt: 0x3333n, emojiCount: 2,
                                      sigValidUntil: until2, content, signature: sig2,
                                      newOwner: mule.address });
        console.log(`  rando spends it, names MULE as owner -> ${exitOrRefusal(r3, s2.registrar)}, ` +
                    `owner = ${(await regOwner(s2.bc, s2.registrar, h))?.equals(mule.address) ? 'MULE' : '?'}`);
        expect(exitOrRefusal(r3, s2.registrar)).toBe(0);
        expect((await regOwner(s2.bc, s2.registrar, h))!.equals(mule.address)).toBe(true);

        // ...and the control that makes the line above mean something: the SAME
        // gift, spent by anyone other than the payer the signer named, is 402.
        const s3 = await deployStack();
        legacyFees(s3.bc);
        const named = await s3.bc.treasury('rando');
        const thief = await s3.bc.treasury('thief');
        await commit(s3, h, thief, 0x4444n);
        s3.bc.now! += 120;
        const until3 = s3.bc.now! + 1800;
        const sig3 = srcSign(s3.signer.secretKey, h, 2, content, until3, s3.registrar, 0n,
                             SRC.PURPOSE.reveal, named.address);
        const r4 = await reveal(s3, { who: thief, name, nameHash: h, salt: 0x4444n, emojiCount: 2,
                                      sigValidUntil: until3, content, signature: sig3,
                                      newOwner: thief.address });
        console.log(`  a stranger spending the same gift        -> ${exitOrRefusal(r4, s3.registrar)} (402)`);
        expect(exitOrRefusal(r4, s3.registrar)).toBe(402);
        expect(await isAvailable(s3.bc, s3.registrar, h)).toBe(true);
    });

    it('B3 — AdminMint: numYears is unbound, and 0 means PERMANENT', async () => {
        // The signer attests (name, tier, uri). It does NOT attest the term. A
        // one-year promo attestation is a valid preimage for a PERMANENT mint —
        // the one grant the contract can never undo (no renewals, never
        // re-issuable, no SETCODE).
        const s = await deployStack();
        legacyFees(s.bc);
        await wire(s);
        const grantee = await s.bc.treasury('grantee');
        const name = NAMES.a, h = regNameHash(name), content = uriSuffixCell(name);
        const until = s.bc.now! + 1800;
        const sig = srcSign(s.signer.secretKey, h, 2, content, until, s.registrar, 0n,
                            SRC.PURPOSE.adminMint, s.admin.address);
        console.log('\n  signer attests: name=🚀🌙 tier=2 uri=… (intended: a 1-YEAR promo)');
        const r = await s.admin.send({ to: s.registrar, value: GRAM('3'),
            body: adminMintBody({ nameHash: h, emojiCount: 2, numYears: 0, sigValidUntil: until,
                                  owner: grantee.address, name, content, signature: sig }) });
        const code = exitOrRefusal(r, s.registrar);
        const exp = await num(s.bc, s.registrar, 'expiryOf', [h]);
        const perm = await s.bc.runGetMethod(s.registrar, 'isPermanent', [{ type: 'int', value: h } as any])
            .then(x => x.stackReader.readBoolean()).catch(() => null);
        console.log(`  AdminMint(numYears = 0) with that attestation -> ${code}`);
        console.log(`  expiryOf = ${exp} (0xFFFFFFFF = ${0xffffffff}) permanent-getter = ${perm}`);
        console.log(`  owner    = ${(await regOwner(s.bc, s.registrar, h))?.equals(grantee.address) ? 'as-attested-recipient? no such field — admin chose it' : '?'}`);
        expect(code).toBe(0);
        expect(exp).toBe(0xffffffffn);
    });

    it('B4 — AdminImport: owner, expiresAt, isPermanent, isReserved, syncNonce all unbound', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        await wire(s);
        const migrant = await s.bc.treasury('migrant');
        const attacker = await s.bc.treasury('attacker');
        const name = NAMES.a, h = regNameHash(name), content = uriSuffixCell(name);
        const until = s.bc.now! + 1800;
        // ONE attestation, generated in a migration batch for (name, tier, uri)
        const sig = srcSign(s.signer.secretKey, h, 2, content, until, s.registrar, 0n,
                            SRC.PURPOSE.adminImport, s.admin.address);   // R24-1: admin-sent

        console.log('\n  one AdminImport attestation for (🚀🌙, tier 2, uri). Same bytes, five spendings:');
        const variants: [string, any][] = [
            ['honest:  owner=migrant, 300d, not permanent, not reserved, nonce 4',
             { owner: migrant.address, expiresAt: s.bc.now! + 86400 * 300, isPermanent: false,
               isReserved: false, syncNonce: 4 }],
            ['owner   -> attacker', { owner: attacker.address, expiresAt: s.bc.now! + 86400 * 300 }],
            ['expiry  -> +10 years (MAX_TOTAL_TERM)', { owner: migrant.address, expiresAt: s.bc.now! + 315360000 }],
            ['perm    -> isPermanent = true', { owner: migrant.address, expiresAt: s.bc.now! + 86400, isPermanent: true }],
            ['reserved-> isReserved = true', { owner: migrant.address, expiresAt: s.bc.now! + 86400 * 300, isReserved: true }],
            ['nonce   -> 0xFFFFFFFF', { owner: migrant.address, expiresAt: s.bc.now! + 86400 * 300, syncNonce: 0xffffffff }],
        ];
        console.log('  spending                                             exit  expiry        owner');
        for (const [label, v] of variants) {
            const st = await deployStack();
            legacyFees(st.bc);
            await wire(st);
            const m2 = await st.bc.treasury('migrant');
            const a2 = await st.bc.treasury('attacker');
            const u2 = st.bc.now! + 1800;
            const sg = srcSign(st.signer.secretKey, h, 2, content, u2, st.registrar, 0n,
                               SRC.PURPOSE.adminImport, st.admin.address);
            const own = v.owner?.equals(attacker.address) ? a2.address : m2.address;
            const r = await st.admin.send({ to: st.registrar, value: GRAM('3'),
                body: adminImportBody({ nameHash: h, emojiCount: 2,
                    expiresAt: v.expiresAt, isPermanent: v.isPermanent ?? false,
                    isReserved: v.isReserved ?? false, syncNonce: v.syncNonce ?? 0,
                    sigValidUntil: u2, owner: own, name, content, signature: sg }) });
            const code = exitOrRefusal(r, st.registrar);
            const exp = await num(st.bc, st.registrar, 'expiryOf', [h]).catch(() => -1n);
            const ow = await regOwner(st.bc, st.registrar, h);
            console.log(`  ${label.padEnd(52)} ${String(code).padStart(4)}  ${String(exp).padStart(12)}  ` +
                        `${ow?.equals(a2.address) ? 'ATTACKER' : ow ? 'migrant' : '-'}`);
            expect(code).toBe(0);
        }
        console.log('  => the attestation constrains (name, tier, uri). Term, permanence, the reserved');
        console.log('     flag, the sync nonce and the OWNER are all the admin\'s unilateral choice.');
    });

    it('B5 — registrar binding is real, but identical genesis ⇒ identical address ⇒ cross-deployment/chain replay', async () => {
        const a = await deployStack();
        const b = await deployStack();       // a second, independent Blockchain
        console.log(`\n  stack A registrar = ${a.registrar.toString()}`);
        console.log(`  stack B registrar = ${b.registrar.toString()}`);
        console.log(`  identical?          ${a.registrar.equals(b.registrar)}`);
        expect(a.registrar.equals(b.registrar)).toBe(true);

        // A signature made against A verifies on B — same address, same signer key.
        legacyFees(b.bc);
        const buyer = await b.bc.treasury('buyer');
        const name = NAMES.a, h = regNameHash(name), content = uriSuffixCell(name);
        await commit(b, h, buyer);
        b.bc.now! += 120;
        const until = b.bc.now! + 1800;
        const sigForA = srcSign(a.signer.secretKey, h, 2, content, until, a.registrar, 0n,
                                SRC.PURPOSE.reveal, buyer.address);
        const r = await reveal(b, { who: buyer, name, nameHash: h, emojiCount: 2,
                                    sigValidUntil: until, content, signature: sigForA });
        console.log(`  signature minted for A, spent on B -> ${exitOrRefusal(r, b.registrar)}`);
        expect(exitOrRefusal(r, b.registrar)).toBe(0);

        // The address DOES bind the workchain, so a masterchain twin differs.
        const genesis = registrarV2StorageCell({
            admin: a.admin.address,
            config: { feeDestination: a.admin.address, signerPublicKey: a.signer.publicKey,
                      nftCollection: null, prices: DEFAULT_PRICES,
                      commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
                      referralBps: 500, partners: [] },
            resolvers: [],
        });
        const wc0 = contractAddress(0, { code: REG_CODE(), data: genesis });
        const wcM = contractAddress(-1, { code: REG_CODE(), data: genesis });
        console.log(`  same genesis, wc 0  = ${wc0.toString()}`);
        console.log(`  same genesis, wc -1 = ${wcM.toString()}`);
        console.log(`  domain-cell hash differs across wc? ` +
            `${!srcAttestationHash(h, 2, content, until, wc0, 0n, 1, s.admin.address)
                 .equals(srcAttestationHash(h, 2, content, until, wcM, 0n, 1, s.admin.address))}`);
        expect(wc0.hash.equals(wcM.hash)).toBe(true);        // same 256-bit account id
        expect(wc0.equals(wcM)).toBe(false);                 // different address (wc byte)

        // Nothing in the preimage names a CHAIN. Mainnet global_id = -239,
        // testnet = -3; the address is hash(stateInit) and is identical on both.
        console.log('  preimage fields naming a chain/network: NONE (no global_id, no chain tag)');
        console.log('  => testnet-and-mainnet deployments from identical genesis share every');
        console.log('     attestation. The only separator is the SIGNER KEY.');
    });

    it('B6 — cross-domain separation, proved by construction: 4 purposes x 4 doors + rotation', async () => {
        const s0 = await deployStack();
        const h = regNameHash(NAMES.a), content = uriSuffixCell(NAMES.a);
        const until = s0.bc.now! + 1800;
        // 1) the four preimages are pairwise distinct
        // R24-1: one payer across all four rows, so purpose stays the only variable.
        const payerB6 = s0.admin.address;
        const hashes = Object.entries(SRC.PURPOSE).map(([n, p]) =>
            [n, srcAttestationHash(h, 2, content, until, s0.registrar, 0n, p, payerB6).toString('hex')] as const);
        console.log('\n  purpose        preimage hash');
        for (const [n, hh] of hashes) console.log(`  ${n.padEnd(13)} ${hh}`);
        expect(new Set(hashes.map(x => x[1])).size).toBe(4);

        // 2) the rotation domain cannot collide with any attestation: different
        //    domain constant AND a structurally different cell (no ref, 555 bits).
        const rot = srcRotationHash(Buffer.alloc(32, 9), s0.registrar);
        console.log(`  rotation       ${rot.toString('hex')}`);
        const rotCell = beginCell().storeUint(SRC.ROTATION_DOMAIN, 32)
            .storeAddress(s0.registrar).storeUint(0n, 256).endCell();
        console.log(`  rotation cell: ${rotCell.bits.length} bits, ${rotCell.refs.length} refs ` +
                    `(attestation top cell: 592 bits, 1 ref) — no length/shape overlap`);
        expect(rotCell.refs.length).toBe(0);

        // 3) drive the 4x4: sign for purpose P, spend at door D.
        const doors = ['Reveal', 'StartAuction', 'AdminMint', 'AdminImport'] as const;
        const purposes = ['reveal', 'startAuction', 'adminMint', 'adminImport'] as const;
        const grid: Record<string, Record<string, number | undefined>> = {};
        for (const p of purposes) {
            grid[p] = {};
            for (const d of doors) {
                const st = await deployStack();
                legacyFees(st.bc);
                await wire(st);
                const who = await st.bc.treasury('who');
                const u = st.bc.now! + 1800;
                const sg = srcSign(st.signer.secretKey, h, 2, content, u, st.registrar, 0n,
                                   SRC.PURPOSE[p], st.admin.address);
                let code: number | undefined;
                if (d === 'Reveal') {
                    await commit(st, h, who);
                    st.bc.now! += 120;
                    const u2 = st.bc.now! + 1800;
                    const sg2 = srcSign(st.signer.secretKey, h, 2, content, u2, st.registrar, 0n,
                                        SRC.PURPOSE[p], who.address);
                    const r = await reveal(st, { who, name: NAMES.a, nameHash: h, emojiCount: 2,
                                                 sigValidUntil: u2, content, signature: sg2 });
                    code = exitOrRefusal(r, st.registrar);
                } else if (d === 'StartAuction') {
                    const r = await st.admin.send({ to: st.registrar, value: GRAM('2'),
                        body: startAuctionBody({ nameHash: h, emojiCount: 2, numYears: 1,
                            startBid: GRAM('200'), duration: 86400, sigValidUntil: u,
                            name: NAMES.a, content, signature: sg }) });
                    code = exitOrRefusal(r, st.registrar);
                } else if (d === 'AdminMint') {
                    const r = await st.admin.send({ to: st.registrar, value: GRAM('3'),
                        body: adminMintBody({ nameHash: h, emojiCount: 2, numYears: 1,
                            sigValidUntil: u, owner: who.address, name: NAMES.a, content,
                            signature: sg }) });
                    code = exitOrRefusal(r, st.registrar);
                } else {
                    const r = await st.admin.send({ to: st.registrar, value: GRAM('3'),
                        body: adminImportBody({ nameHash: h, emojiCount: 2,
                            expiresAt: st.bc.now! + 86400 * 300, sigValidUntil: u,
                            owner: who.address, name: NAMES.a, content, signature: sg }) });
                    code = exitOrRefusal(r, st.registrar);
                }
                grid[p][d] = code;
            }
        }
        console.log('\n  signed-for \\ spent-at   Reveal  StartAuction  AdminMint  AdminImport');
        for (const p of purposes) {
            console.log(`  ${p.padEnd(22)} ${String(grid[p].Reveal).padStart(6)}  ` +
                        `${String(grid[p].StartAuction).padStart(12)}  ${String(grid[p].AdminMint).padStart(9)}  ` +
                        `${String(grid[p].AdminImport).padStart(11)}`);
        }
        for (const p of purposes) for (const d of doors) {
            const match = (p === 'reveal' && d === 'Reveal') || (p === 'startAuction' && d === 'StartAuction')
                       || (p === 'adminMint' && d === 'AdminMint') || (p === 'adminImport' && d === 'AdminImport');
            expect(grid[p][d], `${p} at ${d}`).toBe(match ? 0 : 402);
        }
        console.log('  diagonal 0, off-diagonal 402 on all 16 cells: R14-1 is CLOSED on this build.');
    });

    it('B7 — the rotation proof is a separate domain: neither preimage is spendable as the other', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const newKp = keyPairFromSeed(Buffer.alloc(32, 11));
        const h = regNameHash(NAMES.a), content = uriSuffixCell(NAMES.a);
        const until = s.bc.now! + 1800;

        // (a) an ATTESTATION offered as the rotation proof
        const att = srcSign(newKp.secretKey, h, 2, content, until, s.registrar, 0n, SRC.PURPOSE.reveal, s.admin.address);
        const r1 = await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: updateSignerBody(newKp.publicKey, att) });
        console.log(`\n  UpdateSigner with an ATTESTATION as proof   -> ${exitOrRefusal(r1, s.registrar)} (402)`);
        expect(exitOrRefusal(r1, s.registrar)).toBe(402);

        // (b) a ROTATION PROOF offered as an attestation. Note the proof is signed
        //     by the NEW key, so also point the registrar's signer at that key to
        //     remove "wrong key" as the reason for refusal.
        const s2 = await deployStack();
        legacyFees(s2.bc);
        const proof = srcRotationHash(s2.signer.publicKey, s2.registrar);
        const proofSig = sign(proof, s2.signer.secretKey);
        const buyer = await s2.bc.treasury('buyer');
        await commit(s2, h, buyer);
        s2.bc.now! += 120;
        const r2 = await reveal(s2, { who: buyer, name: NAMES.a, nameHash: h, emojiCount: 2,
                                      sigValidUntil: s2.bc.now! + 1800, content, signature: proofSig });
        console.log(`  Reveal with a ROTATION PROOF as attestation -> ${exitOrRefusal(r2, s2.registrar)} (402)`);
        expect(exitOrRefusal(r2, s2.registrar)).toBe(402);
        console.log('  ROTATION_DOMAIN 0x454E5302 vs ATTESTATION_DOMAIN 0x454E5301, and the rotation');
        console.log('  cell has no ref — the two preimages cannot be the same 256-bit digest.');
    });
});
