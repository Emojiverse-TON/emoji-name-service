// R17-SIGNER A. THE EXACT SIGNED PREIMAGE, RECONSTRUCTED FROM THE CONTRACT SOURCE.
//
// Corpus: "Signed data must include the recipient"; telemint's
// check_signature(slice_hash(cs), sig, pk) + subwallet_id + valid_since/valid_till.
//
// Everything here is derived from contracts/emoji_registrar_v4.tolk only. The
// wrapper, the docs and the scripts are then diffed AGAINST it — never the other
// way round.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { readFileSync } from 'fs';
import {
    deployStack, GRAM, legacyFees, srcAttestationHash, srcAttestationCell,
    srcAttestationDomainCell, srcRotationHash, docsAttestationHash, srcSign,
    attestationHashV2, signerRotationHash, SRC, ATT_PURPOSE, ATTESTATION_DOMAIN,
    ROTATION_DOMAIN, regNameHash, uriSuffixCell, commit, reveal, num,
    exitOrRefusal, rejectionReason, isAvailable, NAMES, sign, signVerify,
} from './_sg';

const REG_SRC = readFileSync('contracts/emoji_registrar_v4.tolk', 'utf-8');

describe('R17-SIGNER A — the preimage', () => {
    it('A1 — byte-exact layout of attestationHash(), read out of the source', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const h = regNameHash(NAMES.a);
        const content = uriSuffixCell(NAMES.a);
        const until = s.bc.now! + 1800;

        // R24-1: the domain cell gained `boundSender` at its END. Anyone will do
        // here — this test is about the LAYOUT, and a treasury address is the
        // same 267 bits as a wallet's.
        const payer = (await s.bc.treasury('a1payer')).address;
        const dom = srcAttestationDomainCell(s.registrar, 0n, SRC.PURPOSE.reveal, payer);
        const top = srcAttestationCell(h, 2, BigInt('0x' + content.hash().toString('hex')),
                                       until, s.registrar, 0n, SRC.PURPOSE.reveal, payer);

        console.log('\n  ---- DOMAIN CELL (the ref) ----');
        console.log('   off  bits  field');
        console.log('     0    32  ATTESTATION_DOMAIN = 0x454E5303 ("ENS\\x03")   [R24-1, was ...5301]');
        console.log('    32   267  contract.getAddress()  [addr_std: 2b tag + 1b anycast + 8b wc + 256b hash]');
        console.log('   299   256  normalizationPolicyHash');
        console.log('   555     8  purpose  (1 reveal / 2 startAuction / 3 adminMint / 4 adminImport)');
        console.log('   563   267  boundSender  [R24-1: the PAYER, same addr_std encoding]');
        console.log(`   ---   ---  total = ${dom.bits.length} bits, ${dom.refs.length} refs, depth ${dom.depth}`);
        console.log('  ---- TOP CELL (the hashed cell) ----');
        console.log('     0   256  nameHash        (sha256 over rawName DATA BITS)');
        console.log('   256    16  emojiCount');
        console.log('   272   256  contentHash     (cell hash of the TEP-64 content cell)');
        console.log('   528    64  sigValidUntil   (unix seconds, absolute)');
        console.log('   592     -  ^domain');
        console.log(`   ---   ---  total = ${top.bits.length} bits, ${top.refs.length} refs, depth ${top.depth}`);
        console.log(`  hash primitive: CELL REPR HASH (.hash()), NOT slice_hash / bitsHash`);
        console.log(`  verify:         isSignatureValid(h, sig, cfg.signerPublicKey)  -> CHKSIGNU (Ed25519)`);
        console.log(`  preimage hash = 0x${top.hash().toString('hex')}`);

        // R24-1: 563 -> 830 bits. The domain cell absorbed a 267-bit address and
        // is still 193 bits under the 1023-bit ceiling; the TOP cell is unchanged,
        // which is why no message body moved.
        expect(dom.bits.length).toBe(830);
        expect(dom.refs.length).toBe(0);
        expect(top.bits.length).toBe(592);
        expect(top.refs.length).toBe(1);
        // the source constant, spelled out of the file rather than trusted
        expect(REG_SRC).toContain('const ATTESTATION_DOMAIN: int = 0x454E5303;');
        expect(REG_SRC).toContain('const MAX_SIG_WINDOW: int = 3600;');
        expect(REG_SRC).toContain('const ROTATION_DOMAIN: int = 0x454E5302;');
    });

    it('A2 — the source reconstruction is what the CHAIN accepts (end to end)', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        const h = regNameHash(NAMES.a), content = uriSuffixCell(NAMES.a);
        await commit(s, h, buyer);
        s.bc.now! += 120;
        const until = s.bc.now! + 1800;
        // signature produced ONLY from the source transcription
        const sig = srcSign(s.signer.secretKey, h, 2, content, until, s.registrar, 0n,
                            SRC.PURPOSE.reveal, buyer.address);
        const r = await reveal(s, { who: buyer, name: NAMES.a, nameHash: h, emojiCount: 2,
                                    sigValidUntil: until, content, signature: sig });
        const code = exitOrRefusal(r, s.registrar);
        console.log(`\n  source-built signature accepted?  exit/refusal = ${code}`);
        console.log(`  name available after = ${await isAvailable(s.bc, s.registrar, h)}`);
        expect(code).toBe(0);
    });

    it('A3 — wrapper `attestationHashV2` is byte-identical to the source (all 4 purposes)', async () => {
        const s = await deployStack();
        const h = regNameHash(NAMES.a), content = uriSuffixCell(NAMES.a);
        const until = s.bc.now! + 900;
        // R24-1: both sides get the SAME bound sender, so the only variable
        // across the four rows stays the purpose byte.
        const payerA3 = (await s.bc.treasury('a3payer')).address;
        console.log('\n  purpose         src hash                                                          wrapper == src');
        for (const [name, p] of Object.entries(SRC.PURPOSE)) {
            const a = srcAttestationHash(h, 2, content, until, s.registrar, 0x1234n, p, payerA3);
            const b = attestationHashV2(h, 2, content, until, s.registrar, payerA3, 0x1234n, p);
            console.log(`  ${name.padEnd(14)} 0x${a.toString('hex').slice(0, 32)}…  ${a.equals(b)}`);
            expect(a.equals(b)).toBe(true);
            expect((ATT_PURPOSE as any)[name]).toBe(p);
        }
        expect(ATTESTATION_DOMAIN).toBe(SRC.ATTESTATION_DOMAIN);
        expect(ROTATION_DOMAIN).toBe(SRC.ROTATION_DOMAIN);
        // rotation domain too
        const nk = Buffer.alloc(32, 9);
        expect(srcRotationHash(nk, s.registrar).equals(signerRotationHash(nk, s.registrar))).toBe(true);
        console.log(`  signerRotationHash wrapper == src: true`);
    });

    // R16-11 WAS FIXED IN R24 AND THIS TEST IS INVERTED IN PLACE.
    //
    // ORIGINAL TITLE: 'A4 — R16-11 CONFIRMED: the docs preimage (no purpose byte)
    // is rejected on all four doors'. It measured that a signer built from
    // docs/FRONTEND_TOUCHPOINTS.md §11 produced a hash the chain refused with 402
    // everywhere, because §11 published a domain cell with no `purpose` byte.
    //
    // R24 rewrote §11 to publish the REAL preimage — domain tag 0x454E5303, the
    // registrar address, the policy hash, `purpose:8`, and R24-1's `boundSender`
    // — and `docsAttestationHash` in _sg.ts is an independent transcription of
    // that markdown. So the assertion flips from "refused everywhere" to
    // "accepted everywhere", and the test keeps its full strength: it still
    // drives all four doors, and any future drift between §11 and the contract
    // turns every row back into a 402. The 402 rows are kept as an explicit
    // negative control at the end, using the OLD (purposeless) domain cell, so
    // "everything is accepted" cannot pass by accident.
    it('A4 — R16-11 FIXED: a signer built from docs §11 is accepted on all four doors', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        const h = regNameHash(NAMES.a), content = uriSuffixCell(NAMES.a);
        const until0 = s.bc.now! + 1800;
        const docsH = docsAttestationHash(h, 2, content, until0, s.registrar, 0n,
                                          SRC.PURPOSE.reveal, buyer.address);
        const srcH = srcAttestationHash(h, 2, content, until0, s.registrar, 0n, SRC.PURPOSE.reveal,
                                        buyer.address);
        console.log(`\n  docs §11 preimage hash  = 0x${docsH.toString('hex')}`);
        console.log(`  contract preimage hash  = 0x${srcH.toString('hex')}`);
        console.log(`  identical?              = ${docsH.equals(srcH)}   (both 830-bit domain cells)`);
        expect(docsH.equals(srcH), 'docs §11 must publish the preimage the chain uses').toBe(true);

        // 1) Reveal — refunds
        await commit(s, h, buyer);
        s.bc.now! += 120;
        const until = s.bc.now! + 1800;
        const docsSig = sign(docsAttestationHash(h, 2, content, until, s.registrar, 0n,
                                                 SRC.PURPOSE.reveal, buyer.address),
                             s.signer.secretKey);
        const r1 = await reveal(s, { who: buyer, name: NAMES.a, nameHash: h, emojiCount: 2,
                                     sigValidUntil: until, content, signature: docsSig });
        const c1 = exitOrRefusal(r1, s.registrar);
        console.log(`  Reveal       with docs-built signature -> ${c1} (0 = accepted)`);
        expect(c1).toBe(0);

        // 2) StartAuction — throws
        const { startAuctionBody } = await import('../../../wrappers/EmojiRegistrarV4');
        const hB = regNameHash(NAMES.b), cB = uriSuffixCell(NAMES.b);
        const u2 = s.bc.now! + 1800;
        const r2 = await s.admin.send({ to: s.registrar, value: GRAM('2'),
            body: startAuctionBody({ nameHash: hB, emojiCount: 2, numYears: 1,
                startBid: GRAM('200'), duration: 86400, sigValidUntil: u2,
                name: NAMES.b, content: cB,
                signature: sign(docsAttestationHash(hB, 2, cB, u2, s.registrar, 0n,
                                                    SRC.PURPOSE.startAuction, s.admin.address),
                                s.signer.secretKey) }) });
        const c2 = exitOrRefusal(r2, s.registrar);
        console.log(`  StartAuction with docs-built signature -> ${c2}`);
        expect(c2).toBe(0);

        // 3) AdminMint — throws
        const { adminMintBody, adminImportBody } = await import('../../../wrappers/EmojiRegistrarV4');
        const hC = regNameHash(NAMES.c), cC = uriSuffixCell(NAMES.c);
        const u3 = s.bc.now! + 1800;
        const r3 = await s.admin.send({ to: s.registrar, value: GRAM('2'),
            body: adminMintBody({ nameHash: hC, emojiCount: 2, numYears: 1, sigValidUntil: u3,
                owner: buyer.address, name: NAMES.c, content: cC,
                signature: sign(docsAttestationHash(hC, 2, cC, u3, s.registrar, 0n,
                                                    SRC.PURPOSE.adminMint, s.admin.address),
                                s.signer.secretKey) }) });
        const c3 = exitOrRefusal(r3, s.registrar);
        console.log(`  AdminMint    with docs-built signature -> ${c3}`);
        expect(c3).toBe(0);

        // 4) AdminImport — throws
        const hD = regNameHash(NAMES.d), cD = uriSuffixCell(NAMES.d);
        const u4 = s.bc.now! + 1800;
        const r4 = await s.admin.send({ to: s.registrar, value: GRAM('2'),
            body: adminImportBody({ nameHash: hD, emojiCount: 2, expiresAt: s.bc.now! + 86400 * 300,
                sigValidUntil: u4, owner: buyer.address, name: NAMES.d, content: cD,
                signature: sign(docsAttestationHash(hD, 2, cD, u4, s.registrar, 0n,
                                                    SRC.PURPOSE.adminImport, s.admin.address),
                                s.signer.secretKey) }) });
        const c4 = exitOrRefusal(r4, s.registrar);
        console.log(`  AdminImport  with docs-built signature -> ${c4}`);
        expect(c4).toBe(0);
        console.log('\n  => a signer built from docs/FRONTEND_TOUCHPOINTS.md §11 now works on all four doors.');

        // NEGATIVE CONTROL, so the four zeroes above cannot be "everything passes".
        // This is the OLD §11 domain cell — 0x454E5301, no purpose, no bound
        // sender — i.e. exactly what R16-11 measured, rebuilt here by hand.
        const hE = regNameHash(NAMES.e), cE = uriSuffixCell(NAMES.e);
        const buyerE = await s.bc.treasury('buyerE');
        await commit(s, hE, buyerE);
        s.bc.now! += 120;
        const u5 = s.bc.now! + 1800;
        const oldDomain = beginCell()
            .storeUint(0x454e5301, 32).storeAddress(s.registrar).storeUint(0n, 256).endCell();
        const oldPreimage = beginCell()
            .storeUint(hE, 256).storeUint(2, 16)
            .storeUint(BigInt('0x' + cE.hash().toString('hex')), 256)
            .storeUint(u5, 64).storeRef(oldDomain).endCell().hash();
        const r5 = await reveal(s, { who: buyerE, name: NAMES.e, nameHash: hE, emojiCount: 2,
                                     sigValidUntil: u5, content: cE,
                                     signature: sign(oldPreimage, s.signer.secretKey) });
        console.log(`  control: the PRE-R24 §11 preimage -> ${exitOrRefusal(r5, s.registrar)} (402, refunded)`);
        expect(exitOrRefusal(r5, s.registrar), 'the old docs preimage must still fail').toBe(402);
    });

    it('A5 — doc/code corpus scan: where the purpose byte is and is not published', () => {
        const files = [
            'docs/FRONTEND_TOUCHPOINTS.md', 'docs/MIGRATION_RUNBOOK.md',
            'docs/LOCALNET_RUN_R16.md', 'docs/LOCALNET_R16_ADDENDUM.md',
            'docs/LOCALNET_DRESS_REHEARSAL.md', 'docs/LAUNCH_READINESS.md',
            'docs/VERCEL_NFT_PIPELINE.md', 'docs/NORMALIZATION_SPEC.md',
            'docs/WALLET_INTEGRATION.md', 'docs/INTEGRATION_FLEXIBILITY.md',
            'docs/AUDIT_CHANGELOG.md', 'docs/V7_FINDINGS.md', 'README_BACKEND.md',
            'STATUS.md', 'README.md',
        ];
        console.log('\n  file                                  ATT_PURPOSE  "purpose"  preimage-block  attestationHashV2');
        let publishedPreimage: string[] = [];
        for (const f of files) {
            let t = '';
            try { t = readFileSync(f, 'utf-8'); } catch { continue; }
            const hasConst = t.includes('ATT_PURPOSE');
            const hasWord = /purpose/i.test(t);
            const hasBlock = /nameHash:256/.test(t);
            const hasCall = /attestationHashV2/.test(t);
            if (hasBlock) publishedPreimage.push(f);
            console.log(`  ${f.padEnd(38)} ${String(hasConst).padEnd(12)} ${String(hasWord).padEnd(10)} ` +
                        `${String(hasBlock).padEnd(15)} ${hasCall}`);
        }
        console.log(`\n  documents publishing a preimage block: ${publishedPreimage.join(', ') || '(none)'}`);
        const ft = readFileSync('docs/FRONTEND_TOUCHPOINTS.md', 'utf-8');
        // R24 retitled the block ("is now" -> "is:"), so the marker moved with it.
        const block = ft.slice(ft.indexOf('The attestation preimage is'),
                               ft.indexOf('The signer must:'));
        expect(block.length, '§11 preimage block not found — the marker moved').toBeGreaterThan(200);
        console.log('  --- verbatim, docs/FRONTEND_TOUCHPOINTS.md §11 ---');
        console.log(block.split('\n').map(l => '  | ' + l).join('\n'));
        // R24 INVERTS BOTH OF THESE. They pinned that §11 named neither the
        // constant nor the field — the R16-11 finding. §11 now publishes both
        // (and R24-1's `boundSender`), so the pins flip: the document has to keep
        // naming them, or a third-party signer silently builds a 402.
        expect(ft.includes('ATT_PURPOSE'), '§11 must name the purpose constant').toBe(true);
        expect(block.includes('purpose'), '§11 must document the purpose byte').toBe(true);
        expect(block.includes('boundSender'), '§11 must document R24-1 payer binding').toBe(true);
        // R16 claimed NO document contains the string. Two localnet docs now do.
        const withConst = files.filter(f => {
            try { return readFileSync(f, 'utf-8').includes('ATT_PURPOSE'); } catch { return false; }
        });
        console.log(`  docs that DO name ATT_PURPOSE: ${withConst.join(', ') || '(none)'}`);
    });

    it('A6 — scripts/ scan: does any shipped script build an attestation, and with which purpose?', () => {
        const { readdirSync } = require('fs') as typeof import('fs');
        const names = readdirSync('scripts').filter(f => f.endsWith('.ts') || f.endsWith('.mjs'));
        console.log('\n  script                          signAttestationV2  attestationHashV2  ATT_PURPOSE  sigValidUntil  sigUntil()');
        const hits: string[] = [];
        for (const f of names) {
            const t = readFileSync(`scripts/${f}`, 'utf-8');
            const a = t.includes('signAttestationV2') || /\battest\(/.test(t);
            const b = t.includes('attestationHashV2');
            const c = t.includes('ATT_PURPOSE');
            const d = t.includes('sigValidUntil');
            const e = /sigUntil\(/.test(t);
            if (a || b || c || d) {
                hits.push(f);
                console.log(`  ${f.padEnd(31)} ${String(a).padEnd(18)} ${String(b).padEnd(18)} ` +
                            `${String(c).padEnd(12)} ${String(d).padEnd(14)} ${e}`);
            }
        }
        console.log(`  scripts touching the attestation at all: ${hits.length}/${names.length}`);
        // also: is there a signer service in-tree at all?
        const { existsSync } = require('fs') as typeof import('fs');
        for (const p of ['api', 'signer', 'server', 'vercel.json', 'integration']) {
            console.log(`  path ${p.padEnd(14)} exists=${existsSync(p)}`);
        }
    });
});
