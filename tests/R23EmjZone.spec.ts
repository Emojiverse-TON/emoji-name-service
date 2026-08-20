// R23EmjZone.spec.ts — THE `.emj` ZONE ALIAS, PINNED AS AN ALIAS.
//
// R23-EMJ gave `emoji_nft_collection.tolk`'s `dnsresolve` a SECOND zone label.
// The product claim is narrow and absolute, and everything here exists to hold
// it to that claim rather than merely to observe that the new branch runs:
//
//     🚀🌙.emj AND 🚀🌙.emoji ARE THE SAME NAME.
//     Same NFT, same owner, same records, same item address, no second
//     registration, no migration, no re-issue.
//
// That is a statement about EQUALITY, so almost every assertion below compares
// the two spellings against EACH OTHER rather than against a hardcoded expected
// value. A pin written as "emj returns 328 bits" would survive a change that
// broke the alias; a pin written as "emj and emoji return the SAME item address"
// cannot.
//
// The one asymmetry that is real and must therefore be pinned as a constant:
// the two zone labels have different LENGTHS, so the collection consumes a
// different prefix for each (32 bits for "\0emj", 48 for "\0emoji"), and the
// reported prefix is `totalBits - 8` in both cases because both leave exactly
// the one trailing separator byte the item takes as its self-reference.
//
// MEASURED AGAINST A PRE-FIX BUILD, NOT ASSUMED. The collection was recompiled
// with both R23-EMJ arms disabled — ZONE_ALT_PREFIX and the two bare zone-label
// literals made unmatchable, nothing else touched — and this file re-run. Five
// of the eight tests went red:
//
//   RED  "\0emj\0<label>\0" and "\0emoji\0<label>\0" name the IDENTICAL item
//        (pre-fix: bits 0, no delegation at all — `.emj` did not resolve for a
//        root-walking client, because the query fell through to the NAME path,
//        read the label `emj` and found a remainder after its terminator)
//   RED  the three-shape end-to-end walk
//   RED  "\0emj\0" alone is the zone   (pre-fix: 32 bits, delegated to
//        item(sha256("emj")) — a name nobody in an emoji-only namespace can own)
//   RED  the two prefixes are mutually exclusive (its chain half)
//   RED  a BARE zone label is the zone (pre-fix: 24/40 bits, delegated to
//        item(sha256("emoji")) — the zone label resolving as a NAME)
//
// THE THREE THAT DO NOT GO RED, STATED RATHER THAN LEFT TO BE DISCOVERED:
//   "near-miss labels are NAMES"  — a guard on the NEW branch. Pre-fix these
//        inputs already took the name path, so nothing changed for them. Kept
//        because a prefix match that forgot to require the trailing separator is
//        the obvious way to get this branch wrong, and it would silently eat
//        `\0emjx\0`.
//   "the guard matches the zone labels EXACTLY" — same reasoning, for the
//        length test in the bare-label guard.
//   "a real emoji name is untouched" — the counterweight: the guard sits on the
//        path EVERY name takes, so the ordinary case is asserted alongside it.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    deployStack, GRAM, Stack, ITEM_CODE, regNameHash, uriSuffixCell, sigUntil, exitOrRefusal,
} from './_fixture';
import {
    commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody,
} from '../wrappers/EmojiRegistrarV4';
import { itemAddress, itemSetRecordBody , announceMinterBody } from '../wrappers/EmojiNft';
import { CATEGORY_WALLET, walletRecordCell, parseWalletRecord } from '../wrappers/EmojiResolverV2';

const TAG_NEXT_RESOLVER = 0xba93;
const Z = Buffer.from([0]);
const B = (x: string) => Buffer.from(x, 'utf8');

/** `\0emoji\0<label>\0` — what a root-walking client sends for <label>.emoji. */
const emojiForm = (label: string) => Buffer.concat([Z, B('emoji'), Z, B(label), Z]);
/** `\0emj\0<label>\0` — the same query in the alias spelling. */
const emjForm = (label: string) => Buffer.concat([Z, B('emj'), Z, B(label), Z]);
/** `\0<label>\0` — what a zone-table client sends, having stripped the suffix. */
const strippedForm = (label: string) => Buffer.concat([Z, B(label), Z]);

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

interface Ans { bits: number; tag: number; addr: string | null; threw?: number }

/** dnsresolve on any contract, with the delegation record decoded. */
async function ask(at: Address, q: Buffer, category: bigint = CATEGORY_WALLET): Promise<Ans> {
    try {
        const r = await s.bc.runGetMethod(at, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(q).endCell() } as any,
            { type: 'int', value: category } as any,
        ]);
        if (r.exitCode !== 0) return { bits: -1, tag: 0, addr: null, threw: r.exitCode };
        const bits = r.stackReader.readNumber();
        const rec = r.stackReader.readCellOpt();
        if (!rec) return { bits, tag: 0, addr: null };
        const p = rec.beginParse();
        const tag = p.remainingBits >= 16 ? p.loadUint(16) : 0;
        const addr = p.remainingBits >= 267 ? p.loadAddress().toString() : null;
        return { bits, tag, addr };
    } catch (e: any) {
        const m = /exit_code: (-?\d+)/.exec(String(e?.message ?? ''));
        return { bits: -1, tag: 0, addr: null, threw: m ? Number(m[1]) : NaN };
    }
}

/** The record cell `at` returns for `q`, or null. Used for the second hop. */
async function askRecord(at: Address, q: Buffer): Promise<Cell | null> {
    const r = await s.bc.runGetMethod(at, 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(q).endCell() } as any,
        { type: 'int', value: CATEGORY_WALLET } as any,
    ]);
    r.stackReader.readNumber();
    return r.stackReader.readCellOpt();
}

async function register(buyer: SandboxContract<TreasuryContract>, name: string, emojiCount: number) {
    const nameHash = regNameHash(name);
    const salt = BigInt('0x' + Buffer.from(name + Math.random()).toString('hex').slice(0, 32));
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    s.bc.now! += 120;
    const res = await buyer.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash, salt, emojiCount, numYears: 1, newOwner: buyer.address, name, content,
            signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey,
                                         sigUntil(s.bc), s.registrar, buyer.address) }) });
    expect(exitOrRefusal(res, s.registrar), `registration of ${name}`).toBe(0);
    return { nameHash, item: s.itemAddr(nameHash) };
}

// One stack for the whole suite: nothing here mutates admin config, and the two
// registrations are independent names.
beforeAll(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
});

// ===========================================================================
// R23-EMJ · 1 — THE DELEGATION IS THE SAME DELEGATION
// ===========================================================================
describe('R23-EMJ · the alias delegates to the same item as the canonical spelling', () => {
    it('"\\0emj\\0<label>\\0" and "\\0emoji\\0<label>\\0" name the IDENTICAL item', async () => {
        const NAME = '\u{1F680}\u{1F319}';                       // 🚀🌙
        const { item } = await register(alice, NAME, 2);

        const viaEmoji = await ask(s.collection, emojiForm(NAME));
        const viaEmj = await ask(s.collection, emjForm(NAME));

        // THE WHOLE CLAIM, in one assertion: same name, same NFT. If the alias
        // ever derived its index from anything other than the bare label — the
        // zone label leaking into the hash is the obvious way to get this wrong —
        // these two addresses diverge and every `.emj` query lands on an item
        // that does not exist.
        expect(viaEmj.addr, '.emj and .emoji must resolve to ONE item').toBe(viaEmoji.addr);
        expect(viaEmj.addr).toBe(item.toString());
        expect(viaEmj.tag, 'both must be a TEP-81 dns_next_resolver delegation').toBe(TAG_NEXT_RESOLVER);
        expect(viaEmoji.tag).toBe(TAG_NEXT_RESOLVER);

        // The bits differ, and they differ by exactly the length difference of the
        // two zone labels — "emoji" is two bytes longer than "emj". Reported as
        // `totalBits - 8` in both cases because both leave the trailing separator
        // for the item, which is the hand-off contract the second hop depends on.
        expect(viaEmoji.bits).toBe(emojiForm(NAME).length * 8 - 8);
        expect(viaEmj.bits).toBe(emjForm(NAME).length * 8 - 8);
        expect(viaEmoji.bits - viaEmj.bits).toBe(2 * 8);

        // The consumed ZONE PREFIX is 48 bits for "\0emoji" and 32 for "\0emj":
        // total consumed, minus the separator and the label, is the zone label.
        const labelBits = Buffer.byteLength(NAME, 'utf8') * 8;
        expect(viaEmoji.bits - 8 - labelBits, '"\\0emoji" is 48 bits').toBe(48);
        expect(viaEmj.bits - 8 - labelBits, '"\\0emj" is 32 bits').toBe(32);

        // And the remainder handed on is exactly one separator byte in both
        // spellings — anything else strands the walk one hop from the answer.
        expect(emojiForm(NAME).subarray(viaEmoji.bits / 8)).toEqual(Z);
        expect(emjForm(NAME).subarray(viaEmj.bits / 8)).toEqual(Z);
    });
});

// ===========================================================================
// R23-EMJ · 2 — THE END-TO-END WALK, THREE SPELLINGS, ONE ANSWER
// ===========================================================================
describe('R23-EMJ · a real name answers identically through all three shapes', () => {
    it('register, set a wallet record, resolve via .emj / .emoji / suffix-stripped', async () => {
        const NAME = '\u{1F30A}\u{1F40B}';                       // 🌊🐋
        const { nameHash, item } = await register(alice, NAME, 2);

        // The holder writes the record on their OWN item — the only place records
        // live since R12. There is exactly one of them, which is precisely why the
        // two spellings cannot disagree.
        const setRes = await alice.send({ to: item, value: GRAM('0.15'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        expect(exitOrRefusal(setRes, item), 'the holder must be able to write their record').toBe(0);

        const shapes: [string, Buffer][] = [
            ['\\0emj\\0<label>\\0', emjForm(NAME)],
            ['\\0emoji\\0<label>\\0', emojiForm(NAME)],
            ['\\0<label>\\0 (suffix stripped by the client)', strippedForm(NAME)],
        ];
        const answers: { how: string; item: string; wallet: string }[] = [];
        for (const [how, q] of shapes) {
            const hop = await ask(s.collection, q);
            expect(hop.tag, `${how}: must delegate`).toBe(TAG_NEXT_RESOLVER);
            expect(hop.addr, `${how}: must name an item`).not.toBeNull();
            // second hop: the item answers the one separator byte it was left
            const remainder = q.subarray(hop.bits / 8);
            expect(remainder, `${how}: the item must be handed exactly "\\0"`).toEqual(Z);
            const leaf = await ask(Address.parse(hop.addr!), remainder);
            expect(leaf.threw, `${how}: the item must answer, not throw`).toBeUndefined();
            const rec = await askRecord(Address.parse(hop.addr!), remainder);
            expect(rec, `${how}: the wallet record must come back`).not.toBeNull();
            answers.push({ how, item: hop.addr!, wallet: parseWalletRecord(rec!).toString() });
        }

        // Three spellings, one name: the same item and the same wallet address.
        for (const a of answers) {
            expect(a.item, `${a.how} landed on a different item`).toBe(item.toString());
            expect(a.wallet, `${a.how} returned a different wallet`).toBe(alice.address.toString());
        }
        expect(new Set(answers.map(a => a.item)).size, 'exactly one item across all shapes').toBe(1);
        expect(new Set(answers.map(a => a.wallet)).size, 'exactly one wallet across all shapes').toBe(1);
        expect(nameHash).toBe(regNameHash(NAME));
    });
});

// ===========================================================================
// R23-EMJ · 3 — THE ZONE ANSWERS FOR ITSELF
// ===========================================================================
describe('R23-EMJ · "\\0emj\\0" alone is the ZONE, not a name in it', () => {
    it('"\\0emj\\0" answers (40, null) exactly as "\\0emoji\\0" answers (56, null)', async () => {
        // Mainnet's config-#4 root answers "\0ton\0" with resolved-and-empty: the
        // zone exists and holds no records of its own. A zone that instead
        // DELEGATED its own label would send every client that typed the bare
        // suffix to an item address derived from sha256("emj") — a name nobody can
        // ever own, since the namespace is emoji-only. That is what the pre-fix
        // build did: (32, dns_next_resolver -> item(sha256("emj"))).
        const emj = await ask(s.collection, Buffer.concat([Z, B('emj'), Z]));
        expect(emj.bits, 'the whole 5-byte query is resolved').toBe(40);
        expect(emj.tag, 'and NOTHING is delegated').toBe(0);
        expect(emj.addr).toBeNull();

        const emoji = await ask(s.collection, Buffer.concat([Z, B('emoji'), Z]));
        expect(emoji.bits).toBe(56);
        expect(emoji.tag).toBe(0);
        expect(emoji.addr).toBeNull();

        // Stated as the invariant rather than as two numbers: each answers with
        // the FULL length of the query it was handed.
        expect(emj.bits).toBe(Buffer.concat([Z, B('emj'), Z]).length * 8);
        expect(emoji.bits).toBe(Buffer.concat([Z, B('emoji'), Z]).length * 8);
    });
});

// ===========================================================================
// R23-EMJ · 4 — THE TWO PREFIXES CANNOT COLLIDE
// ===========================================================================
describe('R23-EMJ · the two zone prefixes are mutually exclusive by construction', () => {
    it('they agree on the first three bytes and diverge on the fourth', async () => {
        const emoji = Buffer.concat([Z, B('emoji'), Z]);
        const emj = Buffer.concat([Z, B('emj'), Z]);

        // The literals the contract carries: ZONE_SELF_PREFIX and ZONE_ALT_PREFIX.
        expect(emoji.toString('hex')).toBe('00656d6f6a6900');
        expect(emj.toString('hex')).toBe('00656d6a00');

        // "\0em" is shared; byte 4 is 'o' (0x6f) against 'j' (0x6a). This is what
        // makes the `else if` in the router safe: at most one arm can match, so
        // adding the second label cannot change the answer to any query the first
        // label already answered.
        expect(emoji.subarray(0, 3)).toEqual(emj.subarray(0, 3));
        expect(emoji[3]).not.toBe(emj[3]);
        expect(String.fromCharCode(emoji[3])).toBe('o');
        expect(String.fromCharCode(emj[3])).toBe('j');

        // Asserted against the CHAIN too, not only against the bytes: the fourth
        // byte alone decides which arm fires and therefore how much is consumed.
        // 48 bits vs 32 for the same 2-emoji label is the observable difference.
        const NAME = '\u{1F680}\u{1F319}';
        const viaEmoji = await ask(s.collection, emojiForm(NAME));
        const viaEmj = await ask(s.collection, emjForm(NAME));
        const labelBits = Buffer.byteLength(NAME, 'utf8') * 8;
        expect(viaEmoji.bits - 8 - labelBits).toBe(48);
        expect(viaEmj.bits - 8 - labelBits).toBe(32);
        // ...and neither arm can be reached by the other's prefix, so no query is
        // ever eaten twice: the item address is derived from the bare label alone.
        expect(viaEmoji.addr).toBe(viaEmj.addr);
        expect(viaEmj.addr).toBe(itemAddress(ITEM_CODE(), regNameHash(NAME), s.collection).toString());
    });
});

// ===========================================================================
// R23-EMJ · 5 — NEAR MISSES ARE NAMES
// ===========================================================================
describe('R23-EMJ · a label that merely LOOKS like the zone label is a label', () => {
    // HONEST SCOPE. This block does NOT go red against the pre-fix build: before
    // R23-EMJ there was no `.emj` arm, so these inputs already took the name path
    // and answered exactly as they do now. It is kept because it is the regression
    // pin for the NEW branch — a prefix test written as "the first four bytes are
    // \0emj" instead of "the first FIVE bytes are \0emj\0" swallows `\0emjx\0`
    // and mis-routes it, which is the natural way to get this code wrong. The
    // red-able half of the same property lives in the block below, where a BARE
    // zone label used to be treated as a name.
    it('"\\0emjx\\0", "\\0em\\0", "\\0emoj\\0" and "\\0emjj\\0" each resolve as a NAME', async () => {
        for (const label of ['emjx', 'em', 'emoj', 'emjj']) {
            const q = Buffer.concat([Z, B(label), Z]);
            const a = await ask(s.collection, q);
            expect(a.threw, `${label}: must not throw`).toBeUndefined();
            expect(a.tag, `${label}: must be delegated as a name, not answered as the zone`)
                .toBe(TAG_NEXT_RESOLVER);
            // and to the item its OWN bytes hash to — not the zone's, not a
            // truncation of its own
            expect(a.addr, `${label}: wrong item`)
                .toBe(itemAddress(ITEM_CODE(), regNameHash(label), s.collection).toString());
            expect(a.bits, `${label}: the trailing separator stays with the item`)
                .toBe(q.length * 8 - 8);
        }
    });
});

// ===========================================================================
// R23-EMJ / R23-3 · 6 — A BARE ZONE LABEL IS STILL THE ZONE
// ===========================================================================
describe('R23-EMJ · a BARE zone label — the item-style parent shape — is the zone', () => {
    it('"emj\\0" and "emoji\\0" answer as the ZONE, not as item(sha256(label))', async () => {
        // THE SHAPE. A `.ton` DOMAIN item delegating to this collection hands the
        // remaining label with NO leading separator ("emoji\0"), where a root or a
        // zone-style parent hands "\0emoji\0". The two zone-prefix arms only fire
        // on the separator-led form, so the bare form fell through to the name path
        // and the collection delegated its own zone label to item(sha256("emoji")).
        //
        // WHY IT MATTERS. Root-agnosticism — the same name answering the same way
        // no matter which parent delivered it — is the property the whole
        // two-client design rests on, and this was the one input where it did not
        // hold: `emoji` was the ZONE under one parent and a NAME under another.
        // The collection's admin `Mint` door takes an opaque 256-bit index, so an
        // item at sha256("emoji") can actually be made to exist.
        for (const [label, expectBits] of [['emj', 32], ['emoji', 48]] as const) {
            const q = Buffer.concat([B(label), Z]);
            const a = await ask(s.collection, q);
            expect(a.threw, `${label}: must not throw`).toBeUndefined();
            expect(a.bits, `bare "${label}\\0" must report the WHOLE query resolved`).toBe(expectBits);
            expect(a.bits).toBe(q.length * 8);
            expect(a.tag, `bare "${label}\\0" must NOT delegate`).toBe(0);
            expect(a.addr, `bare "${label}\\0" must not name an item`).toBeNull();
            // The pre-fix answer, stated so the regression is unambiguous: it
            // delegated to the item derived from the zone label's own hash.
            expect(a.addr).not.toBe(itemAddress(ITEM_CODE(), regNameHash(label), s.collection).toString());
        }
    });

    it('the guard matches the zone labels EXACTLY — bare near-misses are still names', async () => {
        // The guard keys on (labelBytes == 5 && "emoji") or (labelBytes == 3 &&
        // "emj"). A length-free prefix compare would swallow "emojis" and "emjx"
        // and make two perfectly ordinary labels unresolvable forever.
        for (const label of ['emoj', 'emojis', 'emjx', 'em']) {
            const q = Buffer.concat([B(label), Z]);
            const a = await ask(s.collection, q);
            expect(a.tag, `bare "${label}\\0" must still be a NAME`).toBe(TAG_NEXT_RESOLVER);
            expect(a.addr).toBe(itemAddress(ITEM_CODE(), regNameHash(label), s.collection).toString());
            expect(a.bits).toBe(q.length * 8 - 8);
        }
    });

    it('a real emoji name is untouched by the bare-label guard', async () => {
        // The guard sits after the label has been read and before the hash, so a
        // bug in it would be a bug on EVERY name. Prove the ordinary path still
        // works in the same shape the guard fires in.
        const NAME = '\u{1F514}\u{1F515}';                        // 🔔🔕
        const { item } = await register(alice, NAME, 2);
        const bare = await ask(s.collection, Buffer.concat([B(NAME), Z]));
        expect(bare.tag).toBe(TAG_NEXT_RESOLVER);
        expect(bare.addr).toBe(item.toString());
    });
});
