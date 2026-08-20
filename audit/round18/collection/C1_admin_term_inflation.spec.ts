// R18-C1 — R17-8. The collection admin may no longer write ANY item's term.
//
// R17-8's measured harm, verbatim from AUDIT_R17_WIDE_ANGLE:
//
//   registry expiry 1831536120   item expiry 1831536120
//   UpdateExpiryReq(now+10y) from COLLECTION ADMIN: exit 0, -> 2115360120 (+9.00y)
//   PushTerm heal: registrar exit 0, item exit 414, item expiry UNCHANGED
//   past registry expiry+grace: registrar isAvailable=true, item isWithinGrace=true
//   lapsed holder can still SELL the NFT: item exit 0
//
// The fix removes `storage.admin` from `UpdateExpiryReq`'s sender set entirely.
// A1-A3 prove the door is shut; A4-A7 are the over-fix controls that prove the
// minter arm — the ONLY arm any runbook, script or integration path uses — is
// bit-for-bit what it was, including R9-5's minter-only PERMANENT sentinel and
// R7-3's horizon.
//
// A8 is the load-bearing justification for REMOVING the arm rather than gating it
// to `owner == null`: the item refuses a term write on an unowned item before it
// looks at anything else, so the arm's only reachable effect was on a LIVE item —
// which is precisely the harm. There was no seeding case to preserve.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address } from '@ton/core';
import {
    deployStack, GRAM, YEAR, PERMANENT_EXPIRY, E, N, Stack,
    exitOf, itemTerm, itemData, accType, sendFrom, itemInit, uriSuffixCell, regNameHash,
} from './_r18';
import { attest, sigUntil, registerOps } from '../../../tests/_fixture';
import * as R from '../../../wrappers/EmojiRegistrarV4';
import { announceMinterBody } from '../../../wrappers/EmojiNft';

const NAME = '\u{1F680}\u{1F319}';           // 🚀🌙
const UNMINTED = '\u{1F41B}\u{1F41E}';       // 🐛🐞 — never minted anywhere here

describe('R18-C1 — R17-8: the admin arm on UpdateExpiryReq is gone', () => {
    let s: Stack & { admin: any };
    let alice: any;
    let h: bigint;
    let item: Address;
    let term0: number;

    beforeEach(async () => {
        s = await deployStack();
        alice = await s.bc.treasury('alice');
        h = regNameHash(NAME);
        item = s.itemAddr(h);
        // A LIVE item, seeded the way the collection's admin door actually seeds:
        // `Mint` carries the term at init. This is the path R17-8 said seeding
        // should use, and it still works.
        term0 = s.bc.now! + YEAR;
        const m = await s.admin.send({
            to: s.collection, value: GRAM('0.3'),
            body: N.mintBody({ nameHash: h, owner: alice.address, expiresAt: term0,
                isReserved: false, emojiCount: 2, individualContent: uriSuffixCell(NAME) }),
        });
        expect(exitOf(m, s.collection), 'admin Mint seeds a live item').toBe(0);
        expect((await itemTerm(s.bc, item)).expiresAt).toBe(term0);
    });

    it('A1 — the collection ADMIN cannot inflate a live item\'s term: 402, term unchanged', async () => {
        const far = s.bc.now! + 10 * YEAR;
        const r = await s.admin.send({
            to: s.collection, value: GRAM('0.3'),
            body: N.updateExpiryBody({ nameHash: h, newExpiresAt: far, syncNonce: 1 }),
        });
        const after = await itemTerm(s.bc, item);
        console.log(`[A1] admin UpdateExpiryReq(now+10y): collection exit ${exitOf(r, s.collection)} ` +
            `(R17-8 measured 0); item term ${term0} -> ${after.expiresAt}`);
        expect(exitOf(r, s.collection)).toBe(E.NOT_MINTER);
        expect(after.expiresAt).toBe(term0);
        // and nothing was relayed: the item saw no transaction at all
        expect(r.transactions.some((t: any) =>
            t.address?.toString(16).padStart(64, '0') === item.hash.toString('hex'))).toBe(false);
    });

    it('A2 — the ADMIN cannot write the PERMANENT sentinel either (R9-5 held; now it is 402, not 408)', async () => {
        const r = await s.admin.send({
            to: s.collection, value: GRAM('0.3'),
            body: N.updateExpiryBody({ nameHash: h, newExpiresAt: PERMANENT_EXPIRY, syncNonce: 1 }),
        });
        console.log(`[A2] admin UpdateExpiryReq(PERMANENT): exit ${exitOf(r, s.collection)} ` +
            `(was 408 EXPIRY_OUT_OF_RANGE under R9-5's value gate; now 402 at the door)`);
        expect(exitOf(r, s.collection)).toBe(E.NOT_MINTER);
        expect((await itemTerm(s.bc, item)).expiresAt).toBe(term0);
    });

    it('A3 — a stranger is refused with the same code as before', async () => {
        const mallory = await s.bc.treasury('mallory');
        const r = await mallory.send({
            to: s.collection, value: GRAM('0.3'),
            body: N.updateExpiryBody({ nameHash: h, newExpiresAt: s.bc.now! + 5 * YEAR, syncNonce: 1 }),
        });
        expect(exitOf(r, s.collection)).toBe(E.NOT_MINTER);
        expect((await itemTerm(s.bc, item)).expiresAt).toBe(term0);
    });

    // ---------------------------------------------------------------- controls
    // R23-5: the item now writes `expiresAt` only when `msg.syncNonce ==
    // storage.syncNonce`, so these two controls have to name the issuance this
    // item actually holds. It was seeded by the collection's ADMIN door, and
    // R13X-2 stamps an admin-originated Mint with syncNonce **0**
    // (`syncNonce: fromMinter ? msg.syncNonce : 0`), so 0 is the right nonce
    // here — the `1` these lines carried never matched and, before R23-5, only
    // worked because the term write was unconditional. A1/A2/A3/A6 keep their
    // `1`: they are refused at the COLLECTION and never reach the item.
    it('A4 [control] — the MINTER still extends a live term, exit 0 on both hops', async () => {
        const want = s.bc.now! + 3 * YEAR;
        const r = await sendFrom(s.bc, s.registrar, s.collection, GRAM('0.3'),
            N.updateExpiryBody({ nameHash: h, newExpiresAt: want, syncNonce: 0 }));
        const after = await itemTerm(s.bc, item);
        console.log(`[A4] minter UpdateExpiryReq(now+3y): collection ${exitOf(r, s.collection)}, ` +
            `item ${exitOf(r, item)}, term ${term0} -> ${after.expiresAt}`);
        expect(exitOf(r, s.collection)).toBe(0);
        expect(exitOf(r, item)).toBe(0);
        expect(after.expiresAt).toBe(want);
    });

    it('A5 [control] — the MINTER may still write the PERMANENT sentinel (R9-5 unchanged)', async () => {
        const r = await sendFrom(s.bc, s.registrar, s.collection, GRAM('0.3'),
            N.updateExpiryBody({ nameHash: h, newExpiresAt: PERMANENT_EXPIRY, syncNonce: 0 }));
        expect(exitOf(r, s.collection)).toBe(0);
        expect(exitOf(r, item)).toBe(0);
        expect((await itemTerm(s.bc, item)).expiresAt).toBe(PERMANENT_EXPIRY);
        // R23-5 pin: the same message for a DIFFERENT issuance is accepted and
        // writes nothing — a term is a fact about one issuance.
        const stale = await sendFrom(s.bc, s.registrar, s.collection, GRAM('0.3'),
            N.updateExpiryBody({ nameHash: h, newExpiresAt: PERMANENT_EXPIRY, syncNonce: 9 }));
        expect(exitOf(stale, item)).toBe(0);
        expect((await itemTerm(s.bc, item)).expiresAt).toBe(PERMANENT_EXPIRY);
    });

    it('A6 [control] — R7-3\'s horizon still bites the minter: beyond 10y + grace is 408', async () => {
        const tooFar = s.bc.now! + 11 * YEAR;
        const r = await sendFrom(s.bc, s.registrar, s.collection, GRAM('0.3'),
            N.updateExpiryBody({ nameHash: h, newExpiresAt: tooFar, syncNonce: 1 }));
        console.log(`[A6] minter UpdateExpiryReq(now+11y): exit ${exitOf(r, s.collection)}`);
        expect(exitOf(r, s.collection)).toBe(E.EXPIRY_OUT_OF_RANGE);
        expect((await itemTerm(s.bc, item)).expiresAt).toBe(term0);
    });

    it('A7 [control] — the item\'s extend-only rule is untouched: the minter cannot shorten', async () => {
        const r = await sendFrom(s.bc, s.registrar, s.collection, GRAM('0.3'),
            N.updateExpiryBody({ nameHash: h, newExpiresAt: s.bc.now! + 60, syncNonce: 1 }));
        expect(exitOf(r, s.collection)).toBe(0);
        expect(exitOf(r, item)).toBe(E.ITEM_NOT_EXTEND);
        expect((await itemTerm(s.bc, item)).expiresAt).toBe(term0);
    });

    it('A8 — WHY REMOVAL, NOT A GATE: the item refuses a term write on an unowned item first', async () => {
        // The proposed alternative was "gate the admin arm to items with owner == null".
        // The collection holds no per-name state, so it cannot make that ruling; and
        // the item already does, one layer down, for EVERY sender. Measured here from
        // the minter — the strongest possible caller — at a name with no item.
        const hu = regNameHash(UNMINTED);
        const iu = s.itemAddr(hu);
        const r = await sendFrom(s.bc, s.registrar, s.collection, GRAM('0.3'),
            N.updateExpiryBody({ nameHash: hu, newExpiresAt: s.bc.now! + YEAR, syncNonce: 1 }));
        console.log(`[A8] term push at a NEVER-MINTED name: collection ${exitOf(r, s.collection)}, ` +
            `item account ${await accType(s.bc, iu)}`);
        expect(exitOf(r, s.collection)).toBe(0);
        expect(await accType(s.bc, iu)).not.toBe('active');

        // And on a DEPLOYED-but-unowned shell the item answers 405 ERR_NOT_INIT, so a
        // "gate to owner == null" arm would have been unreachable code by construction.
        // The shell is deployed here the way R17-1 measured it being deployable —
        // permissionlessly, by anyone, at the derived address of any name.
        await s.admin.send({ to: iu, value: GRAM('0.1'), init: itemInit(hu, s.collection), bounce: false });
        const r2 = await sendFrom(s.bc, s.registrar, s.collection, GRAM('0.3'),
            N.updateExpiryBody({ nameHash: hu, newExpiresAt: s.bc.now! + YEAR, syncNonce: 1 }));
        console.log(`[A8] the same push onto a DEPLOYED owner-null shell: collection ` +
            `${exitOf(r2, s.collection)}, item ${exitOf(r2, iu)} (405 = ERR_NOT_INIT), ` +
            `item term ${(await itemTerm(s.bc, iu)).expiresAt}`);
        expect(exitOf(r2, s.collection)).toBe(0);
        expect(exitOf(r2, iu)).toBe(E.ITEM_NOT_INIT);
        expect((await itemTerm(s.bc, iu)).expiresAt).toBe(0);
    });

    it('A8b [control] — the repair capability survives, permissionlessly, through the right door', async () => {
        // Removing the admin arm must not remove the ability to REPAIR a diverged
        // term. It does not: `PushTerm` on the registrar is permissionless and
        // re-drives the identical relay from the MINTER, so anyone — not just the
        // admin — can heal an item that lags the registry, and the write is
        // authoritative because it comes from the contract that owns the term.
        const buyer = await s.bc.treasury('buyer');
        const NM = '\u{1F947}\u{1F308}';
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: R.setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const hh = regNameHash(NM);
        const salt = 0x5a17n;
        await buyer.send({ to: s.registrar, value: GRAM('0.1'),
            body: R.commitBody(R.commitmentHash(hh, salt, buyer.address)) });
        s.bc.now! += 120;
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
        const ops = await registerOps(s.bc, s.registrar, NM);
        await buyer.send({ to: s.registrar, value: price + ops + GRAM('1'),
            body: R.revealBody({ nameHash: hh, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                name: NM, content: uriSuffixCell(NM),
                signature: attest(hh, 2, uriSuffixCell(NM), s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) });
        const itemH = s.itemAddr(hh);
        const before = (await itemTerm(s.bc, itemH)).expiresAt;

        // renew on the registrar so the registry moves ahead of the item, then heal
        // from a STRANGER's wallet
        const stranger = await s.bc.treasury('stranger');
        const rp = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
        await buyer.send({ to: s.registrar, value: rp + GRAM('0.5'),
            body: R.renewV2Body({ nameHash: hh, numYears: 1 }) });
        const mid = (await itemTerm(s.bc, itemH)).expiresAt;
        const heal = await stranger.send({ to: s.registrar,
            value: R.PUSH_TERM_MIN_VALUE + GRAM('0.1'), body: R.pushTermBody(hh) });
        console.log(`[A8b] item term ${before} -> ${mid} (renewal) ; PushTerm from a STRANGER: ` +
            `registrar ${exitOf(heal, s.registrar)}, collection ${exitOf(heal, s.collection)}, ` +
            `item ${exitOf(heal, itemH)}`);
        expect(exitOf(heal, s.collection)).toBe(0);
        expect(mid).toBeGreaterThan(before);
    });

    it('A9 — the seeding path the arm claimed to serve is Mint, and Mint still seeds any term', async () => {
        // R17-8's fix note: "its only legitimate use is seeding". Seeding a term is
        // `Mint`, which carries `expiresAt` at init — proven here at both ends of the
        // legal range, from the admin door, with no UpdateExpiryReq anywhere.
        for (const [label, exp] of [['0 = reserved/never', 0],
                                    ['now + 10y + grace (the ceiling)', s.bc.now! + 315360000 + 7776000]] as const) {
            const hn = regNameHash('\u{1F31F}' + label.length);
            const m = await s.admin.send({
                to: s.collection, value: GRAM('0.3'),
                body: N.mintBody({ nameHash: hn, owner: alice.address, expiresAt: exp,
                    isReserved: exp === 0, emojiCount: 1, individualContent: uriSuffixCell('seed') }),
            });
            const t = await itemTerm(s.bc, s.itemAddr(hn));
            console.log(`[A9] admin Mint(expiresAt=${exp}) [${label}]: collection ${exitOf(m, s.collection)}, ` +
                `item term ${t.expiresAt}`);
            expect(exitOf(m, s.collection)).toBe(0);
            expect(t.expiresAt).toBe(exp);
            expect((await itemData(s.bc, s.itemAddr(hn))).owner!.toString()).toBe(alice.address.toString());
        }
    });
});
