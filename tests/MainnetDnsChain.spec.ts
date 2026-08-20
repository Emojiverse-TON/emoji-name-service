// MainnetDnsChain.spec.ts — THE PRODUCTION TON DNS CHAIN, ASSERTED.
//
// Every other DNS test in this repo builds the suffix slice itself, or uses
// contracts/dns_parent.tolk as a stand-in for a parent. Both encode OUR reading of
// TEP-81. This suite loads the actual mainnet bytecode — the config-#4 root, the
// `.ton` collection, the Fragment usernames collection, and a real `.ton` domain
// item — into @ton/sandbox and asserts what they really do.
//
// It answers four questions that previously had only argued answers:
//
//   1. WHICH ZONES DOES THE ROOT SERVE?  Three: `ton`, `t.me`, `www.ton`. Not
//      `emoji`. `.emoji` is therefore unreachable from the canonical root until
//      config param 4 names a different root contract — the current one has no
//      admin, no owner key and no setter, so its zone list cannot be extended.
//
//   2. IS `t.me` A CHILD OF `.ton`, OR A PEER?  A peer. It is a two-label entry
//      in the root's own code, resolved in a single hop. Fragment did not build on
//      top of `.ton`; it was given a first-level zone beside it. So `.t.me` is NOT
//      an integration route that bypasses the root — but it IS the precedent that
//      the root's zone list is not `.ton`-only by principle.
//
//   3. DOES A PARENT LEAVE THE `\0` SEPARATOR?  Both shapes occur in production,
//      and a resolver must tolerate both:
//        - root and collection resolve a LABEL and leave the trailing `\0`, so the
//          next hop is asked something beginning with `\0`.
//        - the domain item consumes that `\0` as its self-reference byte and hands
//          the remainder BARE.
//      Our resolver's conditional leading-`\0` skip is what makes it work at either
//      position. That line is load-bearing, and this suite is why we know it.
//
//   4. CAN A `.ton` DOMAIN DELEGATE TO US AT ALL?  Yes, with one owner message.
//      `change_dns_record` under sha256("dns_next_resolver") turns any `.ton`
//      domain item into a parent pointing at an arbitrary resolver. The final test
//      walks an emoji name from the mainnet root, through production `.ton`
//      bytecode, into our resolver, and out to a wallet address.
//
// See tests/fixtures/mainnetDns.ts for provenance and scripts/mainnet-dns-walk.ts
// for the same walk as a readable report.

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell, beginCell } from '@ton/core';
import { SandboxContract, TreasuryContract, createShardAccount, internal } from '@ton/sandbox';
import { createHash } from 'node:crypto';
import { deployStack, GRAM, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../wrappers/EmojiRegistrarV4';
import { setRecordBody, walletRecordCell, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import { announceMinterBody, itemSetRecordBody } from '../wrappers/EmojiNft';
import { resolve, toInternalName } from '../wrappers/tonDnsClient';
import {
    MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_TON_COLLECTION,
    MAINNET_USERNAMES_COLLECTION, MAINNET_FOUNDATION_ITEM, cells,
} from './fixtures/mainnetDns';

const sha256 = (s: string) => BigInt('0x' + createHash('sha256').update(s, 'utf8').digest('hex'));
const CAT_NEXT_RESOLVER = sha256('dns_next_resolver');
const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
const TAG_NEXT_RESOLVER = 0xba93;
const TAG_SMC_ADDRESS = 0x9fd3;

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

/** Ask any installed account's `dnsresolve`. */
async function ask(at: Address, bytes: Buffer, category: bigint = CATEGORY_WALLET) {
    const sub = beginCell().storeBuffer(bytes).endCell();
    const r = await s.bc.runGetMethod(at, 'dnsresolve',
        [{ type: 'slice', cell: sub } as any, { type: 'int', value: category } as any]);
    if (r.exitCode !== 0) throw new Error(`exit_code ${r.exitCode}`);
    const bits = Number((r.stack[0] as any).value);
    const e: any = r.stack[1];
    return { bits, data: (e?.type === 'cell' ? e.cell : null) as Cell | null };
}

/** `bc.sendMessage` returns only the transactions it caused, so the target's
 *  transaction is at index 0 — not 1, as with a treasury send. Look it up by
 *  destination rather than by position. */
function exitOf(r: { transactions: any[] }, to: Address): number {
    const tx = r.transactions.find((t: any) =>
        t.inMessage?.info?.dest?.toString() === to.toString() && !t.inMessage?.info?.bounced);
    if (!tx) throw new Error(`no transaction addressed to ${to.toString()}`);
    return tx.description?.computePhase?.exitCode ?? -1;
}

function record(c: Cell | null) {
    if (!c) return { tag: 0, address: null as Address | null };
    const p = c.beginParse();
    if (p.remainingBits < 16) return { tag: -1, address: null };
    const tag = p.loadUint(16);
    return { tag, address: p.remainingBits >= 267 ? p.loadAddress() : null };
}

/** A GetMethod for wrappers/tonDnsClient.ts, backed by this sandbox. */
const client = async (address: string, _m: string,
                      args: { subdomain: Buffer; category: bigint }) =>
    ask(Address.parse(address), args.subdomain, args.category);

async function register(buyer: SandboxContract<TreasuryContract>, name: string, emojiCount: number) {
    const nameHash = regNameHash(name);
    const salt = 0x1234n;
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    s.bc.now! += 120;
    await buyer.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash, salt, emojiCount, numYears: 1, newOwner: buyer.address, name, content,
            signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
    return nameHash;
}

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });

    // Install mainnet's DNS accounts verbatim. Cell.fromBase64 verifies the BOC
    // CRC, so a truncated fixture fails here rather than producing a green test.
    for (const a of MAINNET_DNS_ACCOUNTS) {
        const { code, data } = cells(a);
        await s.bc.setShardAccount(a.address, createShardAccount({
            address: a.address, code, data,
            balance: GRAM('100'), workchain: a.address.workChain,
        }));
    }
});

// ===========================================================================
// 1. THE ROOT'S ZONE LIST
// ===========================================================================
describe('the config-#4 root: which zones exist', () => {
    it('serves ton, t.me and www.ton — and nothing else we tried', async () => {
        const served: Record<string, number> = {};
        for (const fqdn of ['x.ton', 'x.t.me', 'x.www.ton',
                            'x.emoji', 'x.me', 'x.tg', 'x.vcard', 'x.eth', 'x.emj'])
            served[fqdn] = (await ask(MAINNET_ROOT.address, toInternalName(fqdn))).bits;

        expect(served['x.ton']).toBe(24);        // "ton"
        expect(served['x.t.me']).toBe(32);       // "me\0t"
        expect(served['x.www.ton']).toBe(56);    // "ton\0www"

        // Everything else is a hard miss. resolved_bits = 0 means LOOKUP FAILED.
        for (const miss of ['x.emoji', 'x.me', 'x.tg', 'x.vcard', 'x.eth', 'x.emj'])
            expect(served[miss], `${miss} should not be served`).toBe(0);
    });

    it('routes each zone to the collection that owns it', async () => {
        const to = async (fqdn: string) =>
            record((await ask(MAINNET_ROOT.address, toInternalName(fqdn))).data).address?.toString();

        expect(await to('x.ton')).toBe(MAINNET_TON_COLLECTION.address.toString());
        expect(await to('x.t.me')).toBe(MAINNET_USERNAMES_COLLECTION.address.toString());
        // www.ton is a vanity entry hardwired to a specific domain item, not a zone.
        expect(await to('x.www.ton')).toBe(MAINNET_FOUNDATION_ITEM.address.toString());
    });

    it('t.me is a PEER of .ton, not a child of it: one hop, two labels', async () => {
        // If t.me hung off a .ton domain the walk would be root -> .ton collection.
        // It is not: the root answers for "me\0t" itself and jumps straight to
        // Fragment's collection, never touching the .ton zone.
        const r = await ask(MAINNET_ROOT.address, toInternalName('durov.t.me'));
        expect(r.bits).toBe(32);
        expect(record(r.data).address!.toString()).toBe(MAINNET_USERNAMES_COLLECTION.address.toString());

        // And `.me` alone is not a zone, so `t` is not a label under it.
        expect((await ask(MAINNET_ROOT.address, toInternalName('x.me'))).bits).toBe(0);
    });

    it('has no owner key, no admin setter, and ignores every internal message', async () => {
        // Storage is exactly three addresses — 801 bits, no dictionary, no pubkey.
        const { data } = cells(MAINNET_ROOT);
        const p = data.beginParse();
        const addrs: Address[] = [p.loadAddress(), p.loadAddress(), p.loadAddress()];
        expect(p.remainingBits).toBe(0);
        expect(p.remainingRefs).toBe(0);
        expect(addrs[0].toString()).toBe(MAINNET_TON_COLLECTION.address.toString());
        expect(addrs[1].toString()).toBe(MAINNET_USERNAMES_COLLECTION.address.toString());
        expect(addrs[2].toString()).toBe(MAINNET_FOUNDATION_ITEM.address.toString());

        // recv_internal drops its arguments and returns. Nothing can change the
        // zone list, so adding `.emoji` here is not an option at any price.
        const before = (await s.bc.getContract(MAINNET_ROOT.address)).accountState;
        const r = await s.bc.sendMessage(internal({
            from: alice.address, to: MAINNET_ROOT.address, value: GRAM('1'),
            body: beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
                .storeUint(sha256('emoji'), 256)
                .storeRef(beginCell().storeUint(TAG_NEXT_RESOLVER, 16).storeAddress(s.resolver).endCell())
                .endCell(),
        }));
        expect(exitOf(r, MAINNET_ROOT.address)).toBe(0);   // accepted and ignored
        // still nothing for .emoji
        expect((await ask(MAINNET_ROOT.address, toInternalName('x.emoji'))).bits).toBe(0);
        expect(before).toBeDefined();
    });
});

// ===========================================================================
// 2. THE BYTE CONTRACT BETWEEN HOPS
// ===========================================================================
describe('the byte contract a parent hands down', () => {
    it('the root leaves the \\0 separator in every zone it serves', async () => {
        for (const fqdn of ['x.ton', 'x.t.me', 'x.www.ton']) {
            const q = toInternalName(fqdn);
            const { bits } = await ask(MAINNET_ROOT.address, q);
            expect(bits % 8, `${fqdn} must be byte-aligned`).toBe(0);
            const remainder = q.subarray(bits / 8);
            expect(remainder[0], `${fqdn}: next hop must be asked something starting with \\0`).toBe(0);
        }
    });

    it('the .ton collection also leaves the separator', async () => {
        const q = toInternalName('foundation.ton');
        const r0 = await ask(MAINNET_ROOT.address, q);
        const toCollection = q.subarray(r0.bits / 8);
        expect(toCollection.toString('latin1')).toBe('\0foundation\0');

        const r1 = await ask(MAINNET_TON_COLLECTION.address, toCollection);
        expect(r1.bits).toBe(11 * 8);                       // "\0foundation" — not the final \0
        const toItem = toCollection.subarray(r1.bits / 8);
        expect(toItem.toString('latin1')).toBe('\0');
        expect(record(r1.data).address!.toString()).toBe(MAINNET_FOUNDATION_ITEM.address.toString());
    });

    it('the domain item consumes the separator and hands the remainder BARE', async () => {
        // This is the other shape, and the reason our resolver's leading-\0 skip
        // must be conditional rather than mandatory.
        const q = Buffer.from('\0sub\0', 'latin1');
        const { bits } = await ask(MAINNET_FOUNDATION_ITEM.address, q);
        expect(bits).toBe(8);
        expect(q.subarray(bits / 8).toString('latin1')).toBe('sub\0');   // no leading \0
    });

    it('our resolver accepts both shapes for the same name', async () => {
        const nameHash = await register(alice, '❤️❤️❤️', 3);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });

        const bare = Buffer.concat([Buffer.from('❤️❤️❤️', 'utf8'), Buffer.from([0])]);
        const withSep = Buffer.concat([Buffer.from([0]), bare]);

        const a = await ask(s.resolver, bare);
        const b = await ask(s.resolver, withSep);
        expect(record(a.data).tag).toBe(TAG_SMC_ADDRESS);
        expect(record(b.data).tag).toBe(TAG_SMC_ADDRESS);
        expect(record(a.data).address!.toString()).toBe(alice.address.toString());
        expect(record(b.data).address!.toString()).toBe(alice.address.toString());
        expect(a.bits).toBe(bare.length * 8);
        expect(b.bits).toBe(withSep.length * 8);
    });
});

// ===========================================================================
// 3. FULL WALKS THROUGH PRODUCTION BYTECODE
// ===========================================================================
describe('full walks with wrappers/tonDnsClient.ts', () => {
    it('resolves foundation.ton from the root, three hops, all production code', async () => {
        const res = await resolve(client, MAINNET_ROOT.address.toString(), 'foundation.ton');
        expect(res.ok, res.reason).toBe(true);
        expect(res.hops.map(h => h.resolver)).toEqual([
            MAINNET_ROOT.address.toString(),
            MAINNET_TON_COLLECTION.address.toString(),
            MAINNET_FOUNDATION_ITEM.address.toString(),
        ]);
        expect(res.address).not.toBeNull();
    });

    it('www.ton short-circuits to the item in two hops', async () => {
        const res = await resolve(client, MAINNET_ROOT.address.toString(), 'www.ton');
        expect(res.ok, res.reason).toBe(true);
        expect(res.hops).toHaveLength(2);
        expect(res.hops[1].resolver).toBe(MAINNET_FOUNDATION_ITEM.address.toString());
    });

    it('durov.t.me reaches Fragment from the root without any hardcoding', async () => {
        // The walker has no knowledge of t.me, Fragment, or Telegram. It follows
        // config #4 and the records it is given. Hop 2 is the username item, which
        // we did not fetch, so the walk stops there — but the two production hops
        // that matter both answered.
        const res = await resolve(client, MAINNET_ROOT.address.toString(), 'durov.t.me');
        expect(res.hops[0].resolver).toBe(MAINNET_ROOT.address.toString());
        expect(res.hops[0].record).toBe('dns_next_resolver');
        expect(res.hops[1].resolver).toBe(MAINNET_USERNAMES_COLLECTION.address.toString());
        expect(res.hops[1].record).toBe('dns_next_resolver');
        expect(Buffer.from(res.hops[1].query, 'hex').toString('latin1')).toBe('\0durov\0');
    });

    it('x.emoji dies at the root, exactly as documented', async () => {
        const res = await resolve(client, MAINNET_ROOT.address.toString(), 'x.emoji');
        expect(res.ok).toBe(false);
        expect(res.hops).toHaveLength(1);
        expect(res.reason).toMatch(/not found/);
    });
});

// ===========================================================================
// 4. DELEGATION INTO OUR RESOLVER — the launch path, end to end
// ===========================================================================
describe('a production .ton domain delegating into our resolver', () => {
    /** `foundation.ton` stands in for `emojiverse.ton`: same code, same
     *  collection, same root. Only the label differs. */
    const itemOwner = () => Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9');

    const delegateBody = (to: Address) => beginCell()
        .storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
        .storeUint(CAT_NEXT_RESOLVER, 256)
        .storeRef(beginCell().storeUint(TAG_NEXT_RESOLVER, 16).storeAddress(to).endCell())
        .endCell();

    it('rejects delegation from anyone but the domain owner', async () => {
        const r = await s.bc.sendMessage(internal({
            from: alice.address, to: MAINNET_FOUNDATION_ITEM.address,
            value: GRAM('0.1'), body: delegateBody(s.resolver),
        }));
        expect(exitOf(r, MAINNET_FOUNDATION_ITEM.address)).toBe(411);
        // and nothing was delegated
        const after = await ask(MAINNET_FOUNDATION_ITEM.address, Buffer.from('\0sub\0', 'latin1'));
        expect(record(after.data).tag).toBe(0);
    });

    it('resolves an emoji name from the MAINNET ROOT into our resolver', async () => {
        const nameHash = await register(alice, '❤️❤️❤️', 3);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });

        // One message from the domain owner. This is the entire integration.
        const r = await s.bc.sendMessage(internal({
            from: itemOwner(), to: MAINNET_FOUNDATION_ITEM.address,
            value: GRAM('0.05'), body: delegateBody(s.resolver),
        }));
        expect(exitOf(r, MAINNET_FOUNDATION_ITEM.address)).toBe(0);

        // Now walk it: mainnet root -> mainnet .ton collection -> mainnet domain
        // item -> our resolver -> alice's wallet.
        const res = await resolve(client, MAINNET_ROOT.address.toString(), '❤️❤️❤️.foundation.ton');
        expect(res.ok, `${res.reason}\n${JSON.stringify(res.hops, null, 2)}`).toBe(true);
        expect(res.address!.toString()).toBe(alice.address.toString());

        expect(res.hops).toHaveLength(4);
        expect(res.hops[0].resolver).toBe(MAINNET_ROOT.address.toString());
        expect(res.hops[1].resolver).toBe(MAINNET_TON_COLLECTION.address.toString());
        expect(res.hops[2].resolver).toBe(MAINNET_FOUNDATION_ITEM.address.toString());
        expect(res.hops[3].resolver).toBe(s.resolver.toString());
        // our resolver is handed the bare label, no separator
        expect(Buffer.from(res.hops[3].query, 'hex').toString('utf8')).toBe('❤️❤️❤️\0');
    });

    it('an unset name returns not-found through the production chain', async () => {
        await s.bc.sendMessage(internal({
            from: itemOwner(), to: MAINNET_FOUNDATION_ITEM.address,
            value: GRAM('0.05'), body: delegateBody(s.resolver),
        }));
        const res = await resolve(client, MAINNET_ROOT.address.toString(), '🚀🌙.foundation.ton');
        expect(res.ok).toBe(false);
        expect(res.hops).toHaveLength(4);
        expect(res.hops[3].resolvedBits).toBe(0);
    });
});

// ===========================================================================
// 5. THE PRODUCTION CUTOVER SHAPE — DELEGATING TO THE **COLLECTION**
// ===========================================================================
//
// Section 4 delegates to `s.resolver`. That is not the shape we are going to
// send. R12 moved records onto each name's own item and made the COLLECTION the
// router, so the parent must name the collection — and every test above proves a
// wiring the launch will not use.
//
// docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md §P1 calls this "the one wiring whose failure
// takes the ENTIRE zone dark — every name at once, with no on-chain symptom on our
// side". It is a migration of a live surface: `🧪🧪.emojiverse.ton` resolves today
// through the legacy resolver in three wallets, and the moment the parent moves,
// that stops unless the name has first been minted under the collection.
//
// So this section rehearses the real message, against real `.ton` bytecode:
// the five-hop walk, the regression when the name is NOT minted first, the
// "hops complete but answer nothing" case, and the rollback.
describe('the cutover: a production .ton domain delegating to the COLLECTION', () => {
    const itemOwner = () => Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9');

    const delegateBody = (to: Address) => beginCell()
        .storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
        .storeUint(CAT_NEXT_RESOLVER, 256)
        .storeRef(beginCell().storeUint(TAG_NEXT_RESOLVER, 16).storeAddress(to).endCell())
        .endCell();

    /** The cutover message itself. Sent by the domain owner, ~0.05 GRAM. */
    const cutover = async (to: Address) => {
        const r = await s.bc.sendMessage(internal({
            from: itemOwner(), to: MAINNET_FOUNDATION_ITEM.address,
            value: GRAM('0.05'), body: delegateBody(to),
        }));
        expect(exitOf(r, MAINNET_FOUNDATION_ITEM.address)).toBe(0);
    };

    it('the parent then names the collection, at tag 0xba93', async () => {
        await cutover(s.collection);
        // The pre-flight step 5 read: the parent's own self-probe. This is the
        // value the operator records verbatim as the rollback token.
        const probe = await ask(MAINNET_FOUNDATION_ITEM.address,
                                Buffer.from([0]), CAT_NEXT_RESOLVER);
        const rec = record(probe.data);
        expect(rec.tag).toBe(TAG_NEXT_RESOLVER);
        expect(rec.address!.toString()).toBe(s.collection.toString());
    });

    it('resolves a minted name in FIVE hops: root -> .ton -> parent -> collection -> item',
       async () => {
        const nameHash = await register(alice, '❤️❤️❤️', 3);
        // R12: the record lives on the NAME'S OWN ITEM, not on a shared resolver.
        await alice.send({ to: s.itemAddr(nameHash), value: GRAM('0.1'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET,
                                      record: walletRecordCell(alice.address) }) });
        await cutover(s.collection);

        const res = await resolve(client, MAINNET_ROOT.address.toString(), '❤️❤️❤️.foundation.ton');
        expect(res.ok, `${res.reason}\n${JSON.stringify(res.hops, null, 2)}`).toBe(true);
        expect(res.address!.toString()).toBe(alice.address.toString());

        // FIVE, not four. The collection is a new intermediate; playbook step 7
        // says a walk that still terminates in four has not re-pointed.
        expect(res.hops).toHaveLength(5);
        expect(res.hops[0].resolver).toBe(MAINNET_ROOT.address.toString());
        expect(res.hops[1].resolver).toBe(MAINNET_TON_COLLECTION.address.toString());
        expect(res.hops[2].resolver).toBe(MAINNET_FOUNDATION_ITEM.address.toString());
        expect(res.hops[3].resolver).toBe(s.collection.toString());
        expect(res.hops[4].resolver).toBe(s.itemAddr(nameHash).toString());
        // the collection is handed the bare label — the item consumed the separator
        expect(Buffer.from(res.hops[3].query, 'hex').toString('utf8')).toBe('❤️❤️❤️\0');
    });

    it('THE REGRESSION: a name not minted under the collection goes dark', async () => {
        // Exactly the playbook's warning. The collection derives the item address
        // from sha256(label) and delegates to it WHETHER OR NOT that item exists,
        // so an unminted name resolves one hop further and then dies at a
        // non-active account — the durov.t.me failure in mainnet-dns-walk-trace.txt.
        // To a wallet this is indistinguishable from "the name is gone".
        await cutover(s.collection);
        const res = await resolve(client, MAINNET_ROOT.address.toString(), '🚀🌙.foundation.ton');
        expect(res.ok).toBe(false);
        // it got PAST the collection — that is what makes this silent
        expect(res.hops.length).toBeGreaterThanOrEqual(4);
        expect(res.hops[3].resolver).toBe(s.collection.toString());
    });

    it('a MINTED name with no wallet record completes every hop and answers nothing',
       async () => {
        // The other half of the same trap, and the reason admin-op.ts grew
        // `set-wallet-record`. Every hop succeeds, the walk terminates cleanly,
        // and the holder still cannot be paid.
        //
        // MEASURED, and worse than assumed: the final hop answers
        // resolvedBits = 8 — FULLY CONSUMED, i.e. "yes, I am authoritative for
        // this name" — and returns no record at all. It does NOT answer 0. So a
        // health check that reads resolvedBits calls this green; only the absent
        // record cell separates "resolves to a wallet" from "resolves to
        // nothing", and nothing that counts hops can tell them apart.
        const nameHash = await register(alice, '❤️❤️❤️', 3);
        await cutover(s.collection);
        const res = await resolve(client, MAINNET_ROOT.address.toString(), '❤️❤️❤️.foundation.ton');
        expect(res.hops).toHaveLength(5);
        expect(res.hops[4].resolver).toBe(s.itemAddr(nameHash).toString());
        expect(res.hops[4].resolvedBits).toBe(8);          // fully consumed...
        expect(res.hops[4].record).toBe('none');           // ...and empty
        expect(res.ok).toBe(false);
        expect(res.address).toBeNull();
    });

    it('ROLLBACK: re-pointing at the previous value restores the old behaviour',
       async () => {
        // Playbook step 5's promise, asserted rather than assumed: one message,
        // one hop, no state to unwind. The legacy resolver's own records dict is
        // untouched by anything the cutover does.
        const nameHash = await register(alice, '❤️❤️❤️', 3);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                                  record: walletRecordCell(alice.address) }) });

        await cutover(s.collection);
        const broken = await resolve(client, MAINNET_ROOT.address.toString(), '❤️❤️❤️.foundation.ton');
        expect(broken.ok).toBe(false);            // no record on the item

        await cutover(s.resolver);                // <- the rollback
        const fixed = await resolve(client, MAINNET_ROOT.address.toString(), '❤️❤️❤️.foundation.ton');
        expect(fixed.ok, `${fixed.reason}`).toBe(true);
        expect(fixed.address!.toString()).toBe(alice.address.toString());
        expect(fixed.hops).toHaveLength(4);       // back to the four-hop shape
    });
});
