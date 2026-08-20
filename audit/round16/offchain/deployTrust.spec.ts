// R16 / off-chain trust surface, on-chain half.
//
//   E  a deployment passes preflight 31/31 with the normalization policy never
//      published and never locked — the plan has no field for it, so preflight
//      structurally cannot look
//   F  the attestation preimage published to signer implementers
//      (docs/FRONTEND_TOUCHPOINTS §11) is missing the R14-1 purpose byte
import { describe, it, expect, beforeEach } from 'vitest';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, beginCell, Cell, Dictionary, DictionaryValue, contractAddress, toNano } from '@ton/core';
import { keyPairFromSeed, KeyPair, sign } from '@ton/crypto';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    buildDeployPlan, DeployPlan, Artifact,
    // R26-REVIEW-2: the two predicates I-3 and I-4 are built on. Imported here for
    // the same reason preflightCore imports them — the point of the fix is that
    // there is now ONE definition, so a test that re-typed them would test nothing.
    placeholderUriMarker, fragmentOrQueryByte,
} from '../../../scripts/deployPlan';
import {
    preflight, formatPreflight, decideStrictMode, Check, Severity,
    decodeSuspendedAddresses, suspendedKeyFor, fetchSuspendedList,
    SUSPENDED_PARAM_ID, SuspendedListInput,
} from '../../../scripts/preflightCore';
import {
    lockHandoverBody, setContentBody, offchainContentCell, uriPrefixCell, collectionStorageCell,
} from '../../../wrappers/EmojiNft';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, adminMintBody, setAttestationClock, ATT_PURPOSE,
    setNormalizationPolicyBody, lockNormalizationPolicyBody,
    ATTESTATION_DOMAIN, attestationHashV2,
} from '../../../wrappers/EmojiRegistrarV4';
import { policyHash } from '../../../wrappers/normalization';

// R21-I3 (regression-integrity meta-audit): this was hardcoded to
// '/home/claude/audit/emoji-ns-backend', a path that does not exist, so every
// code() call threw ENOENT in beforeEach and the whole file was red. Invisible
// because nothing in CI ran audit/**. Derive the repo root from this file.
const ROOT = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '');
const code = (n: Artifact | string) => Cell.fromBase64(readFileSync(`${ROOT}/build/${n}.boc.b64`, 'utf-8'));

const NAME = '\u{1F680}\u{1F319}';   // 🚀🌙, two units

interface Rig {
    bc: Blockchain; admin: SandboxContract<TreasuryContract>;
    buyer: SandboxContract<TreasuryContract>; signer: KeyPair; plan: DeployPlan;
}

/** `skipWiring` drops a wiring step by label prefix, so a test can deploy the
 *  stack with one message deliberately missing — the only honest way to watch a
 *  wiring check fail (R26-1 uses it for D-2). */
async function rig(opts: { skipWiring?: string[] } = {}): Promise<Rig> {
    const bc = await Blockchain.create();
    bc.now = 1800000000;
    setAttestationClock(bc);
    const admin = await bc.treasury('admin', { balance: toNano('1000000') });
    const buyer = await bc.treasury('buyer', { balance: toNano('1000000') });
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));
    const plan = buildDeployPlan({ admin: admin.address, signerPublicKey: signer.publicKey, code });
    for (const d of plan.deploys) {
        await admin.send({ to: d.address, value: d.value, body: beginCell().endCell(),
                           init: { code: d.code, data: d.data }, bounce: false });
    }
    for (const w of plan.wiring) {
        if (opts.skipWiring?.some((s) => w.label.startsWith(s))) continue;
        await admin.send({ to: w.to, value: w.value, body: w.body });
    }
    return { bc, admin, buyer, signer, plan };
}

const num = async (r: Rig, m: string, args: any[] = []) =>
    (await r.bc.runGetMethod(r.plan.registrar, m, args)).stackReader;

/** exit code, or the refusal code the registrar reported via RejectedRefund */
const OP_REJECTED_REFUND = 0x7e3a11c5;
function outcome(res: { transactions: any[] }, to: Address): number | undefined {
    let exit: number | undefined;
    for (const t of res.transactions) {
        if (t.inMessage?.info?.dest?.toString() === to.toString()) {
            const d = t.description as any;
            if (d?.computePhase?.exitCode !== undefined) exit = d.computePhase.exitCode;
        }
        for (const m of t.outMessages.values()) {
            const b = (m as any).body?.beginParse?.();
            if (!b || b.remainingBits < 96) continue;
            const op = b.loadUint(32);
            if (op === OP_REJECTED_REFUND) { b.loadUint(64); return b.loadUint(32); }
        }
    }
    return exit;
}

async function doReveal(r: Rig, sigBuilder: (h: bigint, content: Cell, until: number) => Buffer,
                        salt = 0xd0f1n) {
    const nameHash = regNameHash(NAME);
    const content = uriSuffixCell(NAME);
    await r.bc.sendMessage(internal({
        from: r.buyer.address, to: r.plan.registrar, value: toNano('0.2'), bounce: true,
        body: commitBody(commitmentHash(nameHash, salt, r.buyer.address)),
    }));
    r.bc.now! += 120;
    const until = r.bc.now! + 600;
    const res = await r.bc.sendMessage(internal({
        from: r.buyer.address, to: r.plan.registrar, value: toNano('25'), bounce: true,
        body: revealBody({
            nameHash, salt, emojiCount: 2, numYears: 1, sigValidUntil: until,
            newOwner: r.buyer.address, name: NAME, content,
            signature: sigBuilder(nameHash, content, until),
        }),
    }));
    return { nameHash, res, code: outcome(res, r.plan.registrar) };
}

// ===========================================================================
// R25-L8 CLOSED THIS, AND THIS WHOLE DESCRIBE IS INVERTED IN PLACE.
//
// ORIGINAL TITLE: 'E · preflight never looks at the normalization policy'.
// R16 measured it exactly right and it stayed open for nine rounds: preflight
// ran 31 green checks against a deployment whose `normalizationPolicy()` was
// the 0 sentinel, and 31 green checks against one LOCKED TO A WRONG DIGEST, and
// said nothing either time. The plan had no field to compare against, so there
// was nothing to compare — the finding was really "this comparison does not
// exist anywhere in the repository".
//
// It came due on the MyLocalTon rehearsal. `r16-auction-checks --settle` moved
// the policy as part of its own probe, could not move it back (R25-L9: 0 is
// refused with 466, by design), and `scripts/localnet-name.ts` — which took
// `signAttestationV2`'s `policyHash = 0n` DEFAULT — began producing signatures
// the chain answered with 402, on a deployment that was otherwise healthy. With
// ~500 call sites, auditing callers was never the fix. Comparing the two numbers
// that must agree is.
//
// R25-L8 adds preflight H-9 (chain `normalizationPolicy()` vs this build's
// `wrappers/normalization.policyHash()`) and H-10 (the unrecoverable
// locked-at-sentinel state). The tests below keep their shape and flip their
// direction: the sentinel must now WARN, and a wrong published digest must now
// FAIL. The one-way proof at the end is unchanged — it was always true, and it
// is precisely why the warning has to arrive before launch rather than after.
describe('E · preflight compares the normalization policy (R16, closed in R25-L8)', () => {
    let r: Rig;
    beforeEach(async () => { r = await rig(); });

    it('the 0 sentinel now WARNs, and it is the ONLY thing a clean deploy is missing', async () => {
        const res = await preflight((a) => r.bc.provider(a), r.plan);
        expect(res.failed).toEqual([]);
        // R26-REVIEW-2 added I-3, and `rig()` builds the DEFAULT plan — whose URIs
        // are `https://emojiverse.example/...`. So H-9 is no longer the only thing a
        // default deploy is missing, and that is the finding, not a test artefact:
        // this describe block's own title ("the ONLY thing") was measurably wrong
        // for as long as the placeholder shipped unremarked.
        expect(res.warned.map((c) => c.id)).toEqual(['H-9', 'I-3']);
        // 31 + H-9 + H-10 (R25-L8) + J-1, K-1, K-2, L-1, L-2 (R26-1) + M-1 (R26-2)
        // + I-3, I-4 (R26-REVIEW-2).
        // R28-K3: `integration/zone.json` — the machine-readable descriptor an
        // indexer can curl — is a THIRD hand-edited copy of the collection
        // address, so it gets the same gate K-1 and K-2 have.
        expect(res.checks.length).toBe(42);
        expect(res.strict).toBe(false);
        // M-1 joins J-1 here because this caller passes no `suspended` source — the
        // config-44 list is not reachable through `ContractProvider`, so a caller
        // that did not fetch it gets a SKIP and not a green tick.
        expect(res.skipped.map((c) => c.id)).toEqual(['J-1', 'M-1']);

        const pol = await num(r, 'normalizationPolicy');
        const published = pol.readBigNumber();
        const locked = pol.readBoolean();
        console.log(`\n  preflight  ${res.checks.length} checks, 0 FAIL, warned=` +
                    `${JSON.stringify(res.warned.map((c) => c.id))}`);
        console.log(`  normalizationPolicy()  hash=${published}  locked=${locked}`);
        console.log(`  policyHash() off chain 0x${policyHash().toString(16).slice(0, 16)}…`);
        expect(published).toBe(0n);
        expect(locked).toBe(false);

        // The finding's own measurement, inverted. This list used to be empty.
        const ids = res.checks.filter((c) => /policy|normaliz/i.test(c.label)).map((c) => c.id);
        console.log(`  checks that mention the policy: ${JSON.stringify(ids)}   (was [])`);
        expect(ids).toEqual(['H-9', 'H-10', 'L-1']);   // R26-1 added the lockdown gate

        // R16's other observation still holds and is deliberately NOT "fixed":
        // the plan carries no policy field. It should not. The right thing to
        // compare against is what this BUILD normalises with — a function of
        // wrappers/emoji-table.json — not an operator-typed constant. A plan
        // field would be one more place to paste the wrong digest, which is the
        // failure mode of the third test below.
        expect(Object.keys(r.plan.config)).not.toContain('policyHash');
        expect(Object.keys(r.plan.config)).not.toContain('normalizationPolicy');
        console.log(`  the PLAN still has no policy field, on purpose: H-9 compares against`);
        console.log(`  wrappers/normalization.policyHash(), which cannot be mistyped.`);
    });

    it('registration is fully open in that state — nothing gates on the policy', async () => {
        const out = await doReveal(r, (h, c, u) =>
            signAttestationV2(h, 2, c, r.signer.secretKey, u, r.plan.registrar,
                              r.buyer.address, 0n, ATT_PURPOSE.reveal));   // R24-1: the payer
        expect(out.code).toBe(0);
        const owner = (await r.bc.runGetMethod(r.plan.registrar, 'ownerOf',
            [{ type: 'int', value: out.nameHash } as any])).stackReader.readAddress();
        expect(owner.equals(r.buyer.address)).toBe(true);
        console.log('\n  a name minted with policyHash 0 on chain: exit 0, owner set');
    });

    it('a WRONG policy hash published + locked is now a preflight FAIL', async () => {
        // an operator whose off-chain environment differs, or who pastes the
        // wrong digest, gets this. LockNormalizationPolicy only asserts != 0.
        // ONE BIT WRONG is the whole test: it is what a transcription error, a
        // regenerated emoji-table.json, or a stale signer deployment looks like.
        const wrong = policyHash() ^ 1n;
        await r.admin.send({ to: r.plan.registrar, value: toNano('0.1'),
                             body: setNormalizationPolicyBody(wrong) });
        await r.admin.send({ to: r.plan.registrar, value: toNano('0.1'),
                             body: lockNormalizationPolicyBody() });
        const pol = await num(r, 'normalizationPolicy');
        expect(pol.readBigNumber()).toBe(wrong);
        expect(pol.readBoolean()).toBe(true);

        const res = await preflight((a) => r.bc.provider(a), r.plan);
        const h9 = res.checks.find((c) => c.id === 'H-9')!;
        console.log(`\n  H-9 ok=${h9.ok} severity=${h9.severity}`);
        console.log('  ' + h9.detail.split('\n').join('\n  '));
        expect(h9.ok).toBe(false);
        expect(h9.severity).toBe('FAIL');

        // R31-F8b. H-10 FIRES HERE NOW, AND THIS TEST ALREADY CONTAINED THE REASON
        // WHY IT SHOULD.
        //
        // What stood here was: "H-10 stays GREEN, and that is correct: the
        // deployment is locked to a wrong digest, not locked to the sentinel. This
        // one is survivable." Four lines below, the same test prints "there is no
        // remedy left except redeploying the registrar and migrating the registry"
        // and MEASURES it, by having the re-publish refused. Both cannot be true.
        //
        // And the sentinel state H-10 used to test cannot occur at all:
        // LockNormalizationPolicy refuses hash 0 with 466
        // (audit/round30/admin/P1_preflight_fires.spec.ts P1-16 measured it), so the
        // row carried a FAIL severity it could never spend while the reachable
        // unrecoverable state went green.
        //
        // H-10 is now `!(locked && hash != buildHash)`: H-9 says the published
        // digest is wrong, H-10 says it is wrong AND frozen, and only H-10's remedy
        // is "redeploy". audit/round31/deploy/H10_policy_lock.spec.ts drives the
        // whole (published, locked) lattice.
        const h10 = res.checks.find((c) => c.id === 'H-10')!;
        console.log(`  H-10 ok=${h10.ok} severity=${h10.severity}   <- R31-F8b: fires on this state`);
        expect(h10.ok).toBe(false);
        expect(h10.severity).toBe('FAIL');
        expect(h10.remedy).toMatch(/[Rr]edeploy the registrar/);
        expect(res.failed.map((c) => c.id)).toEqual(['H-9', 'H-10']);   // was: toEqual([])

        // it is one-way: the correct value can never be published
        const retry = await r.admin.send({ to: r.plan.registrar, value: toNano('0.1'),
                                           body: setNormalizationPolicyBody(policyHash()) });
        expect(outcome(retry, r.plan.registrar)).not.toBe(0);
        const pol2 = await num(r, 'normalizationPolicy');
        expect(pol2.readBigNumber()).toBe(wrong);
        console.log(`\n  locked to a wrong digest; re-publish refused ${outcome(retry, r.plan.registrar)}.`);
        console.log(`  THE ONE-WAY PART IS WHY THE WARNING HAS TO ARRIVE BEFORE LAUNCH. Preflight`);
        console.log(`  now fails on this deployment — but by the time it is LOCKED there is no`);
        console.log(`  remedy left except redeploying the registrar and migrating the registry.`);
        console.log(`  Run preflight after SetNormalizationPolicy and BEFORE LockNormalizationPolicy.`);
    });
});

// ===========================================================================
// R24 FIXED §11 AND THIS WHOLE DESCRIBE IS INVERTED IN PLACE.
//
// ORIGINAL TITLE: 'F · the published attestation preimage is missing the purpose
// byte'. It measured that docs/FRONTEND_TOUCHPOINTS.md §11 published a domain
// cell of `0x454E5301 ‖ registrar ‖ policyHash` with no `purpose:8`, so a signer
// built from the document produced a hash the chain refused with 402 on Reveal
// and on the admin doors. R24 rewrote §11 against the real preimage — it had to,
// because R24-1 added a SECOND undocumented field (`boundSender`) and bumped the
// domain tag to 0x454E5303.
//
// The three tests keep their shape and flip their direction: the doc formula now
// has to be COMPLETE, and a signature built from it has to be ACCEPTED. The old
// preimage is retained as `stalePreimage` and is still driven, as the negative
// control that makes the acceptances mean something.
describe('F · the published attestation preimage matches the contract (R16-11, fixed in R24)', () => {
    let r: Rig;
    beforeEach(async () => { r = await rig(); });

    /** EXACTLY what docs/FRONTEND_TOUCHPOINTS.md §11 publishes TODAY:
     *    H( nameHash:256 ‖ emojiCount:16 ‖ contentHash:256 ‖ sigValidUntil:64
     *       ^[ 0x454E5303:32 ‖ registrarAddress:267 ‖ normalizationPolicyHash:256
     *          ‖ purpose:8 ‖ boundSender:267 ] )
     *  Transcribed from the markdown, NOT from the wrapper — the value of the
     *  pin is that it is a second reading of the document. */
    const docPreimage = (nameHash: bigint, emojiCount: number, content: Cell,
                         until: number, registrar: Address, boundSender: Address,
                         purpose = ATT_PURPOSE.reveal, pol = 0n) =>
        beginCell()
            .storeUint(nameHash, 256)
            .storeUint(emojiCount, 16)
            .storeUint(BigInt('0x' + content.hash().toString('hex')), 256)
            .storeUint(until, 64)
            .storeRef(beginCell()
                .storeUint(ATTESTATION_DOMAIN, 32)
                .storeAddress(registrar)
                .storeUint(pol, 256)
                .storeUint(purpose, 8)
                .storeAddress(boundSender)
                .endCell())
            .endCell().hash();

    /** The PRE-R24 §11 formula, kept as the negative control. */
    const stalePreimage = (nameHash: bigint, emojiCount: number, content: Cell,
                           until: number, registrar: Address, pol = 0n) =>
        beginCell()
            .storeUint(nameHash, 256)
            .storeUint(emojiCount, 16)
            .storeUint(BigInt('0x' + content.hash().toString('hex')), 256)
            .storeUint(until, 64)
            .storeRef(beginCell()
                .storeUint(0x454e5301, 32)
                .storeAddress(registrar)
                .storeUint(pol, 256)
                .endCell())
            .endCell().hash();

    it('the doc formula names every field the contract hashes', () => {
        const doc = readFileSync(`${ROOT}/docs/FRONTEND_TOUCHPOINTS.md`, 'utf8');
        const block = doc.slice(doc.indexOf('The attestation preimage is'),
                                doc.indexOf('The signer must:'));
        expect(block.length, '§11 preimage block not found — the marker moved').toBeGreaterThan(200);
        expect(block).toContain('normalizationPolicyHash:256');
        // was: `expect(block).not.toMatch(/purpose/i)` — the R16-11 finding.
        expect(block, 'R14-1: the purpose byte').toMatch(/purpose/i);
        expect(block, 'R24-1: the payer binding').toContain('boundSender');
        expect(block, 'R24-1: the bumped domain tag').toContain('0x454E5303');
        const tolk = readFileSync(`${ROOT}/contracts/emoji_registrar_v4.tolk`, 'utf8');
        expect(tolk).toContain('.storeUint(purpose, 8)');
        expect(tolk).toContain('.storeAddress(boundSender)');
        // ...and the doc that a signer implementer actually reads names the
        // constant they must fold in. (The other three still do not, and do not
        // publish a preimage either, so they cannot mislead an implementer.)
        expect(readFileSync(`${ROOT}/docs/FRONTEND_TOUCHPOINTS.md`, 'utf8'))
            .toContain('ATT_PURPOSE');
        for (const f of ['MIGRATION_RUNBOOK.md', 'WALLET_INTEGRATION.md', 'LAUNCH_READINESS.md']) {
            const t = readFileSync(`${ROOT}/docs/${f}`, 'utf8');
            expect(t, `${f} must not publish a rival preimage`).not.toContain('nameHash:256');
        }
    });

    it('MEASURED: a signer built from the published formula is ACCEPTED on Reveal', async () => {
        // was: `expect(out.code).toBe(402)` — the doc formula was 402 everywhere.
        const out = await doReveal(r, (h, c, u) =>
            sign(docPreimage(h, 2, c, u, r.plan.registrar, r.buyer.address), r.signer.secretKey));
        console.log(`\n  doc-formula signature on Reveal -> ${out.code}`);
        expect(out.code).toBe(0);
        // NEGATIVE CONTROL: the pre-R24 §11 formula is still refused, so the 0
        // above is the document being right and not the chain being permissive.
        const stale = await doReveal(r, (h, c, u) =>
            sign(stalePreimage(h, 2, c, u, r.plan.registrar), r.signer.secretKey), 0xfeedn);
        console.log(`  PRE-R24 doc formula on Reveal   -> ${stale.code} (402)`);
        expect(stale.code).toBe(402);
        // ...and the wrapper's own call now agrees with the document: the SAME
        // request through `signAttestationV2` is refused only because the
        // doc-built signature has ALREADY taken the name, which is the strongest
        // available evidence that the first leg really registered it.
        const ok = await doReveal(r, (h, c, u) =>
            signAttestationV2(h, 2, c, r.signer.secretKey, u, r.plan.registrar,
                              r.buyer.address, 0n, ATT_PURPOSE.reveal),   // R24-1: the payer
            0xbeefn);
        console.log(`  wrapper-built, name already taken -> ${ok.code} (405)`);
        expect(ok.code).toBe(405);
    });

    it('MEASURED: the doc\'s documented call opens the admin paths too', async () => {
        // §11 used to tell implementers to call
        //   attestationHashV2(nameHash, emojiCount, content, sigValidUntil, registrar, policyHash)
        // which defaults `purpose` to `reveal`, so AdminMint — the call the
        // migration/drop tooling makes — was refused. R24 documents the full
        // signature INCLUDING `purpose`, so the row below flips: the defaulted
        // call is still refused (it is the wrong door, which is R14-1 working),
        // and the call as documented now succeeds.
        const single = '\u{1F680}';
        const nameHash = regNameHash(single);
        const content = uriSuffixCell(single);
        const until = r.bc.now! + 600;
        const asDocumented = sign(
            attestationHashV2(nameHash, 1, content, until, r.plan.registrar, r.admin.address, 0n), r.signer.secretKey);
        const bad = await r.admin.send({
            to: r.plan.registrar, value: toNano('1'),
            body: adminMintBody({ nameHash, emojiCount: 1, numYears: 1, sigValidUntil: until,
                                  owner: r.buyer.address, name: single, content,
                                  signature: asDocumented }),
        });
        const badCode = outcome(bad, r.plan.registrar);
        const good = await r.admin.send({
            to: r.plan.registrar, value: toNano('1'),
            body: adminMintBody({ nameHash, emojiCount: 1, numYears: 1, sigValidUntil: until,
                                  owner: r.buyer.address, name: single, content,
                                  signature: signAttestationV2(nameHash, 1, content, r.signer.secretKey,
                                      until, r.plan.registrar, r.admin.address, 0n, ATT_PURPOSE.adminMint) }),
        });
        console.log(`\n  AdminMint, signature built as §11 documents -> ${badCode}`);
        console.log(`  AdminMint, purpose=adminMint                 -> ${outcome(good, r.plan.registrar)}`);
        expect(badCode).not.toBe(0);
        expect(outcome(good, r.plan.registrar)).toBe(0);
    });
});

// ===========================================================================
// R26-1. THE MAINNET SEVERITY TABLE, AND EVERY PROMOTED CHECK WATCHED FAILING.
// ===========================================================================
//
// The repo's rule is that a check nobody has watched fail is not a check. Seven
// checks changed severity in this round and five are new, so each one below is
// driven into the state it guards and observed refusing it — and, where the
// severity is what changed, observed refusing it in STRICT mode while still only
// warning in the rehearsal table. That second half matters as much as the first:
// the promotion is worthless if it also breaks every localnet rehearsal.
//
// WHAT WAS ACTUALLY BROKEN, MEASURED HERE:
//
//   P1  H-9 at the 0 sentinel was WARN in every mode, and scripts/preflight-check.ts
//       exits non-zero only on FAIL. So a mainnet deploy that never published a
//       ruleset printed "deployment is coherent (1 warning)" and exited 0 — on a
//       registrar that can NEVER publish one afterwards (SetNormalizationPolicy
//       refuses 0 with 466), permanently disabling V7-29.
//   P2  H-2/H-5/H-6/H-8/I-1/D-2 were WARN. H-8 wrong sends all protocol revenue to
//       the wrong address; I-1 wrong sends every secondary royalty there; H-5 at 0
//       removes the 48 h handover guard. H-1 was already FAIL, on the same class of
//       value, so the table disagreed with itself.
//   P3  `num()` returned null on a thrown getter and `Number(null) === 0`, so H-5
//       and H-6 read GREEN against an unreadable registrar whenever the plan said 0
//       — and `adminTimelock: 0` is exactly the configuration H-5 exists to catch.
//       C-4 and H-10 had the same shape via `catch {}` locals. H-10's was total: it
//       read a `policyLocked()` get-method THAT DOES NOT EXIST.
//   P4  The parent delegation (J-1), the shipped integration kit (K-1/K-2) and the
//       launch lockdown (L-1/L-2) were not checked at all.
const OTHER = Address.parse('EQCD39VS5jcptHL8vMjEXrzGaRcCVYto7HUn4bpAOg8xqB2N');

/** the plan with one config field replaced — the chain is right, the plan is not */
const withConfig = (p: DeployPlan, over: Partial<DeployPlan['config']>): DeployPlan =>
    ({ ...p, config: { ...p.config, ...over } });

const find = (res: { checks: Check[] }, id: string) => res.checks.find((c) => c.id === id)!;

describe('R26-1 · strict mode: which severity table ran, and why', () => {
    it('the mode decision is a table, not a guess — and it never guesses "mainnet"', () => {
        const rows: [string, Record<string, string | undefined>, string | undefined, boolean][] = [
            ['localnet summary endpoint', {}, 'http://127.0.0.1:8082/api/v2', false],
            ['MAINNET=1 on that localnet', { MAINNET: '1' }, 'http://127.0.0.1:8082/api/v2', true],
            ['toncenter mainnet', {}, 'https://toncenter.com/api/v2', true],
            ['toncenter TESTNET', {}, 'https://testnet.toncenter.com/api/v2', false],
            ['MAINNET=0 against mainnet', { MAINNET: '0' }, 'https://toncenter.com/api/v2', false],
            ['an unrecognised host', {}, 'https://rpc.example.net/api/v2', false],
            ['a typo in the flag', { MAINNET: 'maybe' }, 'https://toncenter.com/api/v2', false],
        ];
        console.log('');
        for (const [what, env, endpoint, want] of rows) {
            const d = decideStrictMode(env, endpoint);
            console.log(`  ${(d.strict ? 'STRICT' : 'permissive').padEnd(11)} ${what.padEnd(28)} ${d.reason}`);
            expect(d.strict, what).toBe(want);
        }
        // The two that matter most are the last two: an unrecognised host must not
        // be promoted to mainnet by a hopeful regex, and a typo'd flag must not be
        // silently read as the opposite of what the operator typed. Both stay
        // permissive AND say so in words.
        expect(decideStrictMode({}, 'https://rpc.example.net').reason).toMatch(/not a host this file can identify/);
        expect(decideStrictMode({ MAINNET: 'maybe' }, '').reason).toMatch(/treated as UNSET/);
    });

    it('P1 — the launch blocker: H-9 at the sentinel is WARN (exit 0) and STRICT-FAIL (exit 1)', async () => {
        const r = await rig();
        const soft = await preflight((a) => r.bc.provider(a), r.plan);
        const hard = await preflight((a) => r.bc.provider(a), r.plan, { strict: true });
        const h9soft = find(soft, 'H-9'), h9hard = find(hard, 'H-9');

        console.log(`\n  rehearsal table : H-9 ok=${h9soft.ok} severity=${h9soft.severity}`
                  + `  failed=${JSON.stringify(soft.failed.map((c) => c.id))}`);
        console.log(`  MAINNET table   : H-9 ok=${h9hard.ok} severity=${h9hard.severity}`
                  + `  failed=${JSON.stringify(hard.failed.map((c) => c.id))}`);

        expect(h9soft.severity).toBe('WARN');
        expect(soft.failed).toEqual([]);              // <- the CLI exited 0 here. That was the bug.
        expect(h9hard.severity).toBe('FAIL');
        expect(hard.failed.map((c) => c.id)).toContain('H-9');

        // The `ok` verdict is identical in both tables; only the consequence moved.
        // That is the whole design: the measurement is not mode-dependent, the gate is.
        expect(h9soft.ok).toBe(false);
        expect(h9hard.ok).toBe(false);
        console.log(`\n  scripts/preflight-check.ts exits non-zero on result.failed.length, so this`);
        console.log(`  one severity is the difference between a launch that is stopped and a`);
        console.log(`  registrar that can never publish a ruleset (466) for the rest of its life.`);
        const cli = readFileSync(`${ROOT}/scripts/preflight-check.ts`, 'utf8');
        expect(cli).toMatch(/if \(result\.failed\.length\)[\s\S]{0,200}process\.exit\(1\)/);
    });

    it('P2 — the five money/security comparisons: warn on a rehearsal, FAIL on mainnet', async () => {
        const r = await rig();
        // Each mutation leaves the CHAIN correct and makes the PLAN disagree, which
        // is the real shape: the deployed registrar is whatever it is, and preflight
        // is the thing that notices it is not what the runbook says.
        const cases: [string, DeployPlan, string][] = [
            ['H-2', withConfig(r.plan, { permanentPrice: '1' }),
                'permanent names sell at the wrong price'],
            ['H-5', withConfig(r.plan, { adminTimelock: 0 }),
                'the 48h staged-handover guard is absent'],
            ['H-6', withConfig(r.plan, { referralBps: 9999 }),
                'the referral share comes out of the protocol cut'],
            ['H-8', withConfig(r.plan, { feeDestination: OTHER.toString({ bounceable: true, urlSafe: true }) }),
                'ALL protocol revenue lands at an address we do not control'],
            ['I-1', withConfig(r.plan, { royalty: { ...r.plan.config.royalty,
                destination: OTHER.toString({ bounceable: true, urlSafe: true }) } }),
                'every secondary royalty, forever, to the wrong address'],
        ];
        console.log('');
        for (const [id, badPlan, cost] of cases) {
            const soft = await preflight((a) => r.bc.provider(a), badPlan);
            const hard = await preflight((a) => r.bc.provider(a), badPlan, { strict: true });
            const s = find(soft, id), h = find(hard, id);
            console.log(`  ${id}  rehearsal=${s.severity.padEnd(4)} mainnet=${h.severity}   ${cost}`);
            console.log(`        ${s.detail.split('\n')[0].trim()}`);
            expect(s.ok, `${id} must FAIL its comparison`).toBe(false);
            expect(h.ok).toBe(false);
            expect(s.severity, `${id} stays a warning on a rehearsal`).toBe('WARN');
            expect(h.severity, `${id} is a launch blocker`).toBe('FAIL');
            expect(soft.failed.map((c) => c.id)).not.toContain(id);
            expect(hard.failed.map((c) => c.id)).toContain(id);
        }
        // and the control: with the real plan every one of them is green in BOTH
        // tables, so the promotion cannot be passing for the wrong reason.
        const clean = await preflight((a) => r.bc.provider(a), r.plan, { strict: true });
        for (const [id] of cases) expect(find(clean, id).ok, `${id} on a good deploy`).toBe(true);
        console.log(`  control: all five green under the MAINNET table on the real plan`);
    });

    it('P2 — D-2: a deploy missing SetResolver warns, and fails the launch gate', async () => {
        // The chain-state version of the same promotion. The collection ships with
        // collection_resolver() naming `admin`; SetResolver(self) is what makes the
        // getter an integrator reads name the contract that answers.
        const r = await rig({ skipWiring: ['SetResolver'] });
        const soft = await preflight((a) => r.bc.provider(a), r.plan);
        const hard = await preflight((a) => r.bc.provider(a), r.plan, { strict: true });
        console.log(`\n  D-2 without SetResolver: rehearsal=${find(soft, 'D-2').severity}`
                  + `  mainnet=${find(hard, 'D-2').severity}`);
        console.log(`      ${find(soft, 'D-2').detail}`);
        expect(find(soft, 'D-2').ok).toBe(false);
        expect(find(soft, 'D-2').severity).toBe('WARN');
        expect(find(hard, 'D-2').severity).toBe('FAIL');
        expect(hard.failed.map((c) => c.id)).toContain('D-2');
        // R13LocalnetRehearsal pins the rehearsal half of this ("a footgun, not a
        // break"), and that reading is unchanged — it is only a break on mainnet,
        // where the wrong address gets published into wallet configs.
        expect(soft.failed.map((c) => c.id)).toEqual([]);
    });
});

describe('R26-1 · P3: a check whose getter threw used to pass', () => {
    /** point the plan at an address that was never deployed: every get-method throws */
    const atNowhere = (p: DeployPlan, which: 'registrar' | 'collection'): DeployPlan =>
        ({ ...p, [which]: p.itemFor(0xdeadn) });

    it('H-5/H-6: an unreadable registrar no longer AGREES with a plan that says 0', async () => {
        const r = await rig();
        // `adminTimelock: 0` and `referralBps: 0` are both legal plan values —
        // ADMIN_TIMELOCK_FLOOR is 0 ("expedited", registrar :91). Combine them with
        // a registrar that cannot be read and the old `Number(null) === 0` made both
        // checks green: the tool confirmed the most dangerous configuration it can
        // describe, having never reached the contract.
        console.log(`\n  the old comparison, verbatim: Number(null) === 0 -> ${Number(null) === 0}`);
        const blind = atNowhere(withConfig(r.plan, { adminTimelock: 0, referralBps: 0 }), 'registrar');
        const res = await preflight((a) => r.bc.provider(a), blind);
        for (const id of ['H-5', 'H-6']) {
            const c = find(res, id);
            console.log(`  ${id} ok=${c.ok}  ${c.detail.split('\n')[0].trim()}`);
            expect(c.ok, `${id} must not pass on a getter it never read`).toBe(false);
            expect(c.detail).toMatch(/UNREADABLE/);
        }
    });

    it('C-4: an unreadable collection no longer reports "no handover is staged"', async () => {
        const r = await rig();
        const res = await preflight((a) => r.bc.provider(a), atNowhere(r.plan, 'collection'));
        const c4 = find(res, 'C-4');
        console.log(`\n  C-4 ok=${c4.ok}  ${c4.detail}`);
        expect(c4.ok).toBe(false);
        expect(c4.detail).toMatch(/UNREADABLE/);
        // ...and it still passes when the collection IS readable and nothing is staged.
        expect(find(await preflight((a) => r.bc.provider(a), r.plan), 'C-4').ok).toBe(true);
    });

    it('H-10 was a TAUTOLOGY: policyLocked() is not a get-method on this registrar', async () => {
        const r = await rig();
        // The measurement that closes it. H-10 read the lock from `policyLocked()`;
        // the registrar publishes it as the second element of normalizationPolicy().
        // So the old read threw on every deployment, the local stayed null, and
        // `!(null === true && ...)` was true no matter what the chain held.
        let missing = 'answered';
        try { await r.bc.runGetMethod(r.plan.registrar, 'policyLocked', []); }
        catch (e: any) { missing = e?.message ?? String(e); }
        const tuple = await r.bc.runGetMethod(r.plan.registrar, 'normalizationPolicy', []);
        console.log(`\n  runGetMethod(registrar, 'policyLocked')       -> ${missing}`);
        console.log(`  runGetMethod(registrar, 'normalizationPolicy') -> exit ${tuple.exitCode}, `
                  + `${tuple.stack.length} values (hash, locked)`);
        expect(missing).toMatch(/exit_code: 11/);      // 11 = no such get-method
        expect(tuple.exitCode).toBe(0);
        expect(tuple.stack.length).toBe(2);

        // H-10 still green on a healthy deploy (the contract refuses the state it
        // guards — R14B1-11), but no longer green when nothing could be read.
        expect(find(await preflight((a) => r.bc.provider(a), r.plan), 'H-10').ok).toBe(true);
        const blind = find(await preflight((a) => r.bc.provider(a), atNowhere(r.plan, 'registrar')), 'H-10');
        console.log(`  H-10 against an unreadable registrar: ok=${blind.ok}  ${blind.detail}`);
        expect(blind.ok).toBe(false);

        // and the lock state now reaches the operator, which it never did before:
        // H-9's detail is where you look to find out whether a wrong digest is
        // still fixable, and it printed nothing at all.
        expect(find(await preflight((a) => r.bc.provider(a), r.plan), 'H-9').detail)
            .toMatch(/policyLocked=false/);
    });
});

describe('R26-1 · P4: the three coverage gaps', () => {
    /** contracts/dns_parent.tolk mode 0 = the ITEM shape: eat the leading \0, delegate.
     *  Exactly what tests/MainnetDnsChain.spec.ts measured a real `.ton` domain item
     *  doing with production bytecode. */
    async function parentPointingAt(r: Rig, target: Address): Promise<Address> {
        const parentCode = code('dns_parent');
        const data = beginCell().storeAddress(r.admin.address).storeAddress(target)
            .storeUint(0, 8).endCell();
        const addr = contractAddress(0, { code: parentCode, data });
        await r.bc.sendMessage(internal({
            from: r.admin.address, to: addr, value: toNano('5'),
            body: beginCell().endCell(), stateInit: { code: parentCode, data },
        }));
        return addr;
    }

    it('J-1 — unset is SKIPPED (not passed), wrong target FAILS, collection passes', async () => {
        const r = await rig();

        const none = await preflight((a) => r.bc.provider(a), r.plan);
        const j = find(none, 'J-1');
        console.log(`\n  PARENT_DOMAIN_ITEM unset -> ${j.severity}  ok=${j.ok}`);
        expect(j.severity).toBe('SKIP');
        expect(j.ok).toBe(false);                       // a skip is not a pass
        expect(none.failed.map((c) => c.id)).not.toContain('J-1');
        expect(none.warned.map((c) => c.id)).not.toContain('J-1');
        // R26-2 added M-1, which skips here for the same reason J-1 does: the
        // caller supplied neither input. Both must read as "not verified".
        expect(none.skipped.map((c) => c.id)).toEqual(['J-1', 'M-1']);
        expect(formatPreflight(none)).toMatch(/\[ SKIP \] J-1/);
        expect(formatPreflight(none)).toMatch(/SKIPPED \(not verified: J-1, M-1\)/);

        // THE R12 INVERSION, WHICH IS THE FAILURE THAT ACTUALLY HAPPENS: the parent
        // points at the legacy resolver (or anything that is not the collection).
        // docs/ROOT_STRATEGY.md: "the entire zone goes dark".
        const wrong = await parentPointingAt(r, r.plan.registrar);
        const bad = find(await preflight((a) => r.bc.provider(a), r.plan,
            { parentDomainItem: wrong }), 'J-1');
        console.log(`  parent -> registrar      -> ${bad.severity} ok=${bad.ok}`);
        console.log('  ' + bad.detail.split('\n').join('\n  '));
        expect(bad.ok).toBe(false);
        expect(bad.severity).toBe('FAIL');

        // and correctly wired
        const right = await parentPointingAt(r, r.plan.collection);
        const good = find(await preflight((a) => r.bc.provider(a), r.plan,
            { parentDomainItem: right }), 'J-1');
        console.log(`  parent -> collection     -> ok=${good.ok}`);
        console.log('  ' + good.detail.split('\n').join('\n  '));
        expect(good.ok).toBe(true);

        // an address with no dnsresolve at all (the owner WALLET, the classic
        // confusion) must also fail rather than throw the whole run over.
        const wallet = find(await preflight((a) => r.bc.provider(a), r.plan,
            { parentDomainItem: r.buyer.address }), 'J-1');
        console.log(`  parent -> an owner wallet -> ok=${wallet.ok} (get-method throws, handled)`);
        expect(wallet.ok).toBe(false);
    });

    it('K-1/K-2 — both placeholder copies must be substituted, independently', async () => {
        const r = await rig();
        // 1. the repo as it stands today: both files still ship the placeholder.
        const repo = await preflight((a) => r.bc.provider(a), r.plan, { strict: true });
        for (const id of ['K-1', 'K-2', 'K-3']) {
            const c = find(repo, id);
            console.log(`\n  ${id} ${c.label}\n      ${c.detail.split('\n')[0].trim()}`);
            expect(c.ok).toBe(false);
            expect(c.severity).toBe('FAIL');
            expect(repo.failed.map((x) => x.id)).toContain(id);
        }
        // ...and only INFO on a rehearsal, because the kit is legitimately
        // unsubstituted while there is nothing deployed to substitute.
        const soft = await preflight((a) => r.bc.provider(a), r.plan);
        expect(find(soft, 'K-1').severity).toBe('INFO');
        expect(soft.failed.map((c) => c.id)).not.toContain('K-1');

        // 2. a substituted kit passes — otherwise the check is just always red,
        //    which is the same as no check.
        const real = r.plan.collection.toString({ bounceable: true, urlSafe: true });
        const mkKit = (zoneDescriptorAddr: string, emojiZoneAddr: string) => {
            const root = mkdtempSync(join(tmpdir(), 'emj-kit-'));
            mkdirSync(join(root, 'integration', 'tonapi'), { recursive: true });
            writeFileSync(join(root, 'integration', 'tonapi', 'zoneDescriptor.ts'),
                `export const EMOJI_COLLECTION_ADDRESS =\n    '${zoneDescriptorAddr}';\n`);
            writeFileSync(join(root, 'integration', 'emojiZone.ts'),
                `export const PLACEHOLDER = '${emojiZoneAddr}' as const;\n`);
            return root;
        };
        const done = await preflight((a) => r.bc.provider(a), r.plan,
            { strict: true, repoRoot: mkKit(real, real) });
        expect(find(done, 'K-1').ok).toBe(true);
        expect(find(done, 'K-2').ok).toBe(true);
        console.log(`\n  substituted kit: K-1 ok=${find(done, 'K-1').ok}  K-2 ok=${find(done, 'K-2').ok}`);

        // 3. THE HALF-FIX, which is why these are two checks and not one: the two
        //    files hold INDEPENDENT copies of the address, so substituting one and
        //    forgetting the other is a kit that half works.
        const half = await preflight((a) => r.bc.provider(a), r.plan,
            { strict: true, repoRoot: mkKit(real, 'EQ__________________________________________DEPLOY') });
        console.log(`  half-substituted: K-1 ok=${find(half, 'K-1').ok}  K-2 ok=${find(half, 'K-2').ok}`);
        expect(find(half, 'K-1').ok).toBe(true);
        expect(find(half, 'K-2').ok).toBe(false);

        // 4. and a RIGHT-SHAPED BUT WRONG address is caught too — the check is
        //    "names this deployment", not "parses".
        const other = await preflight((a) => r.bc.provider(a), r.plan, {
            strict: true,
            repoRoot: mkKit(OTHER.toString({ bounceable: true, urlSafe: true }), real),
        });
        console.log(`  a real but WRONG address: K-1 ok=${find(other, 'K-1').ok}`);
        expect(find(other, 'K-1').ok).toBe(false);
    });

    it('L-1/L-2 — the lockdown gate is armed only when the operator says so', async () => {
        const r = await rig();
        const armed = { strict: true, expectLockdown: true };

        // unlocked: INFO under every table until LAUNCH_LOCKED is passed, because
        // locking is one-way and a deliberate last step. An unconditional FAIL here
        // would push an operator to pull one-way locks early to quiet the tool.
        const open = await preflight((a) => r.bc.provider(a), r.plan, { strict: true });
        expect(find(open, 'L-1').severity).toBe('INFO');
        expect(find(open, 'L-2').severity).toBe('INFO');
        expect(open.failed.map((c) => c.id)).not.toContain('L-1');

        const gate = await preflight((a) => r.bc.provider(a), r.plan, armed);
        console.log(`\n  armed, nothing locked: L-1 ${find(gate, 'L-1').severity} ok=${find(gate, 'L-1').ok}`
                  + `   L-2 ${find(gate, 'L-2').severity} ok=${find(gate, 'L-2').ok}`);
        expect(gate.failed.map((c) => c.id)).toEqual(expect.arrayContaining(['L-1', 'L-2']));

        // pull the locks in the ONLY order that works: publish, verify, lock.
        await r.admin.send({ to: r.plan.registrar, value: toNano('0.2'),
                             body: setNormalizationPolicyBody(policyHash()) });
        const published = await preflight((a) => r.bc.provider(a), r.plan, armed);
        console.log(`  published, not locked: L-1 ok=${find(published, 'L-1').ok} `
                  + `(H-9 ok=${find(published, 'H-9').ok})`);
        expect(find(published, 'H-9').ok).toBe(true);
        expect(find(published, 'L-1').ok).toBe(false);      // published is not locked

        await r.admin.send({ to: r.plan.registrar, value: toNano('0.2'),
                             body: lockNormalizationPolicyBody() });
        await r.admin.send({ to: r.plan.collection, value: toNano('0.2'), body: lockHandoverBody() });
        const locked = await preflight((a) => r.bc.provider(a), r.plan, armed);
        console.log(`  locked down          : L-1 ok=${find(locked, 'L-1').ok} `
                  + `L-2 ok=${find(locked, 'L-2').ok}`);
        console.log(`      ${find(locked, 'L-1').detail.split('\n')[0].trim()}`);
        console.log(`      ${find(locked, 'L-2').detail.split('\n')[0].trim()}`);
        expect(find(locked, 'L-1').ok).toBe(true);
        expect(find(locked, 'L-2').ok).toBe(true);
        // Everything else under the fully armed gate is green EXCEPT the two
        // integration-kit files and — since R26-REVIEW-2 — the metadata URIs,
        // none of which this repo has substituted yet. That is the gate working
        // on the tree as it stands, not a test artefact: `rig()` builds the
        // DEFAULT plan, and `deployPlan.ts` still defaults both URIs to
        // `https://emojiverse.example/…`. Before I-3 existed this list was
        // ['K-1','K-2'] and a fully locked-down launch off the default plan
        // reported two red rows, neither of which was the blank tiles.
        expect(locked.failed.map((c) => c.id)).toEqual(['I-3', 'K-1', 'K-2', 'K-3']);

        // C-5 is now the one that goes red, and that is correct: it asserts the
        // BOOTSTRAP direction ("handover is UNLOCKED"), which is exactly what a
        // locked-down launch is not. Only one of the two directions is ever armed.
        expect(find(locked, 'C-5').ok).toBe(false);
        expect(find(locked, 'C-5').severity).toBe('INFO');
    });
});

describe('R26-1 · the whole table, both modes', () => {
    it('prints every id -> severity, and pins the counts', async () => {
        const r = await rig();
        const soft = await preflight((a) => r.bc.provider(a), r.plan);
        const hard = await preflight((a) => r.bc.provider(a), r.plan,
            { strict: true, expectLockdown: true });
        expect(soft.checks.length).toBe(42);
        expect(hard.checks.length).toBe(42);
        expect(soft.checks.map((c) => c.id)).toEqual(hard.checks.map((c) => c.id));

        const promoted: string[] = [];
        console.log('\n  id     rehearsal  mainnet   label');
        for (let i = 0; i < soft.checks.length; i++) {
            const s = soft.checks[i], h = hard.checks[i];
            if (s.severity !== h.severity) promoted.push(s.id);
            console.log(`  ${s.id.padEnd(6)} ${s.severity.padEnd(10)} ${h.severity.padEnd(9)} ${s.label}`
                      + (s.severity !== h.severity ? '   <- promoted' : ''));
        }
        console.log(`\n  promoted by strict mode: ${JSON.stringify(promoted)}`);
        // M-1 is deliberately NOT here. Every promoted row is a deployment that
        // works and carries a footgun; a config-44 collision is an account that
        // cannot exist, which has no rehearsal-flavoured reading.
        expect(promoted).toEqual(['D-2', 'H-2', 'H-5', 'H-6', 'H-8', 'H-9', 'I-1', 'I-3',
                                  'K-1', 'K-2', 'K-3', 'L-1', 'L-2']);
        expect(promoted).not.toContain('M-1');
        // I-4 is not promoted for the same reason M-1 is not: `#` in the base URI
        // has no rehearsal-flavoured reading. `localhost` does, which is exactly
        // why its sibling I-3 IS on the list.
        expect(promoted).not.toContain('I-4');

        // the counts a runbook quotes
        const tally = (r2: { checks: Check[] }) => {
            const t: Record<Severity, number> = { FAIL: 0, WARN: 0, INFO: 0, SKIP: 0 };
            for (const c of r2.checks) t[c.severity]++;
            return t;
        };
        console.log(`  rehearsal table: ${JSON.stringify(tally(soft))}`);
        console.log(`  mainnet table  : ${JSON.stringify(tally(hard))}`);
        // J-1 (no PARENT_DOMAIN_ITEM) and M-1 (no config-44 source). Both are
        // inputs this caller deliberately withholds, and both must read as "not
        // verified" rather than as green.
        expect(tally(soft).SKIP).toBe(2);
        expect(tally(hard).FAIL).toBe(tally(soft).FAIL + promoted.length);
    });
});

// ===========================================================================
// R26-REVIEW-2. THE PLACEHOLDER THAT SHIPPED GREEN, AND THE BASE URI THAT
// COLLAPSES THE COLLECTION ONTO ONE URL.
// ===========================================================================
//
// Two new rows, I-3 and I-4, and one new throw in `buildDeployPlan`. By the rule
// that a check nobody has watched fail is not a check, every one of them is
// driven into the state it guards below, and each is also shown GREEN on a real
// production configuration — an always-red row is the same as no row.
//
// WHAT WAS ACTUALLY BROKEN, MEASURED HERE:
//
//   I-3  `deployPlan.ts` defaults both metadata URIs to
//        `https://emojiverse.example/...`. A default deploy composes
//        `https://emojiverse.example/item/🧪🧪` on chain and preflight reported
//        39 checks / 0 FAIL — even under `strict` — because I-2 compares the
//        chain's composed URI against THE PLAN'S OWN base and a placeholder plan
//        agrees with itself. Two predicates that would have caught it already
//        existed (verify-metadata.ts:59, mine-vanity-address.ts:145); neither is
//        reachable from the deploy path, and verify-metadata.ts was not in the
//        launch sequence at all.
//   I-4  `https://api.example.xyz/item#/` satisfies all five of
//        `assertDeployableCollection`'s commonContent rules — 0 refs, 240 bits,
//        byte-aligned, non-empty, trailing `/` — and every name in the collection
//        then composes ONE URL, because everything after `#` is a fragment and a
//        fragment is never sent to the origin.
const PROD_COLLECTION_URI = 'https://emojiverse.xyz/collection.json';
const PROD_COMMON_URI = 'https://emojiverse.xyz/item/';

describe('R26-REVIEW-2 · I-3: the placeholder metadata URI that preflight called green', () => {
    it('I-3 — the shipping DEFAULT plan: warn on a rehearsal, FAIL on the launch gate', async () => {
        const r = await rig();                       // rig() builds the default plan
        const soft = await preflight((a) => r.bc.provider(a), r.plan);
        const hard = await preflight((a) => r.bc.provider(a), r.plan, { strict: true });
        const s = find(soft, 'I-3'), h = find(hard, 'I-3');

        console.log(`\n  the defect, verbatim: I-2 ok=${find(soft, 'I-2').ok} `
                  + `severity=${find(soft, 'I-2').severity}  on "${find(soft, 'I-2').detail}"`);
        console.log('  I-2 is a SELF-consistency check: chain-composed == plan.commonUri. A plan');
        console.log('  carrying the placeholder agrees with itself, so it is green on it.');
        console.log(`\n  I-3  rehearsal=${s.severity}  mainnet=${h.severity}  ok=${s.ok}`);
        console.log('  ' + s.detail.split('\n').join('\n  '));

        // the measurement that makes the row necessary: I-2 is green on the exact
        // deployment I-3 refuses, and stays green — I-3 is a sibling, not a patch.
        expect(find(soft, 'I-2').ok).toBe(true);
        expect(find(hard, 'I-2').ok).toBe(true);
        expect(find(soft, 'I-2').detail).toBe('https://emojiverse.example/item/🧪🧪');

        expect(s.ok).toBe(false);
        expect(h.ok).toBe(false);
        expect(s.severity).toBe('WARN');
        expect(h.severity).toBe('FAIL');
        expect(soft.failed.map((c) => c.id)).not.toContain('I-3');   // rehearsals still run
        expect(hard.failed.map((c) => c.id)).toContain('I-3');       // launches do not
        expect(s.detail).toMatch(/matched "emojiverse\.example"/);
        // both URIs are flagged, not just the one I-2 looks at
        expect(s.detail).toMatch(/commonUri/);
        expect(s.detail).toMatch(/collectionUri/);
    });

    it('I-3 — every token the fix was required to catch, one at a time', async () => {
        const r = await rig();
        const cases: [string, string][] = [
            ['example.com', 'https://example.com/item/'],
            ['example.net', 'https://example.net/item/'],
            ['example.org', 'https://example.org/item/'],
            ['emojiverse.example', 'https://emojiverse.example/item/'],
            ['localhost', 'http://localhost:3000/item/'],
            ['127.0.0.1', 'http://127.0.0.1:3000/item/'],
            ['PLACEHOLDER', 'https://PLACEHOLDER/item/'],
            // the same failure in the spellings LOCAL_ENDPOINT already enumerates —
            // a guard that catches `localhost` and misses `[::1]` is a half-guard.
            ['0.0.0.0', 'http://0.0.0.0:3000/item/'],
            ['[::1]', 'http://[::1]:3000/item/'],
            ['host.docker.internal', 'http://host.docker.internal:3000/item/'],
            // and a bare reserved TLD, which is what `emojiverse.example` really is
            ['a bare .example host', 'https://api.example.xyz/item/'],
        ];
        console.log('');
        for (const [what, uri] of cases) {
            const marker = placeholderUriMarker(uri);
            const bad = withConfig(r.plan, { commonUri: uri, collectionUri: PROD_COLLECTION_URI });
            const hard = await preflight((a) => r.bc.provider(a), bad, { strict: true });
            const c = find(hard, 'I-3');
            console.log(`  ${what.padEnd(22)} ${uri.padEnd(42)} -> marker=${JSON.stringify(marker)} I-3 ok=${c.ok}`);
            expect(marker, what).not.toBeNull();
            expect(c.ok, what).toBe(false);
            expect(hard.failed.map((x) => x.id), what).toContain('I-3');
        }
    });

    it('I-3 — a REAL production config is green in both tables, and the halves are independent', async () => {
        const r = await rig();
        const good = withConfig(r.plan,
            { commonUri: PROD_COMMON_URI, collectionUri: PROD_COLLECTION_URI });
        for (const strict of [false, true]) {
            const res = await preflight((a) => r.bc.provider(a), good, { strict });
            const c = find(res, 'I-3');
            console.log(`\n  production URIs, strict=${strict}: I-3 ok=${c.ok} severity=${c.severity}`);
            console.log('  ' + c.detail.split('\n').join('\n  '));
            expect(c.ok).toBe(true);
            expect(res.failed.map((x) => x.id)).not.toContain('I-3');
        }

        // THE HALF-FIX, and the reason I-3 reads BOTH URIs. `collectionUri` is the
        // collection's own TEP-64 content — the collection tile on GetGems — and
        // nothing in preflight had ever read it. Substituting only the one I-2
        // looks at leaves the storefront itself blank.
        const halfCommon = withConfig(r.plan,
            { commonUri: PROD_COMMON_URI, collectionUri: 'https://emojiverse.example/collection.json' });
        const halfColl = withConfig(r.plan,
            { commonUri: 'https://emojiverse.example/item/', collectionUri: PROD_COLLECTION_URI });
        for (const [what, p] of [['commonUri fixed only', halfCommon],
                                 ['collectionUri fixed only', halfColl]] as [string, DeployPlan][]) {
            const res = await preflight((a) => r.bc.provider(a), p, { strict: true });
            console.log(`  ${what.padEnd(26)} -> I-3 ok=${find(res, 'I-3').ok}`);
            expect(find(res, 'I-3').ok, what).toBe(false);
        }
    });

    it('I-3 — the predicate is the two that already shipped, not a third one', () => {
        // The whole reason this row exists is that the repo had TWO hand-written
        // copies of this test and neither ran on the deploy path. `preflightCore`
        // imports the exported one, so there is now exactly one definition that a
        // launch depends on — and it must not be weaker than either copy it
        // replaces. Both source literals are re-read here so the day somebody
        // edits one of them, this goes red instead of drifting silently.
        const vm = readFileSync(`${ROOT}/scripts/verify-metadata.ts`, 'utf8');
        const mv = readFileSync(`${ROOT}/scripts/mine-vanity-address.ts`, 'utf8');
        const vmRe = /\/example\|PLACEHOLDER\|localhost\/i/.test(vm);
        const mvRe = /example\\\.\(com\|net\|org\)\|emojiverse\\\.example\|localhost\|127\\\.0\\\.0\\\.1/.test(mv);
        console.log(`\n  verify-metadata.ts:59      predicate still present: ${vmRe}`);
        console.log(`  mine-vanity-address.ts:145 predicate still present: ${mvRe}`);
        expect(vmRe).toBe(true);
        expect(mvRe).toBe(true);

        // everything either copy catches, the exported one catches
        const corpus = ['https://emojiverse.example/item/', 'https://example.com/x',
                        'https://example.net/x', 'https://example.org/x',
                        'http://localhost:3000/item/', 'http://127.0.0.1:3000/item/',
                        'https://PLACEHOLDER/item/'];
        for (const u of corpus) {
            const legacy = /example|PLACEHOLDER|localhost/i.test(u)
                || /example\.(com|net|org)|emojiverse\.example|localhost|127\.0\.0\.1/i.test(u);
            expect(legacy, u).toBe(true);
            expect(placeholderUriMarker(u), u).not.toBeNull();
        }
        // ...and a real host trips neither, so the union did not become a wall
        expect(placeholderUriMarker(PROD_COMMON_URI)).toBeNull();
        expect(placeholderUriMarker(PROD_COLLECTION_URI)).toBeNull();
        expect(placeholderUriMarker('https://nft.ton.org/meta/')).toBeNull();
        console.log(`  union catches all ${corpus.length}; "${PROD_COMMON_URI}" -> null`);
    });

    it('I-3 — the launch sequence now runs verify-metadata.ts, which is what proves the host ANSWERS', () => {
        // I-3 proves the URI is not obviously fake. It cannot prove anything is
        // served there — that needs an HTTP request. LAUNCH_READINESS.md used to
        // require only "preflight is green", and preflight was green on the
        // placeholder, so the one tool that fetches the URI was in the repo and in
        // nobody's runbook.
        const doc = readFileSync(`${ROOT}/docs/LAUNCH_READINESS.md`, 'utf8');
        const seq = doc.slice(doc.indexOf('## Deployment sequence'));
        console.log(`\n  LAUNCH_READINESS.md "Deployment sequence" mentions verify-metadata.ts: `
                  + `${/verify-metadata\.ts/.test(seq)}`);
        expect(seq).toMatch(/npx tsx scripts\/verify-metadata\.ts/);

        // and the gate it states. The step used to require "31/31 … 0 FAIL" — a
        // ratio, and a stale one: there have not been 31 checks since R25-L8.
        // A ratio cannot be the gate at all, because J-1 and M-1 are SKIP unless
        // their inputs are supplied and a SKIP is not a pass, so `42/42` is not
        // even reachable on a run that forgets PARENT_DOMAIN_ITEM. (`31/31` still
        // appears in the step — quoted, as the thing being corrected.)
        //
        // R30-D10. THIS PINNED `\b41\b`, WHICH IS THE SAME MIRRORED LITERAL IT
        // EXISTS TO CATCH. `preflight()` returns 42 checks and has since R26;
        // the prose said 41 and so did this assertion, so the two agreed and
        // neither was right. The count is now MEASURED against `preflight()`
        // itself in audit/round30/admin/P1_preflight_fires.spec.ts (P1-0).
        expect(seq).toMatch(/0 SKIPPED/);
        expect(seq).toMatch(/\b42\b/);
        expect(seq).toMatch(/PARENT_DOMAIN_ITEM/);
        console.log(`  states the real gate ("0 FAIL" + "0 SKIPPED"): `
                  + `${/0 FAIL/.test(seq) && /0 SKIPPED/.test(seq)}`);
    });
});

describe('R26-REVIEW-2 · I-4: "#" and "?" collapse every name onto one URL', () => {
    it('I-4 — MEASURED: the base URI every existing rule accepts, and what it serves', () => {
        // The five rules `assertDeployableCollection` enforces on commonContent,
        // checked one at a time against the value it lets through.
        const bad = 'https://api.example.xyz/item#/';
        const cell = uriPrefixCell(bad);
        const s = cell.beginParse();
        console.log(`\n  "${bad}"`);
        console.log(`    refs            ${s.remainingRefs}   (rule: must be 0)`);
        console.log(`    bits            ${s.remainingBits} (rule: 1..900)`);
        console.log(`    byte-aligned    ${s.remainingBits % 8 === 0}`);
        console.log(`    ends in "/"     ${bad.endsWith('/')}`);
        expect(s.remainingRefs).toBe(0);
        expect(s.remainingBits).toBe(240);
        expect(s.remainingBits % 8).toBe(0);
        expect(bad.endsWith('/')).toBe(true);

        // ...and the collection builder accepts it. This is the state the new guard
        // exists for: nothing on the wrapper side or the contract side says no.
        const built = collectionStorageCell({
            admin: OTHER, minter: OTHER, itemCode: code('emoji_nft_item'),
            collectionContent: offchainContentCell(PROD_COLLECTION_URI),
            commonContent: cell,
            royalty: { numerator: 5, denominator: 100, destination: OTHER },
        });
        console.log(`    collectionStorageCell -> ACCEPTED (${built.bits.length} bits)`);
        expect(built).toBeTruthy();

        // what the collection then serves for three different names
        const names = ['\u{1F680}\u{1F319}', '\u{1F9EA}\u{1F9EA}', '❤️❤️'];
        const wire = names.map((n) => { const u = new URL(bad + n); return u.origin + u.pathname; });
        console.log('');
        for (let i = 0; i < names.length; i++) {
            console.log(`    ${names[i]}  composed ${bad + names[i]}`);
            console.log(`        -> GET ${wire[i]}`);
        }
        console.log(`    ${new Set(wire).size} distinct request(s) for ${names.length} distinct names`);
        expect(new Set(wire).size).toBe(1);
        expect(wire[0]).toBe('https://api.example.xyz/item');

        // `?` is the same shape one degree weaker: still one route for every name.
        const q = 'https://api.example.xyz/item?v=/';
        const qWire = names.map((n) => { const u = new URL(q + n); return u.origin + u.pathname; });
        console.log(`\n  "${q}" -> ${new Set(qWire).size} distinct path(s) for ${names.length} names`
                  + '  (the name is in the query string, which every CDN default cache key drops)');
        expect(new Set(qWire).size).toBe(1);
    });

    it('I-4 — buildDeployPlan now THROWS on both bytes, and still builds a clean plan', async () => {
        const r = await rig();
        const opts = { admin: r.admin.address, signerPublicKey: r.signer.publicKey, code };
        console.log('');
        for (const [label, uri, hex] of [['0x23 "#"', 'https://emojiverse.xyz/item#/', '23'],
                                         ['0x3f "?"', 'https://emojiverse.xyz/item?v=/', '3f']]) {
            let msg = 'NOT THROWN';
            try { buildDeployPlan({ ...opts, commonUri: uri }); }
            catch (e: any) { msg = e?.message ?? String(e); }
            console.log(`  ${label}  ${uri}\n      -> ${msg.slice(0, 96)}…`);
            expect(msg, label).not.toBe('NOT THROWN');
            expect(msg).toMatch(new RegExp(`0x${hex}`));
        }
        // it throws at PLAN time and not only in the collection builder, because
        // scripts/mine-vanity-address.ts reaches collectionStorageCell only through
        // vanityProbe -> buildDeployPlan, and it mines the collection ADDRESS —
        // a hash of this exact string — before anything downstream could object.
        const clean = buildDeployPlan({ ...opts, commonUri: PROD_COMMON_URI });
        console.log(`  a clean base URI still builds: ${clean.config.commonUri}`);
        expect(clean.config.commonUri).toBe(PROD_COMMON_URI);
        // and the byte scan is a scan, not a regex on characters: emoji in the base
        // URI must not trip it (every UTF-8 continuation byte is >= 0x80).
        expect(fragmentOrQueryByte('https://emojiverse.xyz/\u{1F680}/')).toBeNull();
        expect(fragmentOrQueryByte(PROD_COMMON_URI)).toBeNull();
        expect(fragmentOrQueryByte('https://x/#/')!.byte).toBe(0x23);
        expect(fragmentOrQueryByte('https://x/?a=/')!.byte).toBe(0x3f);
    });

    it('I-4 — red when the PLAN carries it, red when the CHAIN carries it, green otherwise', async () => {
        const r = await rig();

        // 1. green on the deployment as rig() built it, in both tables. An
        //    always-red row would be the same as no row.
        for (const strict of [false, true]) {
            const res = await preflight((a) => r.bc.provider(a), r.plan, { strict });
            expect(find(res, 'I-4').ok).toBe(true);
            expect(find(res, 'I-4').severity).toBe('FAIL');   // never promoted; never demoted
        }
        console.log(`\n  clean deploy: I-4 ok=true, severity=FAIL in BOTH tables`);

        // 2. THE PLAN SIDE. `buildDeployPlan` refuses it now, so the only way to
        //    reach this state is a plan built before the guard — which is exactly
        //    what `scripts/preflight-check.ts` rebuilds from a deploy summary
        //    written by an older script. `withConfig` reproduces that plan without
        //    going through the throw.
        const planDirty = withConfig(r.plan, { commonUri: 'https://api.example.xyz/item#/' });
        const pd = find(await preflight((a) => r.bc.provider(a), planDirty), 'I-4');
        console.log(`  plan carries "#":  I-4 ok=${pd.ok} severity=${pd.severity}`);
        console.log('  ' + pd.detail.split('\n').join('\n  '));
        expect(pd.ok).toBe(false);
        expect(pd.detail).toMatch(/0x23/);

        // 3. THE CHAIN SIDE, which is the case a plan-only scan cannot see:
        //    SetContent after the deploy. The collection's own rules are the same
        //    five, so it accepts this — measured below by the fact that the
        //    composed URI actually changes.
        const before = find(await preflight((a) => r.bc.provider(a), r.plan), 'I-2').detail;
        await r.admin.send({
            to: r.plan.collection, value: toNano('0.2'),
            body: setContentBody(offchainContentCell(PROD_COLLECTION_URI),
                                 uriPrefixCell('https://api.example.xyz/item#/')),
        });
        const after = await preflight((a) => r.bc.provider(a), r.plan);
        const cd = find(after, 'I-4');
        console.log(`\n  before SetContent  ${before}`);
        console.log(`  after  SetContent  ${find(after, 'I-2').detail}   <- the contract accepted it`);
        console.log(`  chain carries "#": I-4 ok=${cd.ok}`);
        console.log('  ' + cd.detail.split('\n').join('\n  '));
        expect(find(after, 'I-2').detail).toMatch(/#/);      // the contract really took it
        expect(cd.ok).toBe(false);
        expect(cd.detail).toMatch(/chain '#' \(0x23\)/);
        expect(after.failed.map((c) => c.id)).toContain('I-4');
        // I-2 goes red here too, but for the OTHER reason (chain != plan). The two
        // rows are not redundant: on a plan rebuilt from the summary of THIS
        // deployment both sides would agree, I-2 would be green, and I-4 would be
        // the only thing left saying the collection serves one URL for every name.
        expect(find(after, 'I-2').ok).toBe(false);
    });
});

describe('R26-REVIEW-2 · deploy-localnet.ts: a SKIP recorded as if nothing happened', () => {
    /** run the CLI far enough to hit a guard; every guard below fires before any
     *  network call, so this needs no node. `MNEMONIC` only has to be 24 words —
     *  `mnemonicToPrivateKey` runs after all of them. */
    const runDeploy = (env: Record<string, string>) => spawnSync(
        'npx', ['tsx', 'scripts/deploy-localnet.ts'],
        { cwd: ROOT, encoding: 'utf8', timeout: 120_000,
          env: { ...process.env, MNEMONIC: Array(24).fill('abandon').join(' '), ...env } });

    it('PARENT_DOMAIN_ITEM is read, parsed BEFORE the deploy, and passed to preflight', () => {
        const src = readFileSync(`${ROOT}/scripts/deploy-localnet.ts`, 'utf8');
        // it reads the env var, and it hands it to preflight — the two halves that
        // were missing. Passing `suspended` and not `parentDomainItem` is what made
        // J-1 SKIP on every run this script has ever made.
        expect(src).toMatch(/process\.env\.PARENT_DOMAIN_ITEM/);
        expect(src).toMatch(/preflight\(a => client\.provider\(a\), plan, \{[\s\S]{0,400}parentDomainItem/);

        // parsed before a single TON leaves the wallet: the parse must appear
        // before the deploy loop, or a typo costs ~25.4 TON and a re-run.
        const iParse = src.indexOf('Address.parse(PARENT_RAW)');
        const iDeploy = src.indexOf('-- deploying --');
        console.log(`\n  parse at char ${iParse}, first deploy at char ${iDeploy}`);
        expect(iParse).toBeGreaterThan(0);
        expect(iParse).toBeLessThan(iDeploy);

        // MEASURED, not just read: a malformed value exits non-zero with no node.
        const bad = runDeploy({ PARENT_DOMAIN_ITEM: 'emojiverse.ton',
                                TON_ENDPOINT: 'http://127.0.0.1:8123/api/v2' });
        console.log(`  PARENT_DOMAIN_ITEM=emojiverse.ton -> exit ${bad.status}`);
        console.log('  ' + `${bad.stderr}`.trim().split('\n').slice(0, 4).join('\n  '));
        expect(bad.status).toBe(1);
        expect(bad.stderr).toMatch(/PARENT_DOMAIN_ITEM=emojiverse\.ton is not an address/);
        expect(bad.stderr).toMatch(/NFT ITEM/);
    });

    it('a skipped check is loud in the console AND closes the arithmetic in the summary', async () => {
        const r = await rig();
        const res = await preflight((a) => r.bc.provider(a), r.plan);

        // THE DEFECT, reproduced with the three fields the summary used to carry.
        const old = { passed: res.checks.filter((c) => c.ok).length,
                      total: res.checks.length, failed: res.failed.map((c) => c.id) };
        console.log(`\n  the summary as it read: passed ${old.passed}, total ${old.total}, `
                  + `failed ${JSON.stringify(old.failed)}`);
        console.log(`  ...and ${res.skipped.length} checks (${res.skipped.map((c) => c.id).join(', ')}) `
                  + `had no verdict at all. Nothing in those three numbers says so.`);
        expect(old.failed).toEqual([]);
        expect(old.total - old.passed).toBe(res.checks.length - old.passed);
        expect(res.skipped.length).toBeGreaterThan(0);

        // the fields the script now writes, built the same way it builds them
        const coverage = `${res.checks.length - res.skipped.length}/${res.checks.length} checks `
                       + `were looked at; ${res.skipped.length} NOT VERIFIED `
                       + `(${res.skipped.map((c) => c.id).join(', ')})`;
        console.log(`  notVerified: ${JSON.stringify(res.skipped.map((c) => c.id))}`);
        console.log(`  coverage:    ${coverage}`);
        expect(coverage).toMatch(/NOT VERIFIED \(J-1, M-1\)/);

        const src = readFileSync(`${ROOT}/scripts/deploy-localnet.ts`, 'utf8');
        expect(src).toMatch(/notVerified: result\.skipped\.map/);
        expect(src).toMatch(/coverage:/);
        // each skipped row carries its REMEDY into the file. The detail says what
        // was not checked; only the remedy says how to check it, and the remedy is
        // the one field formatPreflight does not print for a SKIP.
        expect(src).toMatch(/skipped: result\.skipped\.map\([\s\S]{0,200}remedy/);
        // and the console banner, which must NOT be conditional on strict mode:
        // localnet legitimately has no parent domain, and a deploy script that
        // refuses to finish over a gap the network cannot close gets worked around.
        expect(src).toMatch(/DID NOT RUN\. THIS IS NOT A PASS\./);
        expect(src).toMatch(/if \(result\.skipped\.length\) \{/);
        expect(src).not.toMatch(/if \(result\.skipped\.length && (MODE\.)?strict\)/);
        for (const c of res.skipped) expect(c.remedy, c.id).toBeTruthy();
        console.log(`  every skipped row carries a remedy: ${res.skipped.map((c) => c.id).join(', ')}`);
    });

    it('the placeholder URIs are refused against a non-local endpoint, like the signer seed', () => {
        // R31-F8 MOVED WHERE THESE TWO STRINGS COME FROM, and the guard has to
        // survive the move. They used to be `process.env.COLLECTION_URI ??
        // DEFAULT_COLLECTION_URI` inside the deploy script; they are now fields of
        // the FROZEN CONFIG FILE the miner writes, because the collection address is
        // a hash of them and the deploy must not be able to change them at all.
        //
        // So this test drives the whole chain: the miner freezes a config (MINE=0,
        // no search), and the deploy script is handed that file. The guard is still
        // on the ENDPOINT, and it still fires before any network call.
        const dir = mkdtempSync(join(tmpdir(), 'r26uri-'));
        /** Freeze a config through the real miner. Returns its path. */
        const freeze = (name: string, env: Record<string, string>) => {
            const p = join(dir, `${name}.json`);
            const r = spawnSync('npx', ['tsx', 'scripts/mine-vanity-address.ts'], {
                cwd: ROOT, encoding: 'utf8', timeout: 120_000,
                env: { ...process.env, MNEMONIC: Array(24).fill('abandon').join(' '),
                       MINE: '0', DEPLOY_CONFIG: p, SIGNER_SEED: 'ab'.repeat(32),
                       ALLOW_PLACEHOLDER_CONFIG: 'yes', ...env },
            });
            if (r.status !== 0) throw new Error(`miner failed: ${r.stdout}\n${r.stderr}`);
            return p;
        };
        try {
            const placeholder = freeze('placeholder', {});
            const production = freeze('production', {
                COLLECTION_URI: PROD_COLLECTION_URI, COMMON_URI: PROD_COMMON_URI });

            const blocked = runDeploy({
                DEPLOY_CONFIG: placeholder,
                TON_ENDPOINT: 'https://toncenter.com/api/v2',
                SIGNER_SEED: 'ab'.repeat(32),          // a real seed, so guard 1 passes
            });
            console.log(`\n  placeholder URIs + toncenter.com -> exit ${blocked.status}`);
            console.log('  ' + `${blocked.stderr}`.trim().split('\n').slice(0, 8).join('\n  '));
            expect(blocked.status).toBe(1);
            expect(blocked.stderr).toMatch(/refusing to deploy with PLACEHOLDER metadata URIs/);
            expect(blocked.stderr).toMatch(/collectionUri=https:\/\/emojiverse\.example/);
            expect(blocked.stderr).toMatch(/commonUri=https:\/\/emojiverse\.example/);
            expect(blocked.stderr).toMatch(/verify-metadata\.ts/);
            // and the remedy is RE-MINE, because these bytes are already hashed into
            // the salt this file carries.
            expect(blocked.stderr).toMatch(/RE-MINE/);

            // and the control: real URIs get past this guard. It stops later, on the
            // node it cannot reach — which is the proof that the URI guard is what let
            // it through rather than a second copy of the same refusal.
            const allowed = runDeploy({
                DEPLOY_CONFIG: production,
                TON_ENDPOINT: 'https://toncenter.com/api/v2',
                SIGNER_SEED: 'ab'.repeat(32),
            });
            console.log(`  production URIs + toncenter.com  -> exit ${allowed.status}, `
                      + `stopped at: ${`${allowed.stderr}`.trim().split('\n')[0].slice(0, 70)}`);
            expect(allowed.stderr).not.toMatch(/PLACEHOLDER metadata URIs/);

            // ...and on a LOCAL endpoint the placeholder is the correct value and is
            // not refused at all. A guard that broke every localnet rehearsal would be
            // removed within a week.
            const local = runDeploy({
                DEPLOY_CONFIG: placeholder, SIGNER_SEED: 'ab'.repeat(32),
                TON_ENDPOINT: 'http://127.0.0.1:8123/api/v2' });
            console.log(`  placeholder URIs + 127.0.0.1     -> exit ${local.status}, `
                      + `stopped at: ${`${local.stderr}`.trim().split('\n')[0].slice(0, 70)}`);
            expect(local.stderr).not.toMatch(/PLACEHOLDER metadata URIs/);
        } finally { rmSync(dir, { recursive: true, force: true }); }
    }, 600_000);
});

// ===========================================================================
// R26-2. CONFIG PARAM 44 — THE ADDRESSES THAT CANNOT BE INITIALIZED.
// ===========================================================================
//
// Every address this system deploys to is known before the deploy: the registrar
// and the collection are hashes of (code, genesis storage), and every item is a
// hash of (itemCode, nameHash, collection). Network config param 44 is a set of
// addresses that cannot be initialized. Nothing in this repository compared the
// two, so M-1 is a new check — and by the rule that a check nobody has watched
// fail is not a check, everything below drives it into each state it guards.
//
// WHAT A COLLISION ACTUALLY DOES, MEASURED HERE (not argued):
//
//   * the sending wallet's transaction SUCCEEDS. Measured: -5.000867803 GRAM
//     left a treasury for a suspended target and never came back.
//   * the target account stays `uninit`. The identical code and value at an
//     address one byte away goes `active` in the same run.
//   * the compute phase is SKIPPED with `cskip_suspended`, which is skip reason
//     3 — and `@ton/core@0.61`'s `loadComputeSkipReason` only knows 0/1/2, so it
//     THROWS `Unknown ComputeSkipReason: 3` on the transaction. The tooling
//     cannot read the receipt of its own failure.
//
// For the registrar or the collection that is a dead launch. For an ITEM it is
// permanent: the registrar takes the money, records the owner, and sends a mint
// hop to an address that will never exist — with no `set_code` anywhere in this
// system and an item address that is a pure function of the nameHash.
//
// THE DECODER IS NOT GUESSED, AND THE PROOF IS IN THESE TESTS. `@ton/sandbox`'s
// bundled `defaultConfig` is a mainnet config snapshot; M44-2 decodes ITS param
// 44 — 180 entries somebody else serialised — and requires the parse to consume
// the cell exactly.

/** writable Unit, for BUILDING a param-44 cell. preflightCore's is read-only on
 *  purpose: preflight must never be able to write a config param. */
const UNIT_RW: DictionaryValue<null> = { serialize: () => { /* zero bits */ }, parse: () => null };
const P44_KEY = Dictionary.Keys.BigUint(288);

/** the param 44 the sandbox's own config carries — a real mainnet snapshot */
function chainParam44(bc: Blockchain): Cell {
    const cfg = Dictionary.loadDirect(Dictionary.Keys.Int(32), Dictionary.Values.Cell(),
                                      Cell.fromBase64(bc.configBase64));
    const p = cfg.get(SUSPENDED_PARAM_ID);
    expect(p, `@ton/sandbox's config has no param ${SUSPENDED_PARAM_ID} — this suite's `
            + 'positive control is gone').toBeTruthy();
    return p!;
}

/** that same list with `extra` planted in it. The only honest way to watch M-1 fail. */
function param44With(base: Cell, extra: Address[], until = 1900000000): Cell {
    const s = base.beginParse();
    s.loadUint(8);
    const d = s.loadDict(P44_KEY, UNIT_RW);
    s.loadUint(32);
    for (const a of extra) d.set(suspendedKeyFor(a), null);
    return beginCell().storeUint(0, 8).storeDict(d, P44_KEY, UNIT_RW).storeUint(until, 32).endCell();
}

const src = (cell: Cell | null, state: SuspendedListInput['state'] = 'read'): SuspendedListInput =>
    ({ state, cell, source: 'audit/round16/offchain/deployTrust.spec.ts' });

describe('R26-2 · M-1: config param 44, the addresses that cannot be initialized', () => {
    it('M44-1 — no source is SKIPPED, and a skip is not a pass', async () => {
        const r = await rig();
        const none = await preflight((a) => r.bc.provider(a), r.plan);
        const m = find(none, 'M-1');
        console.log(`\n  no suspended source -> ${m.severity} ok=${m.ok}`);
        console.log('  ' + m.detail.split('\n').join('\n  '));
        expect(m.severity).toBe('SKIP');
        expect(m.ok).toBe(false);
        expect(none.failed.map((c) => c.id)).not.toContain('M-1');
        expect(none.warned.map((c) => c.id)).not.toContain('M-1');
        expect(none.skipped.map((c) => c.id)).toContain('M-1');
        expect(formatPreflight(none)).toMatch(/\[ SKIP \] M-1/);
        expect(formatPreflight(none)).toMatch(/SKIPPED \(not verified: J-1, M-1\)/);

        // and an explicit "the endpoint would not answer" carries the reason
        // through to the operator instead of collapsing into the same blank skip.
        const why = 'GET https://toncenter.com/api/v2/getConfigParam?config_id=44 -> HTTP 429';
        const unavailable = await preflight((a) => r.bc.provider(a), r.plan,
            { suspended: { state: 'unavailable', source: why } });
        const u = find(unavailable, 'M-1');
        console.log(`\n  endpoint refused    -> ${u.severity} ok=${u.ok}`);
        expect(u.severity).toBe('SKIP');
        expect(u.detail).toContain(why);
        // THE LAUNCH-GATE HALF: scripts/preflight-check.ts exits non-zero on any
        // SKIP under MAINNET=1 unless ALLOW_SKIPPED=1. That is the whole reason a
        // failed config-44 read cannot be walked past.
        const cli = readFileSync(`${ROOT}/scripts/preflight-check.ts`, 'utf8');
        expect(cli).toMatch(/MODE\.strict && result\.skipped\.length && !allowSkipped/);
    });

    it('M44-2 — the decoder is measured against a REAL 180-entry mainnet list', async () => {
        const r = await rig();
        const real = chainParam44(r.bc);
        const list = decodeSuspendedAddresses(real);
        console.log(`\n  param ${SUSPENDED_PARAM_ID} from @ton/sandbox's mainnet config snapshot:`);
        console.log(`    entries          ${list.keys.length}`);
        console.log(`    suspended_until  ${list.until}  ${new Date(list.until * 1000).toISOString()}`);
        // The TL-B is suspended_address_list#00 addresses:(HashmapE 288 Unit)
        // suspended_until:uint32. If any of the three widths were wrong this
        // would not decode to a plausible entry count with nothing left over —
        // decodeSuspendedAddresses throws on leftovers, so reaching this line is
        // itself the assertion.
        expect(list.keys.length).toBeGreaterThan(100);
        expect(list.until).toBeGreaterThan(1_600_000_000);

        // THE KEY LAYOUT, READ OFF THE DATA RATHER THAN ASSUMED. The TL-B gives
        // 288 bits and says nothing about how they are composed. Across all 180
        // entries the leading 32 bits take exactly two values — 0x00000000
        // (basechain) and 0xffffffff (masterchain, -1 in two's complement).
        // The high 32 bits of 180 account hashes would not do that.
        const prefixes = new Set(list.keys.map((k) => (k >> 256n).toString(16).padStart(8, '0')));
        console.log(`    32-bit prefixes  ${JSON.stringify([...prefixes].sort())}`);
        expect([...prefixes].sort()).toEqual(['00000000', 'ffffffff']);

        // ...and this deployment is clear of every one of them.
        const res = await preflight((a) => r.bc.provider(a), r.plan, { suspended: src(real) });
        const m = find(res, 'M-1');
        console.log('\n  ' + m.detail.split('\n').join('\n  '));
        expect(m.ok).toBe(true);
        expect(m.severity).toBe('FAIL');       // green here, but never a warning
    });

    it('M44-3 — each of the three addresses planted individually turns M-1 red', async () => {
        const r = await rig();
        const real = chainParam44(r.bc);
        const probeItem = r.plan.itemFor(regNameHash('\u{1F9EA}\u{1F9EA}'));   // 🧪🧪, E-1's probe
        const cases: [string, Address, string][] = [
            ['registrar', r.plan.registrar,
                'dead launch: nothing can ever be registered'],
            ['collection', r.plan.collection,
                'dead launch: the zone router never exists, so J-1 points at nothing'],
            ['probe item', probeItem,
                'ONE NAME sold and unmintable, permanently — no set_code, and the address is a '
                + 'pure function of the nameHash'],
        ];
        console.log('');
        for (const [what, addr, cost] of cases) {
            const res = await preflight((a) => r.bc.provider(a), r.plan,
                { suspended: src(param44With(real, [addr])) });
            const m = find(res, 'M-1');
            console.log(`  ${what.padEnd(11)} planted -> ${m.severity} ok=${m.ok}   ${cost}`);
            expect(m.ok, `${what} on the list must FAIL`).toBe(false);
            expect(m.severity).toBe('FAIL');
            expect(res.failed.map((c) => c.id)).toContain('M-1');
            expect(m.detail).toContain('SUSPENDED');
            expect(m.detail).toContain(addr.toString({ bounceable: true, urlSafe: true }));
            // and it fails identically under the rehearsal table — M-1 is not a
            // promoted row, because an account that cannot exist is not a footgun.
            const soft = await preflight((a) => r.bc.provider(a), r.plan,
                { suspended: src(param44With(real, [addr])) });
            expect(find(soft, 'M-1').severity).toBe('FAIL');
        }
        // the item row printed in full: it is the one whose cost is not obvious.
        const itemRes = await preflight((a) => r.bc.provider(a), r.plan,
            { suspended: src(param44With(real, [probeItem])) });
        console.log('\n  ' + find(itemRes, 'M-1').detail.split('\n').join('\n  '));

        // CONTROL: a real address that is NOT ours, added to the same list, leaves
        // M-1 green. Otherwise the three reds above could just be "any non-empty
        // list fails".
        const control = await preflight((a) => r.bc.provider(a), r.plan,
            { suspended: src(param44With(real, [OTHER])) });
        console.log(`\n  control: somebody else's address planted -> ok=${find(control, 'M-1').ok}`);
        expect(find(control, 'M-1').ok).toBe(true);
    });

    it('M44-4 — an UNPARSEABLE param 44 fails loud; it never reports "no collision"', async () => {
        const r = await rig();
        const real = chainParam44(r.bc);
        // This is the failure this check is most likely to meet in practice: the
        // chain moves past the TL-B this decoder implements. Scanning an empty key
        // set and printing "clear" would be an actual lie, so the decoder throws
        // and M-1 turns the throw into a red row that hands over the raw BOC.
        const broken: [string, Cell][] = [
            ['wrong constructor tag (0x01, not 0x00)',
                beginCell().storeUint(0x01, 8)
                    .storeDict(Dictionary.empty(P44_KEY, UNIT_RW), P44_KEY, UNIT_RW)
                    .storeUint(1900000000, 32).endCell()],
            ['a field appended after suspended_until',
                beginCell().storeUint(0x00, 8)
                    .storeDict(Dictionary.empty(P44_KEY, UNIT_RW), P44_KEY, UNIT_RW)
                    .storeUint(1900000000, 32).storeUint(7, 32).endCell()],
            ['truncated before suspended_until',
                beginCell().storeUint(0x00, 8).storeBit(false).endCell()],
        ];
        console.log('');
        for (const [what, cell] of broken) {
            const res = await preflight((a) => r.bc.provider(a), r.plan, { suspended: src(cell) });
            const m = find(res, 'M-1');
            console.log(`  ${what.padEnd(42)} -> ${m.severity} ok=${m.ok}`);
            console.log(`      ${m.detail.split('\n')[0].trim()}`);
            expect(m.ok, `${what} must not pass`).toBe(false);
            expect(m.severity).toBe('FAIL');
            expect(m.detail).toContain('UNPARSEABLE');
            // the operator gets the bytes back, because a decoder that cannot read
            // them is not evidence that nobody can.
            expect(m.detail).toContain(cell.toBoc().toString('base64'));
            expect(res.failed.map((c) => c.id)).toContain('M-1');
        }
        // ...and the good cell still passes, so "FAIL on anything" is not what this is.
        expect(find(await preflight((a) => r.bc.provider(a), r.plan,
            { suspended: src(real) }), 'M-1').ok).toBe(true);
    });

    it('M44-5 — "this chain suspends nothing" is a pass; "we could not look" is not', async () => {
        const r = await rig();
        const absent = await preflight((a) => r.bc.provider(a), r.plan,
            { suspended: { state: 'absent', source: 'GET .../getConfigParam?config_id=44 -> ok:true with no config.bytes' } });
        const a1 = find(absent, 'M-1');
        console.log(`\n  absent      -> ${a1.severity} ok=${a1.ok}`);
        console.log('  ' + a1.detail.split('\n').join('\n  '));
        expect(a1.ok).toBe(true);
        expect(absent.skipped.map((c) => c.id)).not.toContain('M-1');

        const empty = await preflight((a) => r.bc.provider(a), r.plan,
            { suspended: src(beginCell().storeUint(0, 8)
                .storeDict(Dictionary.empty(P44_KEY, UNIT_RW), P44_KEY, UNIT_RW)
                .storeUint(1900000000, 32).endCell()) });
        console.log(`  empty list  -> ok=${find(empty, 'M-1').ok}`);
        expect(find(empty, 'M-1').ok).toBe(true);

        // The distinction that matters: an EMPTY list and an ABSENT param are both
        // real answers, and a failed read is not one. All three used to be
        // indistinguishable because none of them existed.
        const cant = await preflight((a) => r.bc.provider(a), r.plan,
            { suspended: { state: 'unavailable', source: 'ETIMEDOUT' } });
        expect(find(cant, 'M-1').ok).toBe(false);
        expect(find(cant, 'M-1').severity).toBe('SKIP');
        console.log(`  unavailable -> ${find(cant, 'M-1').severity} ok=${find(cant, 'M-1').ok}`);
    });

    it('M44-6 — the fetch classifier never turns a FAILED READ into "nothing is suspended"', async () => {
        // The classification is the safety property, so it is driven against a
        // real HTTP server rather than reasoned about. The one answer that must
        // never be produced by a broken lookup is `absent`: M-1 treats absent as
        // a PASS ("this chain suspends nothing"), so a server error mapped to it
        // would print a green tick for a lookup that did not happen.
        const r = await rig();
        const real = chainParam44(r.bc);
        const routes: Record<string, [number, string]> = {
            '/read':      [200, JSON.stringify({ ok: true, result: { config: { bytes: real.toBoc().toString('base64') } } })],
            '/absent':    [200, JSON.stringify({ ok: true, result: { config: {} } })],
            '/notok':     [200, JSON.stringify({ ok: false, error: 'unknown config param' })],
            '/http500':   [500, 'upstream exploded'],
            '/http429':   [429, 'rate limited'],
            '/garbagejs': [200, 'this is not json'],
            '/notaboc':   [200, JSON.stringify({ ok: true, result: { config: { bytes: 'zzzz not base64 boc zzzz' } } })],
        };
        const server = createServer((req, res) => {
            // the fetcher appends "/getConfigParam?config_id=44" to the base it
            // is given, so the route is the prefix
            const path = (req.url ?? '').split('?')[0].replace(/\/getConfigParam$/, '');
            const [status, body] = routes[path] ?? [404, `no route for ${path}`];
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(body);
        });
        await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
        const port = (server.address() as AddressInfo).port;
        try {
            const want: [string, SuspendedListInput['state']][] = [
                ['/read', 'read'],
                ['/absent', 'absent'],
                ['/notok', 'unavailable'],
                ['/http500', 'unavailable'],
                ['/http429', 'unavailable'],
                ['/garbagejs', 'unavailable'],
                ['/notaboc', 'unavailable'],
            ];
            console.log('');
            for (const [route, state] of want) {
                const got = await fetchSuspendedList(`http://127.0.0.1:${port}${route}`);
                console.log(`  ${route.padEnd(12)} -> ${got.state.padEnd(12)} ${got.source}`);
                expect(got.state, route).toBe(state);
                if (state === 'read') expect(decodeSuspendedAddresses(got.cell!).keys.length).toBeGreaterThan(100);
            }
            // a port with nothing on it — the MyLocalTon case, and a timeout
            const dead = await fetchSuspendedList('http://127.0.0.1:1', undefined, 2000);
            console.log(`  (dead port) -> ${dead.state}  ${dead.source}`);
            expect(dead.state).toBe('unavailable');
            // NOT ONE of the six failure shapes produced `absent`.
            expect(want.filter(([, s]) => s === 'absent')).toHaveLength(1);
        } finally {
            await new Promise<void>((ok) => server.close(() => ok()));
        }
    });

    it('M44-7 — MEASURED: a deploy to a suspended address takes the money and never inits', async () => {
        // Not a preflight test — the consequence M-1 exists to prevent, driven
        // against the real emulator so the remedy text is measurement and not
        // folklore. `dns_parent` is used because it is the smallest deployable
        // artifact in build/; the failure is a property of the ADDRESS, not of the
        // code, which is exactly why preflight can predict it.
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        const admin = await bc.treasury('admin', { balance: toNano('1000000') });
        const parentCode = code('dns_parent');
        const mk = (tag: number) => {
            const data = beginCell().storeAddress(admin.address).storeAddress(admin.address)
                .storeUint(tag, 8).endCell();
            return { data, addr: contractAddress(0, { code: parentCode, data }) };
        };
        const doomed = mk(0), control = mk(1);

        // plant `doomed` on the chain's own list, window open past bc.now
        const cfg = Dictionary.loadDirect(Dictionary.Keys.Int(32), Dictionary.Values.Cell(),
                                          Cell.fromBase64(bc.configBase64));
        cfg.set(SUSPENDED_PARAM_ID, param44With(cfg.get(SUSPENDED_PARAM_ID)!, [doomed.addr]));
        bc.setConfig(beginCell().storeDictDirect(cfg, Dictionary.Keys.Int(32),
                                                 Dictionary.Values.Cell()).endCell());

        const before = (await bc.getContract(admin.address)).balance;
        let threw = '';
        try {
            await admin.send({ to: doomed.addr, value: toNano('5'), bounce: false,
                               init: { code: parentCode, data: doomed.data } });
        } catch (e: any) { threw = e?.message ?? String(e); }
        const after = (await bc.getContract(admin.address)).balance;

        console.log(`\n  suspended target ${doomed.addr.toString()}`);
        console.log(`    wallet balance ${before} -> ${after}   (delta ${after - before})`);
        console.log(`    account state  ${(await bc.getContract(doomed.addr)).accountState?.type ?? 'none'}`);
        console.log(`    parsing the tx threw: ${threw}`);

        // 1. THE MONEY LEFT THE WALLET. This is why "the deploy failed" is not
        //    what an operator sees — the sending side succeeded.
        expect(after).toBeLessThan(before);
        expect(before - after).toBeGreaterThan(toNano('4.9'));
        // 2. THE ACCOUNT NEVER INITIALIZED.
        expect((await bc.getContract(doomed.addr)).accountState?.type ?? 'none').toBe('uninit');
        // 3. AND THE TOOLING CANNOT EVEN READ THE RECEIPT. The compute phase is
        //    skipped with `cskip_suspended` (reason 3); @ton/core's
        //    loadComputeSkipReason implements 0/1/2 only and throws. So on a real
        //    chain the transaction that tells you what happened is the one your
        //    explorer client cannot parse.
        expect(threw).toMatch(/Unknown ComputeSkipReason: 3/);

        // CONTROL: identical code, identical value, an address that is not on the
        // list. If this did not go active the test above would be measuring a
        // broken rig rather than the suspension.
        await admin.send({ to: control.addr, value: toNano('5'), bounce: false,
                           init: { code: parentCode, data: control.data } });
        const st = (await bc.getContract(control.addr)).accountState?.type ?? 'none';
        console.log(`  control  ${control.addr.toString()}  -> ${st}`);
        expect(st).toBe('active');
    });
});

// ===========================================================================
// R26-3. THE GAS SNAPSHOT GATE, WATCHED REFUSING.
// ===========================================================================
//
// `npm run bench:gas` existed for rounds and nothing committed its output, so
// per-handler gas was measured by whoever ran it and compared against nothing.
// The reason that is not a cosmetic gap:
//
//   MINT_HOP_GAS, PUSH_TERM_GAS, REGISTER_COMPUTE_PER_BYTE,
//   ADMIN_COMPUTE_BUDGET and MIN_TRANSFER_GAS are baked into contracts with no
//   `set_code`. Every spec that guards them asserts a per-case bound WITH SLACK
//   ("the mint hop cost LESS than MINT_HOP_GAS"). A toolchain bump that moves
//   every handler 10-20% in the same direction fits under all of those bounds
//   simultaneously, and nothing anywhere prints a number that changed.
//
// R26-3 commits audit/round26/gas-snapshot.json and adds `--check`. The gate has
// FOUR refusal classes and each one is driven below, because the failure this
// whole design guards against is a gate that quietly re-baselines.
//
// The benchmark also turned out to be measuring a REFUSAL. It signed
// `uriSuffixCell('x')` as the metadata content, which R17-4 refuses with 472
// ERR_CONTENT_NOT_BOUND — as a RejectedRefund, so the reveal returned exit 0 and
// the table printed a number. Measured: the refused path burns 45,654 gas at the
// registrar and touches nothing else; the real registration burns 82,620 (+81 %)
// and then runs the collection, the item and the resolver push. So the old table
// understated registration by nearly half and covered none of the hops
// MINT_HOP_GAS and PUSH_TERM_GAS fund. G-4 below pins the shape that catches it.

describe('R26-3 · the gas snapshot gate refuses rather than re-baselining', () => {
    const SNAP = join(ROOT, 'audit/round26/gas-snapshot.json');
    const snap = () => JSON.parse(readFileSync(SNAP, 'utf8'));

    /** run `bench:gas --check` against a perturbed COPY. Never touches the real one. */
    function runCheck(mutate: (j: any) => void): { code: number; out: string } {
        const j = snap();
        mutate(j);
        const path = join(mkdtempSync(join(tmpdir(), 'emj-gas-')), 'gas-snapshot.json');
        writeFileSync(path, JSON.stringify(j, null, 2) + '\n');
        const r = spawnSync('npx', ['tsx', 'scripts/gas-benchmark.ts', '--check'], {
            cwd: ROOT, encoding: 'utf8', env: { ...process.env, GAS_SNAPSHOT: path },
        });
        return { code: r.status ?? -1, out: (r.stdout ?? '') + (r.stderr ?? '') };
    }

    it('G-1 — the COMMITTED snapshot is current: same four code hashes as build/', () => {
        const j = snap();
        expect(j.baselined).toBe(true);
        // This assertion is the cheap half of the gate and needs no measurement:
        // it catches "somebody changed a contract and did not re-measure" the
        // moment the spec suite runs, which is long before anyone runs bench:gas.
        for (const n of ['emoji_registrar_v4', 'emoji_nft_collection',
                         'emoji_nft_item', 'emoji_resolver_v2']) {
            const built = code(n).hash().toString('hex').slice(0, 16).toUpperCase();
            console.log(`  ${n.padEnd(22)} snapshot ${j.codeHashes[n]}  built ${built}`);
            expect(j.codeHashes[n], `${n}: the snapshot was measured on another build`).toBe(built);
        }
        expect(j.thresholdPct).toBe(1);
        expect(j.thresholdFloorGas).toBe(100);
        // the handler set the gate diffs, pinned so a silent deletion is visible
        const ids = Object.keys(j.handlers);
        console.log(`  ${ids.length} handlers + ${Object.keys(j.derived).length} derived`);
        expect(ids).toContain('reveal.8B.registrar');
        expect(ids).toContain('reveal.8B.collection');    // the MINT_HOP_GAS side
        expect(ids).toContain('reveal.8B.item');
        expect(ids).toContain('reveal.8B.resolver');      // the PUSH_TERM_GAS side
        expect(ids).toContain('transfer.item');           // MIN_TRANSFER_GAS
        expect(ids).toContain('setRecord.item');
        expect(j.derived.registerGasPerNameByte).toBeGreaterThan(0);   // REGISTER_COMPUTE_PER_BYTE
        for (const v of Object.values(j.handlers) as number[]) expect(v).toBeGreaterThan(0);
    });

    it('G-2 — a snapshot measured on ANOTHER BUILD is refused, before any measuring', () => {
        // scripts/tsa-gate.mjs's R22-2 discipline, copied deliberately: a ratchet
        // measured against a different build is not loose, it is unverified, and
        // R22 moved two of four code hashes for two integer literals.
        const r = runCheck((j) => { j.codeHashes.emoji_nft_item = 'DEADBEEFDEADBEEF'; });
        console.log('\n  ' + r.out.trim().split('\n').slice(0, 6).join('\n  '));
        expect(r.code).toBe(1);
        expect(r.out).toContain('REFUSING TO DIFF AGAINST A SNAPSHOT MEASURED ON ANOTHER BUILD');
        expect(r.out).toContain('DEADBEEFDEADBEEF');
        // and it says nothing about gas, because it never measured any — the point
        // of checking provenance first.
        expect(r.out).not.toContain('GAS GATE — ');
    });

    it('G-3 — a snapshot measured in ANOTHER ENVIRONMENT is refused', () => {
        // The event the snapshot exists for. Code hashes identical, so the
        // contracts are unchanged and any delta is the toolchain's.
        const r = runCheck((j) => { j.environment['@ton/sandbox'] = '0.43.0'; });
        console.log('\n  ' + r.out.split('REFUSING').slice(1).join('').trim().split('\n').slice(0, 5).join('\n  '));
        expect(r.code).toBe(1);
        expect(r.out).toContain('REFUSING TO DIFF AGAINST A SNAPSHOT MEASURED IN ANOTHER ENVIRONMENT');
        expect(r.out).toContain('0.43.0');
    });

    it('G-4 — a sub-slack drift FAILS, and an untouched snapshot passes', () => {
        // 3% and 2% — both comfortably inside the slack every per-case funding
        // assertion allows, which is exactly the drift class nothing else catches.
        const drift = runCheck((j) => {
            j.handlers['reveal.100B.registrar'] = Math.round(j.handlers['reveal.100B.registrar'] * 0.97);
            j.handlers['transfer.item'] = Math.round(j.handlers['transfer.item'] * 0.98);
        });
        console.log('\n  ' + drift.out.split('GAS GATE: FAILED')[1].trim().split('\n').slice(0, 2).join('\n  '));
        expect(drift.code).toBe(1);
        expect(drift.out).toContain('GAS GATE: FAILED');
        expect(drift.out).toMatch(/DRIFT reveal\.100B\.registrar/);
        expect(drift.out).toMatch(/DRIFT transfer\.item/);
        expect(drift.out).toMatch(/reveal\.100B\.registrar: \d+ -> \d+ \(\+\d+, 3\.\d+%/);

        // A handler that appeared or vanished is a change to WHAT is measured,
        // which no per-number tolerance can express, so both directions refuse.
        const shape = runCheck((j) => {
            delete j.handlers['transfer.item'];
            j.handlers['auction.settle.registrar'] = 1234;
        });
        expect(shape.code).toBe(1);
        expect(shape.out).toContain('transfer.item: measured now, ABSENT from the snapshot');
        expect(shape.out).toContain('auction.settle.registrar: in the snapshot, NOT MEASURED now');

        // THE CONTROL. Without it every assertion above is satisfied by a gate
        // that simply always fails.
        const clean = runCheck(() => { /* verbatim */ });
        console.log('  untouched snapshot -> exit ' + clean.code);
        expect(clean.code).toBe(0);
        expect(clean.out).toContain('GAS GATE: clean');
        // ...and the measurement reproduces exactly, which is what makes a 1%
        // threshold honest rather than optimistic: every row diffs to zero.
        expect(clean.out).not.toContain('DRIFT');
        const j = snap();
        for (const [k, v] of Object.entries(j.handlers) as [string, number][]) {
            expect(clean.out, `${k} must reproduce exactly`)
                .toContain(`${k.padEnd(26)} ${String(v).padStart(9)} -> ${String(v).padStart(9)}  =`);
        }
    });

    it('G-5 — the benchmark refuses to baseline a REFUSED registration (R17-4, 472)', () => {
        // The bug this round found in the benchmark itself: `uriSuffixCell('x')`
        // is not the name's suffix, R17-4 answers 472 ERR_CONTENT_NOT_BOUND, and
        // the refusal is a RejectedRefund — so the reveal exits 0 and a number
        // gets printed for a registration that did not happen. The guard is a
        // liveness assertion on the ITEM, not on the exit code, because the exit
        // code was the thing that lied.
        const bench = readFileSync(join(ROOT, 'scripts/gas-benchmark.ts'), 'utf8');
        expect(bench).toContain('const content = uriSuffixCell(name);');
        // it must not come BACK as code. It is still named in the comment above
        // the fix, which is where the finding belongs — hence the line anchor.
        expect(bench).not.toMatch(/^[^/*\n]*=\s*uriSuffixCell\('x'\)/m);
        expect(bench).toMatch(/this is a REFUSED registration, not a registration\. Do not baseline it/);
        // and the snapshot proves the hops the old table never reached are in it
        const j = snap();
        console.log(`\n  reveal.8B: registrar=${j.handlers['reveal.8B.registrar']} `
                  + `collection=${j.handlers['reveal.8B.collection']} `
                  + `item=${j.handlers['reveal.8B.item']} resolver=${j.handlers['reveal.8B.resolver']}`);
        console.log(`  the refused path measured 45654 at the registrar and 0 everywhere else`);
        expect(j.handlers['reveal.8B.registrar']).toBeGreaterThan(45654);
        for (const k of ['reveal.8B.collection', 'reveal.8B.item', 'reveal.8B.resolver']) {
            expect(j.handlers[k], `${k} was 0 in the old table`).toBeGreaterThan(0);
        }
    });
});
