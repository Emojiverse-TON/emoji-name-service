// tests/_sec/resolver_core.spec.ts
// ===========================================================================
// LENS: THE .emoji RESOLVER ITSELF, FROM A CLIENT'S POINT OF VIEW.
//
// The question this file asks is only ever "what does a wallet see?" — not
// "is the internal state tidy". Three things are established:
//
//   R-1 (reproduced)  A renewal issued in the last seconds of the 90-day grace
//                     window lands on the resolver AFTER the boundary, because
//                     the registrar's `nowTime` and the resolver's
//                     `blockchain.now()` are two different blocks. R8-2 then
//                     DELETES the entry — for a name the registrar has just
//                     extended by a year. The name goes dark, the holder gets
//                     404 (not 403), and their records are gone for good.
//                     Nothing in the system notices or heals it automatically.
//
//   R-2 (reproduced)  R8-5 prepends a \0 to the first query unconditionally.
//                     The launch chain `<name>.emojiverse.ton` was sized with
//                     exactly one byte of margin against TEP-81's 127-byte cap
//                     (docs/TON_OUTREACH_BRIEF.md: "Our 111 + .emojiverse.ton
//                     = 126. One byte of margin"). The prepend spends it. A
//                     name at the registrar's own advertised MAX_NAME_BYTES
//                     (111) now produces a 128-byte query that CANNOT BE
//                     ENCODED AS A CELL AT ALL, so the walk never starts.
//                     MyTonWallet guards this exact case; our client does not.
//
//   RULED OUT         A 3-seed randomised walk over register / setRecord /
//                     transfer / renew / resync / re-register-for-someone-else
//                     and clock jumps, asserting after EVERY step that the
//                     resolver never answers with a record while the NFT
//                     belongs to someone else, and never answers outside its
//                     own term.
// ===========================================================================

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { deployStack, GRAM, Stack, exitOf } from '../_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody, renewV2Body,
} from '../../wrappers/EmojiRegistrarV4';
import {
    setRecordBody, walletRecordCell, CATEGORY_WALLET,
} from '../../wrappers/EmojiResolverV2';
import { transferBody, resyncOwnerBody , announceMinterBody } from '../../wrappers/EmojiNft';
import { resolve, toInternalName } from '../../wrappers/tonDnsClient';
import { normalizeEmojiName } from '../../wrappers/normalization';

const GRACE = 7776000;          // 90 days — identical in registrar, item, resolver
const YEAR = 31536000;
const OP_UPDATE_EXPIRY = 0x9f81b3d2;

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let mallory: SandboxContract<TreasuryContract>;
let players: SandboxContract<TreasuryContract>[];

// ---- client-side view helpers -------------------------------------------

async function askAt(st: Stack, bytes: Buffer, category: bigint = CATEGORY_WALLET) {
    const r = await st.bc.runGetMethod(st.resolver, 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(bytes).endCell() } as any,
        { type: 'int', value: category } as any,
    ]);
    if (r.exitCode !== 0) return { bits: -1, addr: null as Address | null, exit: r.exitCode };
    const bits = Number((r.stack[0] as any).value);
    const e: any = r.stack[1];
    const c: Cell | null = e?.type === 'cell' ? e.cell : null;
    let addr: Address | null = null;
    if (c && c.bits.length >= 16) {
        const p = c.beginParse();
        if (p.loadUint(16) === 0x9fd3) addr = p.loadAddress();
    }
    return { bits, addr, exit: 0 };
}
const ask = (b: Buffer, cat?: bigint) => askAt(s, b, cat);
/** exactly the shape a TON DNS parent hands down: "<label>\0" */
const q = (label: string) => Buffer.concat([Buffer.from(label, 'utf8'), Buffer.from([0])]);

async function resOwnerAt(st: Stack, h: bigint) {
    const r = await st.bc.runGetMethod(st.resolver, 'name_owner', [{ type: 'int', value: h } as any]);
    return r.stackReader.readAddressOpt();
}
async function resTermAt(st: Stack, h: bigint) {
    const r = await st.bc.runGetMethod(st.resolver, 'name_term', [{ type: 'int', value: h } as any]);
    return { expiresAt: r.stackReader.readNumber(), resolvable: r.stackReader.readBoolean() };
}
const resOwner = (h: bigint) => resOwnerAt(s, h);
const resTerm = (h: bigint) => resTermAt(s, h);

async function num(st: Stack, a: Address, m: string, args: bigint[] = []) {
    const r = await st.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: v }) as any));
    return r.stackReader.readBigNumber();
}
async function regOwnerAt(st: Stack, h: bigint) {
    const r = await st.bc.runGetMethod(st.registrar, 'ownerOf', [{ type: 'int', value: h } as any]);
    return r.stackReader.readAddressOpt();
}
async function itemOwnerAt(st: Stack, h: bigint): Promise<Address | null> {
    try {
        const r = await st.bc.runGetMethod(st.itemAddr(h), 'get_nft_data', []);
        const sr = r.stackReader;
        sr.readBoolean(); sr.readBigNumber(); sr.readAddress();
        return sr.readAddressOpt();
    } catch { return null; }
}

let saltSeq = 0n;
async function registerAt(st: Stack, who: SandboxContract<TreasuryContract>, name: string,
                          count: number, opts: { owner?: Address; years?: number; salt?: bigint } = {}) {
    const nameHash = regNameHash(name);
    const salt = opts.salt ?? (0x3000n + (saltSeq++));
    const content = uriSuffixCell(name);
    await who.send({ to: st.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, who.address)) });
    st.bc.now! += 120;
    const res = await who.send({ to: st.registrar, value: GRAM('400'),
        body: revealBody({ nameHash, salt, emojiCount: count, numYears: opts.years ?? 1,
            newOwner: opts.owner ?? who.address, name, content,
            signature: signAttestationV2(nameHash, count, content, st.signer.secretKey, 4102444800, st.registrar, who.address) }) });
    return { nameHash, res, exit: exitOf(res, st.registrar) };
}

async function wireUp(st: Stack) {
    await st.admin.send({ to: st.registrar, value: GRAM('0.2'), body: setNftCollectionBody(st.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await st.admin.send({ to: st.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await st.admin.send({ to: st.registrar, value: GRAM('0.2'), body: addResolverBody(st.resolver) });
}

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    mallory = await s.bc.treasury('mallory');
    players = [alice, mallory,
        await s.bc.treasury('p2'), await s.bc.treasury('p3')];
    await wireUp(s);
});

// ===========================================================================
// R-1. A RENEWAL AT THE EDGE OF GRACE DELETES A NAME THE REGISTRAR JUST EXTENDED
// ===========================================================================
//
// emoji_resolver_v2.tolk, UpdateNameExpiry:
//
//     if (!e.isResolvable()) { storage.names.delete(msg.labelHash); ... return; }
//
// `isResolvable()` reads `blockchain.now()` — the block time of the RESOLVER's
// transaction. The registrar's `assert(nowTime < rec.expiresAt + GRACE)` reads
// the block time of the REGISTRAR's transaction. Those are two different blocks;
// on TON the gap is seconds under normal conditions and longer under load. Any
// renewal accepted inside the last few seconds of a name's grace window is
// therefore applied by the resolver AFTER the boundary, and R8-2's drop fires on
// a name the registrar has just extended by a whole year.
//
// The R8-2 comment justifies dropping over repairing with "there is no owner
// value this handler could substitute that it has any right to trust, since the
// message carries none". That reasoning holds for a genuinely dead name. It does
// not hold here: the name is alive, the owner is unchanged, and the drop throws
// away the holder's records and their write access.
const NAME = '\u{1F3A8}\u{1F3AD}';   // 🎨🎭
const updateExpiryBody = (labelHash: bigint, newExpiresAt: number) =>
    beginCell().storeUint(OP_UPDATE_EXPIRY, 32).storeUint(0, 64)
        .storeUint(labelHash, 256).storeUint(newExpiresAt, 32).endCell();

describe('R-1 · a renewal at the grace edge takes a LIVE name off the air', () => {
    /** register 🎨🎭 to alice and point it at her wallet. */
    async function setup(st: Stack) {
        const { nameHash, exit } = await registerAt(st, alice, NAME, 2, { salt: 0xace1n });
        expect(exit).toBe(0);
        await alice.send({ to: st.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        const term = (await resTermAt(st, nameHash)).expiresAt;
        expect((await askAt(st, q(NAME))).addr!.toString()).toBe(alice.address.toString());
        return { nameHash, term };
    }

    /**
     * ONE ordinary renewal message, delivered the way TON delivers it: the
     * registrar's transaction in one block, the resolver's in a later one.
     * `sendMessageIter` yields the tree transaction by transaction, so the clock
     * moves between them exactly as it does on chain. `lagSeconds` is the only
     * knob; nothing else about the flow is synthetic.
     */
    async function renewWithDeliveryLag(nameHash: bigint, term: number, lagSeconds: number) {
        s.bc.now = term + GRACE - 1;                        // last renewable second
        const iter = await s.bc.sendMessageIter(internal({
            from: mallory.address, to: s.registrar, value: GRAM('60'),   // renewal is PERMISSIONLESS
            body: renewV2Body({ nameHash, numYears: 1 }),
        }));
        const seen: { to: string; exit: number | undefined; at: number }[] = [];
        for await (const tx of iter) {
            const dest = (tx.inMessage?.info as any)?.dest?.toString();
            seen.push({ to: dest, exit: (tx.description as any)?.computePhase?.exitCode, at: s.bc.now! });
            if (dest === s.registrar.toString()) s.bc.now = term + GRACE - 1 + lagSeconds;
        }
        return seen;
    }

    it('the registrar accepts a renewal at expiry+GRACE-1 and emits exactly one UpdateNameExpiry', async () => {
        const { nameHash, term } = await setup(s);

        s.bc.now = term + GRACE - 1;
        const res = await mallory.send({ to: s.registrar, value: GRAM('60'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        expect(exitOf(res, s.registrar), 'the registrar still considers this renewable').toBe(0);

        const toResolver = res.transactions
            .flatMap((t: any) => [...t.outMessages.values()])
            .filter((m: any) => m.info?.dest?.toString() === s.resolver.toString());
        expect(toResolver.length).toBe(1);
        expect(((toResolver[0] as any).body as Cell).equals(updateExpiryBody(nameHash, term + YEAR))).toBe(true);
        // with zero delivery lag it behaves perfectly
        expect((await resTermAt(s, nameHash)).expiresAt).toBe(term + YEAR);
        expect((await askAt(s, q(NAME))).addr!.toString()).toBe(alice.address.toString());
    });

    it('THE BUG: five seconds of ordinary delivery lag deletes the name', async () => {
        const { nameHash, term } = await setup(s);
        const seen = await renewWithDeliveryLag(nameHash, term, 5);

        const regTx = seen.find(t => t.to === s.registrar.toString())!;
        const resTx = seen.find(t => t.to === s.resolver.toString())!;
        expect(regTx.exit, 'the registrar accepted the renewal').toBe(0);
        expect(resTx.exit, 'the resolver accepted the push too — silently').toBe(0);
        expect(resTx.at - (term + GRACE), 'the resolver ran 5s past the grace boundary').toBe(4);

        // THE REGISTRY says alice owns 🎨🎭 for another year...
        expect((await regOwnerAt(s, nameHash))!.toString()).toBe(alice.address.toString());
        expect(await num(s, s.registrar, 'expiryOf', [nameHash])).toBe(BigInt(term + YEAR));
        expect(await num(s, s.registrar, 'isAvailable', [nameHash])).toBe(0n);
        expect((await itemOwnerAt(s, nameHash))!.toString()).toBe(alice.address.toString());

        // ...THE RESOLVER has thrown the whole entry away.
        expect(await resOwner(nameHash), 'entry deleted').toBeNull();
        expect(await resTerm(nameHash)).toEqual({ expiresAt: 0, resolvable: false });

        // a wallet, well inside the renewed term, is told the name does not exist
        s.bc.now = term + GRACE + 86400;
        const seenAns = await ask(q(NAME));
        expect(seenAns.bits, 'resolved_bits = 0 means LOOKUP FAILED to every client').toBe(0);
        expect(seenAns.addr).toBeNull();
    });

    it('and the holder cannot repair it — 404, not 403', async () => {
        const { nameHash, term } = await setup(s);
        await renewWithDeliveryLag(nameHash, term, 5);
        s.bc.now = term + GRACE + 3600;

        const r = await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        // 404 name-unknown: the resolver has no record of a name alice demonstrably owns
        expect(exitOf(r, s.resolver)).toBe(404);
        expect((await ask(q(NAME))).bits).toBe(0);
    });

    it('recovery needs a second, paid, permissionless message — and the records do not come back', async () => {
        const { nameHash, term } = await setup(s);
        await renewWithDeliveryLag(nameHash, term, 5);
        s.bc.now = term + GRACE + 3600;
        expect((await ask(q(NAME))).bits).toBe(0);

        // ResyncOwner is the only backfill primitive, and nothing fires it
        // automatically — the holder has to know this happened.
        await mallory.send({ to: s.itemAddr(nameHash), value: GRAM('0.3'), body: resyncOwnerBody() });
        expect((await resOwner(nameHash))!.toString()).toBe(alice.address.toString());
        const healed = await ask(q(NAME));
        expect(healed.bits, 'name is known again').toBeGreaterThan(0);
        expect(healed.addr, 'but the wallet record is gone for good').toBeNull();
    });

    it('control: the SAME renewal with zero lag is completely fine — latency is the whole mechanism', async () => {
        const { nameHash, term } = await setup(s);
        await renewWithDeliveryLag(nameHash, term, 0);
        expect((await resTerm(nameHash)).expiresAt).toBe(term + YEAR);
        s.bc.now = term + GRACE + 86400;
        expect((await ask(q(NAME))).addr!.toString(),
            'renewed in time, still answering — as it should').toBe(alice.address.toString());
    });

    it('the same renewal one day before the boundary is unaffected by any lag', async () => {
        const { nameHash, term } = await setup(s);
        s.bc.now = term + GRACE - 86400;
        const iter = await s.bc.sendMessageIter(internal({
            from: mallory.address, to: s.registrar, value: GRAM('60'),
            body: renewV2Body({ nameHash, numYears: 1 }),
        }));
        for await (const tx of iter) {
            if ((tx.inMessage?.info as any)?.dest?.toString() === s.registrar.toString()) {
                s.bc.now = term + GRACE - 86400 + 5;
            }
        }
        expect((await resTerm(nameHash)).expiresAt).toBe(term + YEAR);
        expect((await resOwner(nameHash))!.toString()).toBe(alice.address.toString());
    });
});

// ===========================================================================
// R-2. THE LONGEST NAMES THE REGISTRAR SELLS CANNOT BE QUERIED AT ALL
// ===========================================================================
//
// wrappers/tonDnsClient.ts, resolve():
//     let query = Buffer.concat([Buffer.from([0]), toInternalName(fqdn)]);
//
// unconditional. MyTonWallet, which R8-5 cites as the precedent, is not:
//     if (rawDomain.length < 126) rawDomain = `\0${rawDomain}`;
//
// The guard exists because the whole internal name has to fit in ONE cell —
// 1023 bits, 127 whole bytes. The launch chain was sized against that with one
// byte to spare, and R8-5 spends it.
describe('R-2 · R8-5 prepends a byte the launch chain does not have', () => {
    const ZWJ = '‍';
    const ENG = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
    const SCT = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}';
    const WLS = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}';
    const FAM3 = '\u{1F468}' + ZWJ + '\u{1F469}' + ZWJ + '\u{1F467}';
    // 28 + 28 + 28 + 18 + 3 + 3 + 3 = 111 bytes, 7 emoji — the exact cap
    const MAXNAME = ENG + SCT + WLS + FAM3 + '⌚⌚⌚';
    const NEARMAX = ENG + SCT + WLS + FAM3 + '⌚⌚';   // 108 bytes, 6 emoji

    it('a 111-byte name is exactly what maxNameBytes() advertises, and it registers', async () => {
        expect(Number(await num(s, s.registrar, 'maxNameBytes'))).toBe(111);
        const n: any = normalizeEmojiName(MAXNAME);
        expect(n.ok).toBe(true);
        expect(Buffer.from(n.canonical, 'utf8').length).toBe(111);
        expect(n.emojiCount).toBe(7);

        const { nameHash, exit } = await registerAt(s, alice, n.canonical, n.emojiCount, { salt: 0xf00dn });
        expect(exit, 'the registrar sells it at full price').toBe(0);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        // the resolver itself is perfectly happy with it
        const direct = await ask(q(n.canonical));
        expect(direct.bits).toBe(112 * 8);
        expect(direct.addr!.toString()).toBe(alice.address.toString());
    }, 60000);

    it('THE BUG: under the launch parent the R8-5 query is 128 bytes and cannot be built', () => {
        const n: any = normalizeEmojiName(MAXNAME);
        const internalName = toInternalName(`${n.canonical}.emojiverse.ton`);
        expect(internalName.length, 'TEP-81 cap is 127 bytes — this is exactly it').toBe(127);
        // without the prepend it fits, with one bit to spare
        expect(() => beginCell().storeBuffer(internalName).endCell()).not.toThrow();

        const r8Query = Buffer.concat([Buffer.from([0]), internalName]);
        expect(r8Query.length).toBe(128);
        expect(() => beginCell().storeBuffer(r8Query).endCell())
            .toThrowError(/Bits overflow: 1024 > 1023/);
    });

    it('so resolve() cannot even ask hop 0 — the walk never starts', async () => {
        const n: any = normalizeEmojiName(MAXNAME);
        await registerAt(s, alice, n.canonical, n.emojiCount, { salt: 0xf00en });
        const { nameHash } = { nameHash: regNameHash(n.canonical) };
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });

        // a faithful GetMethod: serialise the query into a cell, run dnsresolve
        const call = async (address: string, _m: string,
                            args: { subdomain: Buffer; category: bigint }) => {
            const cell = beginCell().storeBuffer(args.subdomain).endCell();  // throws at 128B
            const r = await s.bc.runGetMethod(Address.parse(address), 'dnsresolve', [
                { type: 'slice', cell } as any, { type: 'int', value: args.category } as any]);
            if (r.exitCode !== 0) throw new Error(`exit_code ${r.exitCode}`);
            const e: any = r.stack[1];
            return { bits: Number((r.stack[0] as any).value), data: e?.type === 'cell' ? e.cell : null };
        };

        const out = await resolve(call, s.resolver.toString(), `${n.canonical}.emojiverse.ton`);
        expect(out.ok).toBe(false);
        expect(out.reason).toMatch(/Bits overflow/);
        expect(out.hops[0].resolvedBits, 'hop 0 never happened').toBe(-1);

        // one emoji shorter and the identical walk is fine
        const m: any = normalizeEmojiName(NEARMAX);
        expect(Buffer.from(m.canonical, 'utf8').length).toBe(108);
        expect(toInternalName(`${m.canonical}.emojiverse.ton`).length + 1).toBeLessThanOrEqual(127);
    }, 60000);
});

// ===========================================================================
// RULED OUT — the property that actually matters, hammered
// ===========================================================================
describe('ruled out · the resolver never speaks for the wrong owner', () => {
    const NAMES = ['\u{1F680}\u{1F319}', '\u{1F525}\u{1F40D}', '\u{1F30A}\u{1F40B}'];

    for (const seed0 of [0x1234567, 0x7654321, 0x0BADC0D]) {
        it(`randomised walk, seed 0x${seed0.toString(16)}`, async () => {
            const names = NAMES.map(n => ({ name: n, h: regNameHash(n) }));
            const violations: string[] = [];
            let seed = seed0;
            const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };

            async function checkAll(after: string) {
                for (const nm of names) {
                    const r = await ask(q(nm.name));
                    const ro = await resOwner(nm.h);
                    const io = await itemOwnerAt(s, nm.h);
                    const rt = await resTerm(nm.h);
                    if (r.addr && ro && io && !ro.equals(io)) {
                        violations.push(`[${after}] ${nm.name}: answers ${r.addr} but NFT belongs to ${io}`);
                    }
                    if (r.bits > 0 && !rt.resolvable) {
                        violations.push(`[${after}] ${nm.name}: answered outside its own term`);
                    }
                }
            }

            for (let i = 0; i < 60; i++) {
                const nm = names[rnd(names.length)];
                const who = players[rnd(players.length)];
                const other = players[rnd(players.length)];
                const act = rnd(9);
                let label = '';
                try {
                    if (act === 0) { label = 'register'; await registerAt(s, who, nm.name, 2, { owner: who.address }); }
                    else if (act === 1) {
                        label = 'setRecord';
                        await who.send({ to: s.resolver, value: GRAM('0.1'),
                            body: setRecordBody({ labelHash: nm.h, category: CATEGORY_WALLET,
                                record: walletRecordCell(who.address) }) });
                    } else if (act === 2) {
                        label = 'transfer';
                        await who.send({ to: s.itemAddr(nm.h), value: GRAM('0.6'),
                            body: transferBody({ newOwner: other.address }) });
                    } else if (act === 3) {
                        label = 'renew';
                        await who.send({ to: s.registrar, value: GRAM('60'),
                            body: renewV2Body({ nameHash: nm.h, numYears: 1 }) });
                    } else if (act === 4) {
                        label = 'resync';
                        await who.send({ to: s.itemAddr(nm.h), value: GRAM('0.3'), body: resyncOwnerBody() });
                    } else if (act === 5) { label = 'clock+45d'; s.bc.now! += 45 * 86400; }
                    else if (act === 6) { label = 'clock+1y'; s.bc.now! += YEAR; }
                    else if (act === 7) { label = 'clock+grace'; s.bc.now! += GRACE + 1; }
                    else { label = 'registerFOR'; await registerAt(s, who, nm.name, 2, { owner: other.address }); }
                } catch (e: any) { label += ' (threw)'; }
                await checkAll(`${i}:${label}`);
                if (violations.length) break;
            }
            expect(violations, violations.join('\n')).toEqual([]);
        }, 300000);
    }

    it('a sale never leaves the seller reachable, even when the seller re-buys later', async () => {
        // the record-preservation branch in SyncNameOwner keys on the RESOLVER's
        // stored owner, so the only way records survive a rebind is if the new
        // owner IS the old one. Confirm no third party can steer that.
        const N = '\u{1F30A}\u{1F40B}';
        const h = regNameHash(N);
        const { exit } = await registerAt(s, mallory, N, 2, { salt: 0xbe11n });
        expect(exit).toBe(0);
        await mallory.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET,
                record: walletRecordCell(mallory.address) }) });
        expect((await ask(q(N))).addr!.toString()).toBe(mallory.address.toString());

        s.bc.now! += YEAR + GRACE + 10;                       // let it die
        expect((await ask(q(N))).bits).toBe(0);

        // mallory re-registers it FOR alice, hoping his record rides along
        expect((await registerAt(s, mallory, N, 2, { owner: alice.address, salt: 0xbe12n })).exit).toBe(0);
        expect((await resOwner(h))!.toString()).toBe(alice.address.toString());
        expect((await ask(q(N))).addr, 'the rebind wiped mallory\'s record').toBeNull();
    }, 60000);

    it('the per-name category cap survives a permissionless resync (no unbounded growth)', async () => {
        const N = '\u{1F525}\u{1F40D}';
        const h = regNameHash(N);
        expect((await registerAt(s, alice, N, 2, { salt: 0xcafen })).exit).toBe(0);
        for (let i = 0; i < 8; i++) {
            const r = await alice.send({ to: s.resolver, value: GRAM('0.1'),
                body: setRecordBody({ labelHash: h, category: BigInt(700 + i), record: walletRecordCell(alice.address) }) });
            expect(exitOf(r, s.resolver)).toBe(0);
        }
        await mallory.send({ to: s.itemAddr(h), value: GRAM('0.3'), body: resyncOwnerBody() });
        const over = await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: h, category: 9999n, record: walletRecordCell(alice.address) }) });
        expect(exitOf(over, s.resolver), 'recordCount was not reset by the resync').toBe(407);
    }, 60000);

    it('the label parser folds nothing but a single leading self-reference byte', async () => {
        const N = '\u{1F680}\u{1F319}';
        expect((await registerAt(s, alice, N, 2, { salt: 0xd0d0n })).exit).toBe(0);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: regNameHash(N), category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        const L = Buffer.from(N, 'utf8'), Z = Buffer.from([0]);
        const answers = async (b: Buffer) => (await ask(b)).addr !== null;
        expect(await answers(Buffer.concat([L, Z]))).toBe(true);
        expect(await answers(Buffer.concat([Z, L, Z]))).toBe(true);
        // and nothing else reaches the entry
        for (const b of [Buffer.concat([Z, Z, L, Z]), L, Buffer.concat([L, Z, Z]),
                         Buffer.concat([Z, Z]), Buffer.concat([L, Z, Buffer.from('x'), Z]),
                         Buffer.concat([Buffer.from('x'), Z, L, Z])]) {
            expect(await answers(b)).toBe(false);
        }
    }, 60000);
});
