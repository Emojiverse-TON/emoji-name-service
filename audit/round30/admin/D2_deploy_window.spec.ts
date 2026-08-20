/**
 * R30/D2 — THE DEPLOY AND LAUNCH WINDOW.
 *
 * The plan `scripts/deployPlan.ts` emits is five messages:
 *
 *   1  deploy registrar        (genesis: nftCollection = null, policyHash = 0)
 *   2  deploy collection       (genesis: minter = the registrar)
 *   3  SetNftCollection  -> registrar     STAGES the pointer
 *   4  AnnounceMinter    -> collection    the collection relays ConfirmNftCollection
 *   5  SetResolver       -> collection    cosmetic; points collection_resolver at itself
 *
 * and `docs/LAUNCH_READINESS.md` then adds, by hand:
 *   6  LockHandover (collection)      7  SetNormalizationPolicy
 *   8  LockNormalizationPolicy        9  SetFirstYearPrice
 *  10  delegate emojiverse.ton -> collection    11 admin -> multisig
 *
 * This spec walks that sequence and asks, at every gap, what a stranger can do.
 */
import { describe, it, expect } from 'vitest';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import { readFileSync } from 'fs';
import { buildDeployPlan, Artifact } from '../../../scripts/deployPlan';
import { preflight } from '../../../scripts/preflightCore';
import {
    setAttestationClock, regNameHash, uriSuffixCell, nameCell, commitBody, commitmentHash,
    revealBody, signAttestationV2, ATT_PURPOSE, setNftCollectionBody, confirmNftCollectionBody,
    adoptItemBody, ADOPT_ITEM_MIN_VALUE, lockImportsBody, setNormalizationPolicyBody,
    lockNormalizationPolicyBody,
} from '../../../wrappers/EmojiRegistrarV4';
import {
    announceMinterBody, setResolverBody, lockHandoverBody, itemInitStateCell,
    readNameData, COLLECTION_HANDOVER_TIMELOCK,
} from '../../../wrappers/EmojiNft';
import { policyHash } from '../../../wrappers/normalization';

const code = (n: Artifact | string): Cell => Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));
const log = (s = '') => console.log('  ' + s);
const G = (n: string) => toNano(n);
const exitAt = (r: any, a: Address) => {
    const tx = r.transactions.filter((t: any) => t.inMessage?.info?.dest?.equals?.(a)).pop();
    return tx?.description?.computePhase?.exitCode;
};

/** Deploy steps 1-2 only. Wiring is left to each test. */
async function rig(opts: { wire?: boolean } = {}) {
    const bc = await Blockchain.create();
    bc.now = 1800000000;
    setAttestationClock(bc);
    const admin = await bc.treasury('admin', { balance: toNano('1000000') });
    const signerKp = keyPairFromSeed(Buffer.alloc(32, 7));
    const plan = buildDeployPlan({ admin: admin.address, signerPublicKey: signerKp.publicKey, code });
    for (const d of plan.deploys) {
        await bc.sendMessage(internal({ from: admin.address, to: d.address, value: d.value,
            body: beginCell().endCell(), stateInit: { code: d.code, data: d.data } }));
    }
    if (opts.wire) for (const w of plan.wiring) await admin.send({ to: w.to, value: w.value, body: w.body });
    return { bc, admin, signerKp, plan };
}

async function retailRegister(r: Awaited<ReturnType<typeof rig>>,
                              buyer: SandboxContract<TreasuryContract>, name: string,
                              boundPolicy = 0n) {
    const h = regNameHash(name), content = uriSuffixCell(name), salt = 0x5aa5n;
    await buyer.send({ to: r.plan.registrar, value: G('0.1'),
        body: commitBody(commitmentHash(h, salt, buyer.address)) });
    r.bc.now = (r.bc.now ?? 0) + 120;
    const ops = (await r.bc.runGetMethod(r.plan.registrar, 'registerOpsBudget',
        [{ type: 'int', value: BigInt(Buffer.byteLength(name, 'utf8')) } as any])).stackReader.readBigNumber();
    const cost = (await r.bc.runGetMethod(r.plan.registrar, 'priceRegister',
        [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
    const until = (r.bc.now ?? 0) + 1800;
    const sig = signAttestationV2(h, 2, content, r.signerKp.secretKey, until, r.plan.registrar,
                                  buyer.address, boundPolicy, ATT_PURPOSE.reveal);
    const res = await buyer.send({ to: r.plan.registrar, value: cost + ops + G('0.3'),
        body: revealBody({ nameHash: h, salt, newOwner: buyer.address, rawName: nameCell(name),
                           emojiCount: 2, numYears: 1, content, sigValidUntil: until, signature: sig }) });
    return { h, res, item: r.plan.itemFor(h), cost, ops };
}

const NAME = '\u{1F680}\u{1F319}';

describe('R30/D2 — what a stranger can do between the deploy steps', () => {
    it('D2-1 GAP 2->3: registration is LIVE the moment the registrar is deployed. '
     + 'A name bought before the collection is wired is paid for and gets NO NFT.', async () => {
        const r = await rig();
        const buyer = await r.bc.treasury('buyer', { balance: toNano('100000') });
        const nftc = (await r.bc.runGetMethod(r.plan.registrar, 'nftCollection')).stackReader.readAddressOpt();
        log(`nftCollection() before wiring : ${nftc}`);
        expect(nftc).toBeNull();

        const before = await buyer.getBalance();
        const { h, res, item, cost } = await retailRegister(r, buyer, NAME);
        const after = await buyer.getBalance();
        const reg = (await r.bc.runGetMethod(r.plan.registrar, 'ownerOf',
            [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
        const st = await r.bc.getContract(item);
        log(`Reveal exit                   : ${exitAt(res, r.plan.registrar)}`);
        log(`registry owner                : ${reg?.toString().slice(0, 12)}…`);
        log(`item account                  : ${st.accountState?.type ?? 'uninit'}`);
        log(`buyer paid                    : ${Number(before - after) / 1e9} TON (list price ${Number(cost) / 1e9})`);
        expect(exitAt(res, r.plan.registrar)).toBe(0);
        expect(reg!.equals(buyer.address)).toBe(true);
        expect(st.accountState?.type).not.toBe('active');

        // ...and V7-18b's escape hatch holds: the FIRST wiring is still allowed
        // even with totalNames > 0.
        for (const w of r.plan.wiring) await r.admin.send({ to: w.to, value: w.value, body: w.body });
        const nftc2 = (await r.bc.runGetMethod(r.plan.registrar, 'nftCollection')).stackReader.readAddressOpt();
        const total = (await r.bc.runGetMethod(r.plan.registrar, 'totalNames')).stackReader.readNumber();
        log(`after wiring, totalNames=${total}, nftCollection=${nftc2?.toString().slice(0, 12)}…  (V7-18b holds)`);
        expect(nftc2!.equals(r.plan.collection)).toBe(true);

        // AdoptItem repairs the orphan — and what it produces is worth measuring.
        const heal = await buyer.send({ to: r.plan.registrar, value: ADOPT_ITEM_MIN_VALUE + G('0.3'),
            body: adoptItemBody(h) });
        const nd = readNameData((await r.bc.runGetMethod(item, 'get_name_data')).stackReader as any);
        const dom = await r.bc.runGetMethod(item, 'get_domain');
        const domBits = (dom.stack[0] as any).cell.beginParse().remainingBits;
        const nftData = await r.bc.runGetMethod(item, 'get_nft_data');
        const individual = (nftData.stack[4] as any).cell as Cell;
        const uriR = await r.bc.runGetMethod(r.plan.collection, 'get_nft_content',
            [{ type: 'int', value: h } as any, { type: 'cell', cell: individual } as any]);
        const sl = (uriR.stack[0] as any).cell.beginParse(); sl.loadUint(8);
        log(`AdoptItem exit ${exitAt(heal, item)}   owner=${nd.owner?.toString().slice(0, 12)}…`);
        log(`repaired item get_domain bits : ${domBits}   composed URI: "${sl.loadStringTail()}"`);
        expect(nd.owner!.equals(buyer.address)).toBe(true);
        expect(domBits).toBe(0);
        log('-> the name is owned/transferable/renewable but has NO name string and');
        log('   the bare collection prefix as its URI: a blank tile everywhere.');
        log('   The signer refuses to serve in this window (S9). That gate IS the');
        log('   control — there is no on-chain one.');
    });

    it('D2-2 GAP 3->4: a stranger cannot promote a collection pointer, and a wrong '
     + 'sender is refunded rather than confiscated', async () => {
        const r = await rig();
        const mallory = await r.bc.treasury('mallory', { balance: toNano('1000') });
        // stage the real pointer
        await r.admin.send({ to: r.plan.registrar, value: G('0.2'),
            body: setNftCollectionBody(r.plan.collection) });
        // a stranger tries to confirm from their own address
        const before = await mallory.getBalance();
        const res = await mallory.send({ to: r.plan.registrar, value: G('1'),
            body: confirmNftCollectionBody() });
        const after = await mallory.getBalance();
        const nftc = (await r.bc.runGetMethod(r.plan.registrar, 'nftCollection')).stackReader.readAddressOpt();
        log(`stranger ConfirmNftCollection : exit ${exitAt(res, r.plan.registrar)}  nftCollection=${nftc}`);
        log(`stranger net cost             : ${Number(before - after) / 1e9} TON of 1.0 sent (refunded)`);
        expect(nftc).toBeNull();
        expect(Number(before - after) / 1e9).toBeLessThan(0.02);
        // a stranger cannot STAGE either
        const st2 = await mallory.send({ to: r.plan.registrar, value: G('0.3'),
            body: setNftCollectionBody(mallory.address) });
        log(`stranger SetNftCollection     : exit ${exitAt(st2, r.plan.registrar)} (401 NOT_ADMIN)`);
        expect(exitAt(st2, r.plan.registrar)).toBe(401);
    });

    it('D2-3 a squatter shell at the derived item address does NOT block the mint', async () => {
        const r = await rig({ wire: true });
        const buyer = await r.bc.treasury('buyer', { balance: toNano('100000') });
        const mallory = await r.bc.treasury('mallory', { balance: toNano('1000') });
        const h = regNameHash(NAME);
        const item = r.plan.itemFor(h);
        // R17-1's cohort: anybody can deploy the item's own genesis state for pennies.
        await r.bc.sendMessage(internal({
            from: mallory.address, to: item, value: G('0.06'), body: beginCell().endCell(),
            stateInit: { code: r.plan.itemCode, data: itemInitStateCell(h, r.plan.collection) } }));
        const pre = await r.bc.getContract(item);
        log(`squatted item account state   : ${pre.accountState?.type}`);
        const { res } = await retailRegister(r, buyer, NAME);
        const nd = readNameData((await r.bc.runGetMethod(item, 'get_name_data')).stackReader as any);
        log(`after the buyer registers     : item exit ${exitAt(res, item)}  owner=${nd.owner?.toString().slice(0, 12)}…`);
        expect(nd.owner!.equals(buyer.address)).toBe(true);
        log('-> the address derivation pins the genesis state, so the only thing a');
        log('   squatter can deploy there is OUR contract with owner == null.');
    });

    it('D2-4 an admin PRE-SEIZURE during the deploy window is not permanent — the '
     + 'registrar mint is authoritative and overrides it', async () => {
        const r = await rig({ wire: true });
        const buyer = await r.bc.treasury('buyer', { balance: toNano('100000') });
        const mallory = await r.bc.treasury('mallory', { balance: toNano('1000') });
        const { mintBody } = await import('../../../wrappers/EmojiNft');
        const h = regNameHash(NAME);
        const item = r.plan.itemFor(h);
        await r.admin.send({ to: r.plan.collection, value: G('1'),
            body: mintBody({ nameHash: h, owner: mallory.address,
                             expiresAt: (r.bc.now ?? 0) + 9 * 31536000, isReserved: true,
                             emojiCount: 2, individualContent: uriSuffixCell(NAME) }) });
        let nd = readNameData((await r.bc.runGetMethod(item, 'get_name_data')).stackReader as any);
        log(`pre-seized  owner=${nd.owner?.toString().slice(0, 12)}… reserved=${nd.isReserved} `
          + `expiresAt=${nd.expiresAt}`);
        expect(nd.owner!.equals(mallory.address)).toBe(true);
        const { res } = await retailRegister(r, buyer, NAME);
        nd = readNameData((await r.bc.runGetMethod(item, 'get_name_data')).stackReader as any);
        log(`after retail registration      owner=${nd.owner?.toString().slice(0, 12)}… `
          + `reserved=${nd.isReserved}  item exit ${exitAt(res, item)}`);
        expect(nd.owner!.equals(buyer.address)).toBe(true);
        expect(nd.isReserved).toBe(false);
    });

    it('D2-5 ORDERING: LockHandover before SetResolver/SetContent costs 48h; '
     + 'LockNormalizationPolicy before SetNormalizationPolicy is refused; '
     + 'LockImports on an empty registry is refused', async () => {
        const r = await rig();
        // steps 3,4 only — the runbook order — then pull the lock EARLY (step 5 skipped)
        await r.admin.send({ to: r.plan.registrar, value: G('0.2'),
            body: setNftCollectionBody(r.plan.collection) });
        await r.admin.send({ to: r.plan.collection, value: G('0.2'), body: announceMinterBody() });
        await r.admin.send({ to: r.plan.collection, value: G('0.2'), body: lockHandoverBody() });
        await r.admin.send({ to: r.plan.collection, value: G('0.2'),
            body: setResolverBody(r.plan.collection) });
        let cr = await r.bc.runGetMethod(r.plan.collection, 'collection_resolver');
        const live = cr.stackReader.readAddress();
        log(`SetResolver after LockHandover: collection_resolver() = ${live.toString().slice(0, 12)}… `
          + `(still ADMIN — the change is staged for 48h)`);
        expect(live.equals(r.admin.address)).toBe(true);
        log('-> deployPlan.ts emits SetResolver as wiring step 5 and LAUNCH_READINESS');
        log('   puts LockHandover at step 2. Doing them in the documented order is');
        log('   fine; doing them in the LISTED order (lock, then wire) is a 48h stall.');

        // the two registrar locks
        const li = await r.admin.send({ to: r.plan.registrar, value: G('0.2'), body: lockImportsBody() });
        log(`LockImports on an empty registry: exit ${exitAt(li, r.plan.registrar)} (407 NAME_NOT_FOUND, R17-26)`);
        expect(exitAt(li, r.plan.registrar)).toBe(407);
        const ln = await r.admin.send({ to: r.plan.registrar, value: G('0.2'),
            body: lockNormalizationPolicyBody() });
        log(`LockNormalizationPolicy first   : exit ${exitAt(ln, r.plan.registrar)} (466 BAD_POLICY_HASH)`);
        expect(exitAt(ln, r.plan.registrar)).toBe(466);
    });

    it('D2-6 a name CAN be registered before the policy hash is published, and '
     + 'publishing afterwards is not blocked by it', async () => {
        const r = await rig({ wire: true });
        const buyer = await r.bc.treasury('buyer', { balance: toNano('100000') });
        const { h } = await retailRegister(r, buyer, NAME, 0n);     // attestation binds policyHash 0
        const total = (await r.bc.runGetMethod(r.plan.registrar, 'totalNames')).stackReader.readNumber();
        log(`registered under policyHash 0 : totalNames=${total}`);
        expect(total).toBe(1);
        const H = policyHash();
        const sp = await r.admin.send({ to: r.plan.registrar, value: G('0.2'),
            body: setNormalizationPolicyBody(H) });
        const lp = await r.admin.send({ to: r.plan.registrar, value: G('0.2'),
            body: lockNormalizationPolicyBody() });
        const pol = await r.bc.runGetMethod(r.plan.registrar, 'normalizationPolicy');
        log(`SetNormalizationPolicy exit ${exitAt(sp, r.plan.registrar)}, Lock exit ${exitAt(lp, r.plan.registrar)}, `
          + `locked=${(pol.stackReader.readBigNumber(), pol.stackReader.readBoolean())}`);
        log('-> there is NO on-chain gate that says "do not sell before the policy is');
        log('   published". The only gate is the signer\'s POLICY_UNPUBLISHED refusal,');
        log('   which ALLOW_UNPUBLISHED_POLICY=yes turns off.');
        expect(exitAt(sp, r.plan.registrar)).toBe(0);
    });

    it('D2-7 AddResolver moves the registration floor a front end quotes, instantly '
     + 'and with no lock to stop it', async () => {
        const r = await rig({ wire: true });
        const q = async () => (await r.bc.runGetMethod(r.plan.registrar, 'registerOpsBudget',
            [{ type: 'int', value: 8n } as any])).stackReader.readBigNumber();
        const before = await q();
        const { addResolverBody } = await import('../../../wrappers/EmojiRegistrarV4');
        const fake = new Address(0, Buffer.alloc(32, 9));
        const rows: string[] = [`0 resolvers  ${Number(before) / 1e9} TON`];
        for (let i = 1; i <= 4; i++) {
            const a = new Address(0, Buffer.alloc(32, 9 + i));
            const res = await r.admin.send({ to: r.plan.registrar, value: G('0.3'), body: addResolverBody(a) });
            const n = (await r.bc.runGetMethod(r.plan.registrar, 'resolverCount')).stackReader.readNumber();
            rows.push(`${n} resolvers  ${Number(await q()) / 1e9} TON   (AddResolver exit ${exitAt(res, r.plan.registrar) ?? 0})`);
        }
        for (const row of rows) log(row);
        const after = await q();
        expect(after).toBeGreaterThan(before);
        log('-> MAX_RESOLVERS = 3, so the ceiling is bounded; but the change is');
        log('   INSTANT, has no lock, and a front end holding a cached quote');
        log('   underpays and gets 406 ERR_INSUFFICIENT_PAYMENT (refunded).');
        log('   Preflight D-1 (FAIL) is the only thing watching this field.');
    });
});
