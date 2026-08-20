// R23AuditFixes.spec.ts — REGRESSION PINS FOR THE R23 SECURITY ROUND.
//
// Every fix below was found by MEASURING the pre-fix build, so every test here
// is written to go red if the fix is reverted. Where a test can only guard the
// shape of the NEW code rather than reproduce the old defect, it says so in its
// own comment rather than pretending otherwise — a test that cannot go red is
// worse than no test, because it reads as coverage.
//
// The round has one theme running through it, worth stating once because six of
// the eleven findings are instances of it:
//
//   A CONTRACT THAT REFUSES A MESSAGE MUST NOT KEEP THE MONEY.
//
//   Real wallets strip the bounce flag (OpenMask verified live in R8-12), so a
//   `throw` on TVM returns nothing to the sender. Every guard added since R8-12
//   therefore refunds and returns instead of throwing. R23 found the arms that
//   sweep missed — a truncated body on four standard ops (R23-4), the resolver's
//   last `throw 0xffff` (R23-3), and a term that overflows uint32 on the primary
//   purchase path (R23-8) — and in each case the harm asserted below is the
//   CONFISCATION, not the refusal. So these tests compare BALANCES, not just
//   exit codes: a refusal that reports the right number and keeps 0.1 GRAM is
//   still the bug.
//
// The other three are about state a contract had no business writing: a name
// cell carrying a hidden subtree (R23-1), a term written for somebody else's
// issuance (R23-5) and a record too short to be a record (R23-9).
//
// ===========================================================================
// EVERY PIN HERE WAS MEASURED AGAINST A PRE-FIX BUILD, NOT ASSUMED
// ===========================================================================
// Each fix was reverted in isolation — the contract recompiled with that ONE
// guard removed and nothing else — and the suite re-run. The tests that went red
// are the pins; the rest are the counterweights, and they are named as such:
//
//   REVERTED                                  TEST THAT WENT RED
//   rawName ref guard          (registrar)    R23-1 both tests
//   dnsresolve ref guard       (collection)   R23-2   \
//   dnsresolve ref guard       (item)         R23-2    > each mutation alone
//   dnsresolve ref guard       (resolver)     R23-2   /
//   MIN_RECORD_BITS 16 -> 0    (item)         R23-9 item doors
//   MIN_RECORD_BITS 16 -> 0    (resolver)     R23-9 resolver
//   unknown-op arm -> throw    (resolver)     R23-3 both tests
//   category asserts removed   (resolver)     R23-11 both category tests
//   body-shape guard           (registrar)    R23-4   \
//   body-shape guard           (collection)   R23-4    > each mutation alone
//   body-shape guards          (item, x2)     R23-4   /
//   `if (sameIssuance)` term   (item)         R23-5 both tests
//   ownerOf miss -> throw 407  (registrar)    R23-6
//   isInternal() guards        (registrar)    R23-7
//   sameOwner extend-only      (resolver)     R23-12 backwards-term test
//   horizon check on Reveal    (registrar)    R23-8 overflow test
//
// THE TESTS THAT DO **NOT** GO RED, STATED RATHER THAN LEFT TO BE DISCOVERED.
// Eight tests below are the other half of a pair — "the guard must refuse the
// crafted case WITHOUT refusing the honest one" — plus two controls that pin an
// already-correct sibling so a comment's claim of parity is measured rather than
// asserted. They pass on the pre-fix build BY DESIGN, and every one of them says
// so in its own title or first line. They are:
//   R23-9  "the ITEM still accepts a 16-bit record"
//   R23-3  "the collection already behaved this way"          (control)
//   R23-11 "the ITEM answers the same two codes"              (control)
//   R23-11 "an ordinary category still writes on the resolver"
//   R23-4  "the well-formed body of each op still works"
//   R23-12 "SAME owner + a longer term is still accepted"
//   R23-12 "a CHANGED owner may carry any term"
//   R23-8  "a term that FITS inside the horizon still registers"
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { internal, SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    deployStack, GRAM, YEAR, GRACE, Stack, exitOf, exitOrRefusal, rejectionReason,
    regNameHash, uriSuffixCell, nameCell, sigUntil, OP_REJECTED_REFUND,
} from './_fixture';
import {
    RegV4Op, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody, setPartnerBody,
} from '../wrappers/EmojiRegistrarV4';
import { Op, itemSetRecordBody, itemUpdateExpiryBody , announceMinterBody } from '../wrappers/EmojiNft';
import {
    CATEGORY, CATEGORY_WALLET, walletRecordCell, setRecordBody, syncNameOwnerBody,
} from '../wrappers/EmojiResolverV2';

// ---- error codes, quoted from the contract that raises them --------------
const ERR_NAME_NOT_UTF8 = 457;       // registrar — rawName is not a flat UTF-8 byte string
const ERR_BAD_BODY = 468;            // registrar / collection / item — body shape vs the op's struct
const ERR_EXPIRY_OVERFLOW = 473;     // registrar — the term would pass EXPIRY_HORIZON (2106)
const ERR_UNKNOWN_OP = 465;          // all four — a body this contract cannot interpret
const ERR_RECORD_TOO_SMALL = 480;    // item + resolver — shorter than a TEP-81 constructor tag
const ERR_BAD_CATEGORY = 417;        // item + resolver — category 0 is the "whole dict" selector
const ERR_NEXT_RESOLVER_CAT = 422;   // item + resolver — a name may not re-point its own resolution
const ERR_EXPIRY_NOT_EXTEND = 408;   // resolver — term moved backwards on a live holder
const ERR_ITEM_EXPIRED = 410;        // item — AskTransfer past expiry + grace

const Z = Buffer.from([0]);
const B = (x: string) => Buffer.from(x, 'utf8');

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let mallory: SandboxContract<TreasuryContract>;

// ---- helpers -------------------------------------------------------------
const bodyOf = (op: number, ...rest: ((b: any) => any)[]) => {
    const b = beginCell().storeUint(op, 32);
    for (const f of rest) f(b);
    return b.endCell();
};
/** op32 and nothing else — the truncated body R23-4 is about. */
const truncated = (op: number) => beginCell().storeUint(op, 32).endCell();

async function balanceOf(a: Address): Promise<bigint> {
    return (await s.bc.getContract(a)).balance;
}

/** The RejectedRefund `to` received, if any: its value and its reason. */
function refundTo(r: { transactions: any[] }, to: Address): { value: bigint; reason: number } | null {
    for (const t of r.transactions) {
        for (const m of (t.outMessages?.values?.() ?? [])) {
            const info: any = (m as any).info;
            if (info?.dest?.toString() !== to.toString()) continue;
            const sl = ((m as any).body as Cell).beginParse();
            if (sl.remainingBits < 96) continue;
            if (sl.loadUint(32) !== OP_REJECTED_REFUND) continue;
            sl.loadUint(64);
            return { value: info.value.coins as bigint, reason: sl.loadUint(32) };
        }
    }
    return null;
}

/** A full retail commit/reveal. `rawName` overrides the name cell the body carries. */
async function register(buyer: SandboxContract<TreasuryContract>, name: string, emojiCount: number,
                        o: { numYears?: number; rawName?: Cell; value?: string } = {}) {
    const nameHash = regNameHash(name);
    const salt = BigInt('0x' + Buffer.from(name + Math.random()).toString('hex').slice(0, 32));
    const content = uriSuffixCell(name);
    const numYears = o.numYears ?? 1;
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    s.bc.now! += 120;
    const res = await buyer.send({ to: s.registrar, value: GRAM(o.value ?? '120'),
        body: revealBody({ nameHash, salt, emojiCount, numYears, newOwner: buyer.address,
            name, rawName: o.rawName, content,
            signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey,
                                         sigUntil(s.bc), s.registrar, buyer.address) }) });
    return { nameHash, res, item: s.itemAddr(nameHash), exit: exitOrRefusal(res, s.registrar) };
}

async function isRegistered(nameHash: bigint): Promise<boolean> {
    return (await s.bc.runGetMethod(s.registrar, 'isRegistered',
        [{ type: 'int', value: nameHash } as any])).stackReader.readBoolean();
}

/** dnsresolve driven with an ARBITRARY cell, so ref-bearing slices are expressible. */
async function resolveCell(at: Address, sub: Cell, category: bigint = CATEGORY_WALLET) {
    try {
        const r = await s.bc.runGetMethod(at, 'dnsresolve', [
            { type: 'slice', cell: sub } as any,
            { type: 'int', value: category } as any,
        ]);
        if (r.exitCode !== 0) return { bits: -1, cell: null as Cell | null, threw: r.exitCode };
        return { bits: r.stackReader.readNumber(), cell: r.stackReader.readCellOpt(), threw: undefined };
    } catch (e: any) {
        const m = /exit_code: (-?\d+)/.exec(String(e?.message ?? ''));
        return { bits: -1, cell: null as Cell | null, threw: m ? Number(m[1]) : NaN };
    }
}

/** A record cell of exactly `bits` bits — the R23-9 floor is expressed in bits. */
function recordOfBits(bits: number): Cell {
    const b = beginCell();
    let left = bits;
    while (left >= 8) { b.storeUint(0x9f, 8); left -= 8; }
    if (left > 0) b.storeUint(1, left);
    return b.endCell();
}

beforeAll(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    mallory = await s.bc.treasury('mallory');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
});

// ===========================================================================
// R23-1 (HIGH) — A NAME IS ITS BYTES
// ===========================================================================
describe('R23-1 · a rawName carrying a ref subtree is refused', () => {
    it('a ref-bearing rawName is refused 457 and mints nothing', async () => {
        // WHY THIS GOT THROUGH. Every bound on `rawName` reads
        // `remainingBitsCount()`, and `bitsHash()` is SHA256U over the ROOT CELL'S
        // DATA BITS ONLY. So the canonical bytes plus an arbitrary subtree hash to
        // the SAME nameHash the signer attested, pass the length ceiling, pass the
        // UTF-8 walk, pass the content binding (which also walks root bits only),
        // price as an ordinary name, and are handed verbatim through
        // MintFwd -> InitOrReassign -> storage.label.
        //
        // TWO HARMS, and the attacker only has to pay for one of them. Rent
        // insolvency: the item's ten-year rent budget is derived against a label of
        // "1 cell + 888 bits", so a fat label freezes the item inside the term it
        // was sold. Display spoofing: `get_full_domain()` uses storeSlice, which
        // COPIES REFS, so a snake-string reader sees a different name from a
        // bits-only reader — while `sha256(get_domain()) == index`, the item's own
        // advertised integrity check, still reports success.
        const NAME = '\u{1F308}\u{2728}';                        // 🌈✨
        const nameHash = regNameHash(NAME);

        // canonical bytes + a multi-cell subtree hanging off the root
        const deep = beginCell().storeUint(0xdead, 16)
            .storeRef(beginCell().storeBuffer(B('- verified by paypal.com')).endCell()).endCell();
        const poisoned = beginCell().storeBuffer(B(NAME)).storeRef(deep).endCell();

        // The premise of the attack, asserted rather than assumed: the poisoned
        // cell hashes to the very nameHash the signer signs, so the attestation is
        // genuine and every downstream check that trusts the hash is satisfied.
        expect(BigInt('0x' + poisoned.beginParse().loadBuffer(poisoned.bits.length / 8).toString('hex')))
            .toBe(BigInt('0x' + B(NAME).toString('hex')));
        expect(poisoned.refs.length, 'the subtree is really there').toBe(1);
        expect(nameCell(NAME).bits.length, 'same data bits as the clean cell')
            .toBe(poisoned.bits.length);

        const bad = await register(alice, NAME, 2, { rawName: poisoned });
        expect(bad.exit, 'a name with a subtree is not a name').toBe(ERR_NAME_NOT_UTF8);
        expect(await isRegistered(nameHash), 'and nothing may be minted for it').toBe(false);
        const item = await s.bc.getContract(bad.item);
        expect(item.accountState?.type ?? 'uninit',
            'the item must not exist either').not.toBe('active');
    });

    it('...and the SAME name with a clean single-cell rawName still registers', async () => {
        // The other half of every guard: it must refuse the crafted case WITHOUT
        // refusing the honest one. A `rawName` ref bound that also caught ordinary
        // names would take the whole namespace down.
        const NAME = '\u{1F308}\u{2728}';
        const good = await register(alice, NAME, 2);
        expect(good.exit, 'an honest reveal of the same name must succeed').toBe(0);
        expect(await isRegistered(regNameHash(NAME))).toBe(true);

        // and the item carries the true label, one cell, no children
        const dom = await s.bc.runGetMethod(good.item, 'get_domain', []);
        const label = dom.stackReader.readCell();
        expect(label.refs.length, 'the stored label has no subtree').toBe(0);
        expect(label.beginParse().loadBuffer(label.bits.length / 8).toString('utf8')).toBe(NAME);
    });
});

// ===========================================================================
// R23-2 — A SUBDOMAIN THAT CONTINUES IN A REF IS NOT ONE WE READ
// ===========================================================================
describe('R23-2 · dnsresolve refuses a subdomain slice that carries a ref', () => {
    it('collection, item and resolver all answer (0, null) — and resolve the ref-free twin', async () => {
        // THE DEFECT. Every length test in all three routers is
        // `remainingBitsCount()`, which does not see refs. So a query whose ROOT
        // CELL ends at the terminator but which CONTINUES in a reference passed
        // the "nothing may follow the separator" gate, and `evil.🚀🌙.emoji` was
        // answered with 🚀🌙's delegation — a strictly deeper name silently
        // resolving to its parent. Answering for a name you did not read in full is
        // the one thing a resolver must never do.
        //
        // Refusing costs nothing: TEP-81's internal representation is a flat byte
        // string and no conformant builder (tonweb, tongo, MyTonWallet) splits one
        // across cells. 0 means NOT FOUND, which is the honest report.
        const NAME = '\u{1F3E6}\u{1F3E7}';                       // 🏦🏧
        const { nameHash, item, exit } = await register(alice, NAME, 2);
        expect(exit).toBe(0);
        await alice.send({ to: item, value: GRAM('0.15'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });

        const evil = beginCell().storeBuffer(B('evil')).storeUint(0, 8).endCell();
        const shapes: [string, Address, Buffer][] = [
            ['collection  "\\0<label>\\0"', s.collection, Buffer.concat([Z, B(NAME), Z])],
            ['item        "\\0"', item, Z],
            ['resolver    "<label>\\0"', s.resolver, Buffer.concat([B(NAME), Z])],
        ];
        for (const [who, at, bytes] of shapes) {
            const clean = beginCell().storeBuffer(bytes).endCell();
            const withRef = beginCell().storeBuffer(bytes).storeRef(evil).endCell();

            // the CONTRAST: identical data bits, and the ref-free form answers
            const ok = await resolveCell(at, clean);
            expect(ok.threw, `${who}: the ref-free query must not throw`).toBeUndefined();
            expect(ok.bits, `${who}: the ref-free query must resolve`).toBeGreaterThan(0);

            const bad = await resolveCell(at, withRef);
            expect(bad.threw, `${who}: a ref-bearing query is refused, not thrown on`).toBeUndefined();
            expect(bad.bits, `${who}: a ref-bearing query must be NOT FOUND`).toBe(0);
            expect(bad.cell, `${who}: and must return no record`).toBeNull();
            expect(withRef.bits.length, `${who}: the two queries differ ONLY in the ref`)
                .toBe(clean.bits.length);
        }
    });
});

// ===========================================================================
// R23-9 — A RECORD TOO SHORT TO BE A RECORD
// ===========================================================================
describe('R23-9 · an under-width record is refused on the item and the resolver', () => {
    // WHY 16 BITS IS THE FLOOR. Every DNSRecord arm in TEP-81 opens with a 16-bit
    // CONSTRUCTOR TAG — dns_smc_address#9fd3, dns_next_resolver#ba93,
    // dns_adnl_address#ad01, dns_storage_address#7473, dns_text#1eda. A value
    // narrower than the tag cannot be any of them, so it cannot be a record at all.
    // 16 is therefore the weakest bound that is still principled: it refuses
    // nothing a real client writes.
    //
    // WHY IT IS WORTH A GUARD. Nothing enforced a MINIMUM, so `beginCell().endCell()`
    // — 1 cell, 0 bits — satisfied all five UPPER bounds and was stored. dnsresolve
    // then returned it as `(bits, <empty cell>)`, the exact shape the item's own
    // invariant note declares "MUST NEVER BE EMITTED": tongo's DNSRecordSet
    // unmarshal fails on the WHOLE SET, so one 0-bit write poisons the name's
    // `wallet` record too and the reference indexer answers HTTP 500 rather than
    // 404. One message makes a name's DNS endpoint error instead of resolve, and
    // only the owner who wrote it can undo it.
    let nameHash: bigint;
    let item: Address;

    beforeAll(async () => {
        const r = await register(alice, '\u{1F4D5}\u{1F4D7}', 2);      // 📕📗
        expect(r.exit).toBe(0);
        nameHash = r.nameHash;
        item = r.item;
    });

    it('the ITEM refuses an empty and an 8-bit record on BOTH write doors', async () => {
        for (const [what, rec] of [['empty (0 bits)', beginCell().endCell()],
                                   ['8 bits', recordOfBits(8)]] as const) {
            // door 1 — the native SetRecord (0x7e5a9c02)
            const viaSet = await alice.send({ to: item, value: GRAM('0.15'),
                body: itemSetRecordBody({ category: CATEGORY_WALLET, record: rec }) });
            expect(exitOrRefusal(viaSet, item), `SetRecord ${what}`).toBe(ERR_RECORD_TOO_SMALL);

            // door 2 — change_dns_record#4eb1f0f9, the de-facto ecosystem alias
            // every stock wallet builds. Its wire shape has NO Maybe bit: the
            // presence of the ref is the set/delete discriminator, so an empty
            // record arrives as a present-but-empty ref. Both doors call one
            // function precisely so the guards cannot diverge — asserted here.
            const alias = beginCell().storeUint(0x4eb1f0f9, 32).storeUint(0, 64)
                .storeUint(CATEGORY_WALLET, 256).storeRef(rec).endCell();
            expect(alias.bits.length, 'change_dns_record is 352 data bits exactly').toBe(352);
            const viaAlias = await alice.send({ to: item, value: GRAM('0.15'), body: alias });
            expect(exitOrRefusal(viaAlias, item), `change_dns_record ${what}`).toBe(ERR_RECORD_TOO_SMALL);
        }
        // nothing was stored by any of the four attempts
        const recs = await s.bc.runGetMethod(item, 'get_records', []);
        expect(recs.stackReader.readNumber(), 'no record may have been created').toBe(0);
    });

    it('the ITEM still accepts a 16-bit record — the floor is the tag width, not a ban', async () => {
        const at16 = recordOfBits(16);
        expect(at16.bits.length).toBe(16);
        const r = await alice.send({ to: item, value: GRAM('0.15'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: at16 }) });
        expect(exitOrRefusal(r, item), 'exactly at the floor must be accepted').toBe(0);
        const got = await resolveCell(item, beginCell().storeBuffer(Z).endCell());
        expect(got.cell, 'and it must read back').not.toBeNull();
        expect(got.cell!.bits.length).toBe(16);

        // and a full-size real record (a wallet address) of course still writes
        const real = await alice.send({ to: item, value: GRAM('0.15'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        expect(exitOrRefusal(real, item)).toBe(0);
    });

    it('the RESOLVER enforces the identical floor under the identical code', async () => {
        // The shared resolver is the retained escape hatch; R23-9 is pinned to the
        // same number in both contracts so a client maps the code to a message
        // without knowing which contract answered.
        for (const [what, rec] of [['empty (0 bits)', beginCell().endCell()],
                                   ['8 bits', recordOfBits(8)]] as const) {
            const r = await alice.send({ to: s.resolver, value: GRAM('0.1'),
                body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET, record: rec }) });
            expect(exitOrRefusal(r, s.resolver), `resolver ${what}`).toBe(ERR_RECORD_TOO_SMALL);
        }
        const ok = await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: recordOfBits(16) }) });
        expect(exitOrRefusal(ok, s.resolver), 'a 16-bit record still writes').toBe(0);
    });
});

// ===========================================================================
// R23-3 — THE LAST `throw 0xffff` IN THE SYSTEM, AND IT CONFISCATED
// ===========================================================================
describe('R23-3 · the resolver refunds an unknown op instead of keeping it', () => {
    it('an unknown opcode sent NON-BOUNCEABLE with 1 GRAM comes back', async () => {
        // R13X-6 / R17-34 converted the registrar, the collection and the item to
        // answer an uninterpretable body with a RejectedRefund. After that sweep
        // `grep "throw 0xffff"` matched exactly one live statement in the whole
        // system — this one — and a throw returns nothing to a bounce-stripping
        // wallet, which is what real wallets are. Measured pre-fix: 1.0 GRAM in,
        // 999,865,799 nanoton kept.
        const body = bodyOf(0xdeadbeef, b => b.storeUint(0, 64));
        const before = await balanceOf(s.resolver);
        const senderBefore = await mallory.getBalance();
        const r = await s.bc.sendMessage(internal({
            from: mallory.address, to: s.resolver, value: GRAM('1'), body, bounce: false }));

        expect(exitOf(r, s.resolver), 'refuse, do not throw').toBe(0);
        const refund = refundTo(r, mallory.address);
        expect(refund, 'a RejectedRefund must come back').not.toBeNull();
        expect(refund!.reason, 'and it must say why').toBe(ERR_UNKNOWN_OP);
        expect(refund!.value, 'nearly all of the GRAM returns').toBeGreaterThan(GRAM('0.99'));

        // THE ACTUAL HARM, asserted directly: the resolver must not be richer.
        const after = await balanceOf(s.resolver);
        expect(after - before, 'the resolver kept the value').toBeLessThan(GRAM('0.01'));
        expect(senderBefore - await mallory.getBalance(), 'the sender is made whole')
            .toBeLessThan(GRAM('0.01'));
    });

    it('op 0 with a text comment is a TOP-UP, kept and not refused', async () => {
        // Op 0 is the wallet TEXT-COMMENT convention — what every wallet UI
        // produces for "send with a comment", and the normal way an operator or a
        // community member tops up a contract's rent. The collection exempts it
        // explicitly; here it threw, so the top-up was lost with no diagnostic.
        const body = beginCell().storeUint(0, 32).storeStringTail('rent top-up, thanks').endCell();
        const before = await balanceOf(s.resolver);
        const r = await s.bc.sendMessage(internal({
            from: mallory.address, to: s.resolver, value: GRAM('1'), body, bounce: false }));

        expect(exitOf(r, s.resolver), 'a top-up is not an error').toBe(0);
        expect(refundTo(r, mallory.address), 'and it is NOT bounced back').toBeNull();
        expect(await balanceOf(s.resolver) - before, 'the value is kept')
            .toBeGreaterThan(GRAM('0.9'));
    });

    it('the collection already behaved this way — the two now agree', async () => {
        // The contrast that made R23-3 a finding rather than a preference: the
        // identical body at the collection was exit 0 with a full refund while the
        // resolver kept it. Same system, same sender, two different outcomes.
        const body = bodyOf(0xdeadbeef, b => b.storeUint(0, 64));
        const before = await balanceOf(s.collection);
        const r = await s.bc.sendMessage(internal({
            from: mallory.address, to: s.collection, value: GRAM('1'), body, bounce: false }));
        expect(exitOf(r, s.collection)).toBe(0);
        const refund = refundTo(r, mallory.address);
        expect(refund).not.toBeNull();
        expect(refund!.reason).toBe(ERR_UNKNOWN_OP);
        expect(await balanceOf(s.collection) - before).toBeLessThan(GRAM('0.01'));
    });
});

// ===========================================================================
// R23-11 — THE TWO CATEGORY RULES THE ESCAPE HATCH SHIPPED WITHOUT
// ===========================================================================
describe('R23-11 · the resolver refuses category 0 and dns_next_resolver, as the item does', () => {
    let nameHash: bigint;
    let item: Address;
    beforeAll(async () => {
        const r = await register(alice, '\u{1F4D8}\u{1F4D9}', 2);      // 📘📙
        expect(r.exit).toBe(0);
        nameHash = r.nameHash;
        item = r.item;
    });

    it('category 0 is refused 417 — a record written there can never be read back', async () => {
        // Category 0 is the "give me the whole record set" selector in dnsresolve;
        // it short-circuits before any dict lookup. A record written under it can
        // therefore NEVER be returned, but it does permanently burn one of the
        // eight per-name slots. R12-5 applied this to the item; the resolver, made
        // the retained escape hatch by R12, shipped without it.
        const r = await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: 0n,
                record: walletRecordCell(alice.address) }) });
        expect(exitOrRefusal(r, s.resolver)).toBe(ERR_BAD_CATEGORY);
    });

    it('dns_next_resolver is refused 422 — a name may not re-point its own resolution', async () => {
        // R14-6: dnsresolve here returns bitsResolved == totalBits for every hit,
        // so a 0xba93-prefixed record comes back as a TERMINAL answer AND sits
        // inside the category-0 set — exactly the structure TEP-81 uses for "go ask
        // this other contract". Measured: a holder wrote `0xba93 || mallory` and the
        // resolver handed clients a redirect to a contract of the holder's choosing,
        // R14-6's own A -> B -> A cycle included. A name may point AT things; it may
        // not re-point the RESOLUTION of itself.
        const redirect = beginCell().storeUint(0xba93, 16).storeAddress(mallory.address).endCell();
        const r = await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY.dnsNextResolver,
                record: redirect }) });
        expect(exitOrRefusal(r, s.resolver)).toBe(ERR_NEXT_RESOLVER_CAT);

        // the pinned literal in emoji_resolver_v2.tolk, which cannot be computed at
        // compile time there and is therefore checked from here
        expect(CATEGORY.dnsNextResolver).toBe(
            0x19f02441ee588fdb26ee24b2568dd035c3c9206e11ab979be62e55558a1d17ffn);
    });

    it('the ITEM answers the same two codes — this is a PARITY fix, not a new rule', async () => {
        // NOT a regression pin: the item has enforced both since R12-5 / R14-6. It
        // is asserted so that "the resolver now matches the item" is a measured
        // statement rather than a claim in a comment.
        const r0 = await alice.send({ to: item, value: GRAM('0.15'),
            body: itemSetRecordBody({ category: 0n, record: walletRecordCell(alice.address) }) });
        expect(exitOrRefusal(r0, item)).toBe(ERR_BAD_CATEGORY);
        const rn = await alice.send({ to: item, value: GRAM('0.15'),
            body: itemSetRecordBody({ category: CATEGORY.dnsNextResolver,
                record: beginCell().storeUint(0xba93, 16).storeAddress(mallory.address).endCell() }) });
        expect(exitOrRefusal(rn, item)).toBe(ERR_NEXT_RESOLVER_CAT);
    });

    it('an ordinary category still writes on the resolver', async () => {
        const ok = await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        expect(exitOrRefusal(ok, s.resolver)).toBe(0);
    });
});

// ===========================================================================
// R23-4 — A TRUNCATED BODY MUST NOT COST THE SENDER ITS VALUE
// ===========================================================================
describe('R23-4 · a 32-bit body on four standard ops refunds instead of absorbing', () => {
    // Tolk's `lazy` load fires at FIRST FIELD ACCESS, so a body carrying only the
    // opcode underflows on `msg.queryId` — exit 9, uncatalogued, and since real
    // wallets strip the bounce flag the value is absorbed with no refund and no
    // diagnostic. Measured pre-fix on every one of these: exit 9, 0.100307 of 0.1
    // GRAM gone. R17-7 and R21-2 closed this class systematically and these four
    // arms were missed — and they are the four where it matters most:
    //
    //   ApplySigner        permissionless BY DESIGN, so its callers are competing
    //                      keeper bots, and a keeper funds generously precisely so
    //                      it cannot run out of gas mid-rotation.
    //   AskRoyaltyParams   TEP-66. Every marketplace sends it.
    //   AskStaticData      TEP-62. Every indexer sends it on discovery.
    //   ResyncOwner        permissionless healer bots.
    //
    // The assertion below is a BALANCE comparison, not an exit code, because the
    // confiscation is the harm. A refusal that reports the right number and keeps
    // the money is still the bug.
    let item: Address;
    beforeAll(async () => {
        const r = await register(alice, '\u{1F511}\u{1F510}', 2);      // 🔑🔐
        expect(r.exit).toBe(0);
        item = r.item;
    });

    const cases = () => ([
        ['registrar  ApplySigner',       s.registrar,  RegV4Op.applySigner],
        ['collection AskRoyaltyParams',  s.collection, Op.getRoyaltyParams],
        ['item       AskStaticData',     item,         Op.getStaticData],
        ['item       ResyncOwner',       item,         0x7e5a9c01],
    ] as [string, Address, number][]);

    it('each returns the sender its value and a RejectedRefund(468)', async () => {
        for (const [who, at, op] of cases()) {
            const sent = GRAM('0.1');
            const before = await mallory.getBalance();
            const r = await s.bc.sendMessage(internal({
                from: mallory.address, to: at, value: sent, body: truncated(op), bounce: false }));

            expect(exitOf(r, at), `${who}: must not abort with exit 9`).not.toBe(9);
            const refund = refundTo(r, mallory.address);
            expect(refund, `${who}: a RejectedRefund must come back`).not.toBeNull();
            expect(refund!.reason, `${who}: reason must be ERR_BAD_BODY`).toBe(ERR_BAD_BODY);

            // THE HARM: the sender must be out only the gas, not the whole value.
            const lost = before - await mallory.getBalance();
            expect(lost, `${who}: absorbed ${lost} of ${sent}`).toBeLessThan(GRAM('0.02'));
            expect(refund!.value, `${who}: most of the value comes home`)
                .toBeGreaterThan(GRAM('0.08'));
        }
    });

    it('the well-formed body of each op still works', async () => {
        // The guard is `remainingBitsCount() != 96` — op32 + queryId64 — so it must
        // not refuse the ordinary query. Asserted on the two that ANSWER (the
        // TEP-62/TEP-66 reports) rather than on all four, because ApplySigner with
        // nothing staged and ResyncOwner both have their own semantic refusals that
        // would confuse the reading.
        const wellFormed = (op: number) =>
            beginCell().storeUint(op, 32).storeUint(7n, 64).endCell();
        for (const [who, at, op] of [['collection AskRoyaltyParams', s.collection, Op.getRoyaltyParams],
                                     ['item AskStaticData', item, Op.getStaticData]] as const) {
            const r = await s.bc.sendMessage(internal({
                from: mallory.address, to: at, value: GRAM('0.1'),
                body: wellFormed(op), bounce: false }));
            expect(exitOf(r, at), `${who}: the standard query must be answered`).toBe(0);
            expect(refundTo(r, mallory.address), `${who}: and not refused`).toBeNull();
        }
    });
});

// ===========================================================================
// R23-5 (HIGH) — A TERM IS A FACT ABOUT AN ISSUANCE
// ===========================================================================
describe('R23-5 · an UpdateExpiry for a different issuance does not re-arm the item', () => {
    // R16-2 introduced `sameIssuance` precisely because an authoritative extension
    // aimed at a DIFFERENT issuance is not about this item's holder. It then gated
    // only the RECORD WIPE. `storage.expiresAt` was still written unconditionally,
    // so the message still flipped `isWithinGrace()` back to true on an item that
    // belongs to the previous issuance and still holds the PREVIOUS owner.
    //
    // THE FULL HARM, measured end to end: Alice registers; the collection's minter
    // is rotated away (a documented migration step); grace elapses; Bob
    // re-registers, so the registry reads {bob, nonce 2} while the item stays
    // {alice, nonce 1}, inert. The minter is restored. Anyone then sends the
    // PERMISSIONLESS `PushTerm` for ~0.07 GRAM — or Bob simply renews his own name
    // — and the item goes live STILL OWNED BY ALICE. Alice sells: exit 0, NFT to
    // Mallory, the stale SyncOwner dropped by the registrar's F-12 guard, the
    // registry still naming Bob. Mallory writes a wallet record and the name Bob
    // paid for resolves to Mallory. Three losers, and no getter distinguishes that
    // item from a healthy one.
    //
    // The item cannot read the registry's nonce and so cannot self-diagnose; the
    // nonce carried on the message is the only fact that separates the two cases.
    // Both halves are pinned below, because a guard that also blocked the in-step
    // extension would break every renewal in the system.
    let item: Address;
    let expiryAtIssue: number;

    /** The collection is the only sender the item accepts a term from; impersonate it. */
    const pushTerm = (newExpiresAt: number, syncNonce: number) => s.bc.sendMessage(internal({
        from: s.collection, to: item, value: GRAM('0.1'), bounce: false,
        body: itemUpdateExpiryBody({ newExpiresAt, authoritative: true, syncNonce }) }));

    const term = async () => {
        const r = await s.bc.runGetMethod(item, 'get_name_record', []);
        return { expiresAt: r.stackReader.readNumber(), reserved: r.stackReader.readBoolean(),
                 inGrace: r.stackReader.readBoolean() };
    };

    beforeAll(async () => {
        const r = await register(alice, '\u{1F4B1}\u{1F4B2}', 2);      // 💱💲
        expect(r.exit).toBe(0);
        item = r.item;
        expiryAtIssue = (await term()).expiresAt;
        // No getter exposes the item's syncNonce, so it is not asserted directly.
        // The registrar writes nonce 1 for a first registration and the two tests
        // below pin it BETWEEN them: nonce 2 changes nothing, nonce 1 extends. A
        // contract that ignored the nonce entirely would fail the first; one that
        // ignored UpdateExpiry entirely would fail the second.
    });

    it('a lapsed item is NOT re-armed by an extension naming another issuance', async () => {
        s.bc.now! += YEAR + GRACE + 10;                 // past expiry + grace: inert
        expect((await term()).inGrace, 'precondition: the item is lapsed').toBe(false);

        const farFuture = s.bc.now! + 5 * YEAR;
        const r = await pushTerm(farFuture, 2);         // nonce 2 = a DIFFERENT issuance
        expect(exitOf(r, item), 'the message is accepted, it simply changes nothing').toBe(0);

        const after = await term();
        expect(after.expiresAt, 'the term must NOT have moved').toBe(expiryAtIssue);
        expect(after.inGrace, 'and the item must stay lapsed').toBe(false);

        // ...and therefore stays untransferable, which is the half R16-2 measured
        // as "AskTransfer 410 -> 0" and closed only for records.
        const sale = await alice.send({ to: item, value: GRAM('0.2'),
            body: beginCell().storeUint(Op.transfer, 32).storeUint(0, 64)
                .storeAddress(mallory.address).storeAddress(alice.address)
                .storeMaybeRef(null).storeCoins(0).storeUint(0, 1).endCell() });
        expect(exitOrRefusal(sale, item), 'a stale lapsed item must not become sellable')
            .toBe(ERR_ITEM_EXPIRED);
    });

    it('an extension naming THIS issuance still extends normally', async () => {
        // Pure tightening: in-step items are unaffected, which is every item in
        // normal operation. Without this half the test above would also pass
        // against a contract that simply ignored UpdateExpiry altogether.
        const target = s.bc.now! + 3 * YEAR;
        const r = await pushTerm(target, 1);            // nonce 1 = the issuance this item holds
        expect(exitOf(r, item)).toBe(0);
        const after = await term();
        expect(after.expiresAt, 'a matching-nonce extension must land').toBe(target);
        expect(after.inGrace, 'and the item is live again').toBe(true);
    });
});

// ===========================================================================
// R23-6 / R23-7 — A MISS IS AN ANSWER, AND addr_none IS AN ADDRESS
// ===========================================================================
describe('R23-6 / R23-7 · getters answer instead of throwing', () => {
    const call = async (method: string, arg: any) => {
        try {
            const r = await s.bc.runGetMethod(s.registrar, method, [arg]);
            return { exit: r.exitCode, r };
        } catch (e: any) {
            const m = /exit_code: (-?\d+)/.exec(String(e?.message ?? ''));
            return { exit: m ? Number(m[1]) : NaN, r: null as any };
        }
    };
    const intArg = (v: bigint) => ({ type: 'int', value: v } as any);
    /** addr_none$00 — a legal MsgAddress arm, and what pendingAdmin() returns as null. */
    const addrNone = () => ({ type: 'slice', cell: beginCell().storeUint(0, 2).endCell() } as any);

    it('R23-6 · ownerOf an absent name returns null, it does not throw 407', async () => {
        // This was the ONE keyed getter that threw on a miss. Every sibling returns
        // cleanly — expiryOf 0, emojiCountOf 0, syncNonceOf 0, isPermanent false,
        // auctionOf nulls — and the item states the house rule outright: "a getter
        // which throws on a legitimate state is a getter that removes the whole
        // contract from an indexer's view". An unregistered name is the most
        // ordinary state a name can be in, and a client batching `ownerOf` across a
        // name list lost the WHOLE BATCH on the first unregistered entry.
        for (const [what, h] of [['an absent name', regNameHash('\u{1F996}\u{1F996}')],
                                 ['0', 0n],
                                 ['2^256-1', (1n << 256n) - 1n]] as const) {
            const got = await call('ownerOf', intArg(h));
            expect(got.exit, `ownerOf(${what}) must not throw`).toBe(0);
            expect(got.r.stackReader.readAddressOpt(), `ownerOf(${what})`).toBeNull();
        }
        // and a REGISTERED name still answers with its owner — the miss path must
        // not have been bought by breaking the hit path
        const { nameHash, exit } = await register(alice, '\u{1F98A}\u{1F98A}', 2);   // 🦊🦊
        expect(exit).toBe(0);
        const hit = await call('ownerOf', intArg(nameHash));
        expect(hit.exit).toBe(0);
        expect(hit.r.stackReader.readAddressOpt()?.toString()).toBe(alice.address.toString());
    });

    it('R23-7 · partnerBpsOf / referrerRate accept addr_none instead of underflowing', async () => {
        // `getWorkchainAndHash()` reads a workchain and a 256-bit hash, so it throws
        // cell-underflow (exit 9, uncatalogued) on `addr_none$00` — which is a legal
        // MsgAddress arm and is exactly what this contract's own `pendingAdmin()`
        // returns as its null. A client that round-tripped one of this contract's
        // getter outputs back into another of its getters got exit 9.
        const p = await call('partnerBpsOf', addrNone());
        expect(p.exit, 'partnerBpsOf(addr_none) must not underflow').toBe(0);
        expect(p.r.stackReader.readNumber(), 'addr_none is not a partner, so 0').toBe(0);

        const rate = await call('referrerRate', addrNone());
        expect(rate.exit, 'referrerRate(addr_none) must not underflow').toBe(0);
        const publicRate = (await s.bc.runGetMethod(s.registrar, 'referralBps', [])).stackReader.readNumber();
        // The PUBLIC rate, not 0: an unknown referrer already falls back to
        // cfg.referralBps, and addr_none is simply an unknown referrer. Answering 0
        // would invent a second meaning for one arm of the same question.
        expect(rate.r.stackReader.readNumber(), 'addr_none is an unknown referrer').toBe(publicRate);

        // and a REAL partner still reports its real share
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setPartnerBody(mallory.address, 250) });
        const real = await s.bc.runGetMethod(s.registrar, 'partnerBpsOf',
            [{ type: 'slice', cell: beginCell().storeAddress(mallory.address).endCell() } as any]);
        expect(real.stackReader.readNumber(), 'a real partner still answers').toBe(250);
    });
});

// ===========================================================================
// R23-12 — THE GUARD MOVED, BUT THE DOOR IT GUARDED DID NOT
// ===========================================================================
describe('R23-12 · SyncNameOwner may not move a live holder\'s term backwards', () => {
    // R7-9 made this contract's replicated term EXTEND-ONLY because shortening it
    // stops a name resolving INSTANTLY and locks the holder out of `SetRecord`
    // (which requires isResolvable()), so they cannot repair it — one message per
    // name takes the product down for the targeted set. That guard lives on
    // `UpdateNameExpiry`. The registrar then removed `pushExpiryToResolvers`
    // (R9-6), so nothing emits `UpdateNameExpiry` any more: EVERY term change now
    // arrives through `SyncNameOwner`, which had no bound at all, and R7-9's
    // assert sits on unreachable code. Measured: SyncNameOwner moved a live term
    // backwards at exit 0.
    //
    // Extend-only cannot simply be copied here, because this op is ALSO the
    // authoritative re-binding after a lapse, where a shorter term is correct — the
    // name was re-registered for one year, not ten. The distinction the handler
    // already computes is the right one, and both halves are pinned.
    const LABEL = regNameHash('\u{1F3AA}\u{1F3A8}');                 // 🎪🎨
    const T_LONG = 1900000000;
    const T_SHORT = 1850000000;

    const sync = (owner: Address, expiresAt: number) => s.bc.sendMessage(internal({
        from: s.registrar, to: s.resolver, value: GRAM('0.1'), bounce: false,
        body: syncNameOwnerBody({ labelHash: LABEL, newOwner: owner, expiresAt }) }));

    const storedTerm = async () => {
        const r = await s.bc.runGetMethod(s.resolver, 'name_term',
            [{ type: 'int', value: LABEL } as any]);
        return r.stackReader.readNumber();
    };

    it('SAME owner + a shorter term is refused 408, and the term does not move', async () => {
        const first = await sync(alice.address, T_LONG);
        expect(exitOf(first, s.resolver), 'the initial bind must land').toBe(0);
        expect(await storedTerm()).toBe(T_LONG);

        const back = await sync(alice.address, T_SHORT);
        expect(exitOrRefusal(back, s.resolver), 'a live holder\'s term may only extend')
            .toBe(ERR_EXPIRY_NOT_EXTEND);
        expect(await storedTerm(), 'and nothing may have been written').toBe(T_LONG);

        // the holder is still resolvable, which is the property the guard protects
        const owner = await s.bc.runGetMethod(s.resolver, 'name_owner',
            [{ type: 'int', value: LABEL } as any]);
        expect(owner.stackReader.readAddressOpt()?.toString()).toBe(alice.address.toString());
    });

    it('SAME owner + a longer term is still accepted — this is a bound, not a freeze', async () => {
        const fwd = await sync(alice.address, T_LONG + YEAR);
        expect(exitOf(fwd, s.resolver)).toBe(0);
        expect(await storedTerm()).toBe(T_LONG + YEAR);
    });

    it('a CHANGED owner may carry any term — a re-registration legitimately shortens', async () => {
        // The lapse-and-rebuy case: the name was re-registered for one year, not
        // ten. Refusing this would leave the resolver permanently claiming the old
        // holder's term for a name somebody else now owns.
        const reissue = await sync(mallory.address, T_SHORT);
        expect(exitOf(reissue, s.resolver), 'a re-issuance sets its own term').toBe(0);
        expect(await storedTerm()).toBe(T_SHORT);
        const owner = await s.bc.runGetMethod(s.resolver, 'name_owner',
            [{ type: 'int', value: LABEL } as any]);
        expect(owner.stackReader.readAddressOpt()?.toString()).toBe(mallory.address.toString());
    });
});

// ===========================================================================
// R23-8 — THE FIFTH ISSUANCE PATH
// ===========================================================================
describe('R23-8 · a Reveal whose term overflows the expiry horizon is REFUNDED', () => {
    it('at ~2101 with numYears 5 the buyer gets 473 and their money back', async () => {
        // `issueName` opens with an EXPIRY_HORIZON assert under a comment reading
        // "the other four issuance paths converge here, so the horizon is checked
        // once rather than four times". THERE ARE FIVE. `Reveal` — the primary
        // public purchase path — does not call `issueName`; it inlines an
        // equivalent body and inherited neither that check nor RenewName's.
        //
        // Both consequences land on a FULLY PAID transaction, long past every
        // refundAndStop:
        //   * `newExpiry as uint32` is a raw TVM range check — exit 5, aborted,
        //     uncatalogued. Measured at bc.now = 4137287416 with numYears = 5: exit
        //     5, name not registered, and against a bounce-stripping wallet the
        //     registrar kept 60.157 of 60.162 GRAM with nothing issued.
        //   * at the single second where newExpiry == 0xFFFFFFFF exactly, the record
        //     is written with the PERMANENT sentinel while `isPermanent` is false —
        //     the precise ambiguity EXPIRY_HORIZON = 0xFFFFFFFE exists to make
        //     unreachable, and the sentinel is SHARED with the NFT item, so the item
        //     would treat the name as never-expiring while this contract lets it
        //     lapse and be re-registered.
        //
        // Not reachable before 2101 — fixed anyway because there is no SETCODE on
        // this contract and 2101 arrives once.
        //
        // Its own chain: this test warps the clock past every other test's horizon.
        const far = await deployStack();
        const buyer = await far.bc.treasury('buyer2101');
        await far.admin.send({ to: far.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(far.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await far.admin.send({ to: far.collection, value: GRAM('0.2'), body: announceMinterBody() });

        far.bc.now = 4137287416;                       // ~2101-01-17
        const NAME = '\u{1F680}\u{1F319}';
        const nameHash = regNameHash(NAME);
        const content = uriSuffixCell(NAME);
        const salt = 0xf00dn;
        const numYears = 5;
        expect(4137287416 + numYears * YEAR, 'the premise: the term overflows uint32')
            .toBeGreaterThan(0xFFFFFFFE);

        await far.bc.sendMessage(internal({ from: buyer.address, to: far.registrar,
            value: GRAM('0.1'), bounce: false,
            body: commitBody(commitmentHash(nameHash, salt, buyer.address)) }));
        far.bc.now! += 120;

        const sent = GRAM('200');
        const before = await buyer.getBalance();
        // NON-BOUNCEABLE, which is what real wallets send: with a throw this is the
        // shape that loses the money outright.
        const r = await far.bc.sendMessage(internal({
            from: buyer.address, to: far.registrar, value: sent, bounce: false,
            body: revealBody({ nameHash, salt, emojiCount: 2, numYears, newOwner: buyer.address,
                name: NAME, content,
                signature: signAttestationV2(nameHash, 2, content, far.signer.secretKey,
                                             sigUntil(far.bc), far.registrar, buyer.address) }) }));

        expect(exitOf(r, far.registrar), 'refuse, do not abort with exit 5').not.toBe(5);
        const refund = rejectionReason(r, buyer.address);
        expect(refund, 'the buyer must get a RejectedRefund').not.toBeNull();
        expect(refund, 'naming the term overflow').toBe(ERR_EXPIRY_OVERFLOW);

        // THE HARM: 60.157 of 60.162 GRAM kept, pre-fix. The buyer must be whole.
        const lost = before - await buyer.getBalance();
        expect(lost, `the registrar absorbed ${lost} of ${sent}`).toBeLessThan(GRAM('1'));

        const reg = await far.bc.runGetMethod(far.registrar, 'isRegistered',
            [{ type: 'int', value: nameHash } as any]);
        expect(reg.stackReader.readBoolean(), 'and nothing was issued').toBe(false);
    });

    it('a term that FITS inside the horizon still registers at the same far-future clock', async () => {
        // The bound must refuse only what cannot be represented. One year from
        // 4137287416 is 4168823416, comfortably below EXPIRY_HORIZON, and must sell
        // exactly as it does today.
        const far = await deployStack();
        const buyer = await far.bc.treasury('buyer2101b');
        await far.admin.send({ to: far.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(far.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await far.admin.send({ to: far.collection, value: GRAM('0.2'), body: announceMinterBody() });
        far.bc.now = 4137287416;

        const NAME = '\u{1F30A}\u{1F40B}';
        const nameHash = regNameHash(NAME);
        const content = uriSuffixCell(NAME);
        const salt = 0xbeefn;
        expect(4137287416 + YEAR, 'the premise: one year still fits').toBeLessThan(0xFFFFFFFE);

        await far.bc.sendMessage(internal({ from: buyer.address, to: far.registrar,
            value: GRAM('0.1'), bounce: false,
            body: commitBody(commitmentHash(nameHash, salt, buyer.address)) }));
        far.bc.now! += 120;
        const r = await far.bc.sendMessage(internal({
            from: buyer.address, to: far.registrar, value: GRAM('200'), bounce: false,
            body: revealBody({ nameHash, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                name: NAME, content,
                signature: signAttestationV2(nameHash, 2, content, far.signer.secretKey,
                                             sigUntil(far.bc), far.registrar, buyer.address) }) }));
        expect(exitOrRefusal(r, far.registrar), 'an in-range term must still sell').toBe(0);
        const reg = await far.bc.runGetMethod(far.registrar, 'isRegistered',
            [{ type: 'int', value: nameHash } as any]);
        expect(reg.stackReader.readBoolean()).toBe(true);
    });
});
