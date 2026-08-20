// R7RootAgnostic.spec.ts — R7-21. The invariant the `.emoji` play depends on.
//
// WHY THIS FILE IS THE MOST COMMERCIALLY LOAD-BEARING TEST IN THE REPO
// -------------------------------------------------------------------
// `docs/ROOT_STRATEGY.md` commits the project to two roots served by ONE
// resolver:
//
//     emojiverse.ton  --dns_next_resolver-->  ┐
//                                             ├--> EmojiResolverV2 --> 🌈✨
//     config #4 root (.emoji)  ------------->  ┘
//
// and it makes a specific, falsifiable promise: *"The architecture cost of
// pursuing `.emoji` later is zero."* That promise is what lets the project launch
// on a permissionless `.ton` subdomain today and lobby for a native `.emoji` TLD
// afterwards WITHOUT a migration, a second registration, or a redeploy.
//
// The promise rests entirely on the resolver being ROOT-AGNOSTIC: its answer must
// be a function of the LABEL ALONE, never of which parent delegated to it.
//
// Until this file existed, that invariant was verified by:
//   1. a sentence in a doc asserting "verified: zero occurrences" of any parent
//      name in the resolver source — a grep, which cannot see a behavioural
//      dependency, and
//   2. scripts/dual-root-verify.ts, which could not run at all: it wants a
//      scripts/localnet-state.json nobody has, and reads build/*.compiled.json,
//      a format build.mjs does not emit.
//
// So the single technical claim underpinning the commercial strategy was
// unenforced. If someone ever introduces a parent dependency, the launch root
// keeps working, every other test stays green, and the `.emoji` option dies
// silently — discovered years later, in a governance conversation, with no way
// back short of a redeploy that moves every name.
//
// This suite makes that failure loud, on every commit.
//
// WHAT IT PROVES, AND THE MECHANISM IT FOUND
// ------------------------------------------
// One name, registered ONCE, resolves to the SAME ADDRESS through:
//   · a `.ton`-style domain item that delegates a self-referenced child
//   · a NATIVE TLD root that consumes its own label and delegates the rest
//   · a chain of BOTH stacked, as the real `.ton` path actually looks
//   · several unrelated parents invented after the name was registered
//
// Writing it corrected my own assumption about HOW that works. I expected every
// parent to hand the resolver identical bytes. They do not:
//
//     domain-item path -> resolver receives  "🌈✨\0"
//     native-root path -> resolver receives  "\0🌈✨\0"
//
// Root-agnosticism is therefore NOT achieved by all parents producing the same
// query. It is achieved because the resolver ACCEPTS BOTH SHAPES and normalises
// them to the same label — the leading-\0 skip in emoji_resolver_v2.tolk's
// dnsresolve.
//
// That makes the skip load-bearing for the entire `.emoji` strategy rather than a
// politeness toward sloppy clients. Delete it and `.emojiverse.ton` keeps working
// while a native `.emoji` root silently stops — the exact asymmetric, invisible
// failure this file exists to prevent. There is a dedicated test for it below.
import { describe, it, expect } from 'vitest';
import { Address, Cell, beginCell, contractAddress } from '@ton/core';
import { internal } from '@ton/sandbox';
import { readFileSync } from 'node:fs';
import { deployStack, GRAM, exitOf, Stack, RES_CODE, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody,
} from '../wrappers/EmojiRegistrarV4';
import { setRecordBody, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import { announceMinterBody } from '../wrappers/EmojiNft';
import { resolve as dnsResolve, toInternalName, formatTrace } from '../wrappers/tonDnsClient';

const PARENT_CODE = () => Cell.fromBase64(readFileSync('build/dns_parent.boc.b64', 'utf-8'));

const DNS_SMC_ADDRESS = 0x9fd3;
const DNS_NEXT_RESOLVER = 0xba93;

/** TEP-81 internal form: labels reversed, each \0-terminated. */
const internalName = (fqdn: string) =>
    Buffer.concat(fqdn.split('.').reverse().map((p) =>
        Buffer.concat([Buffer.from(p, 'utf8'), Buffer.from([0])])));

const hex = (b: Buffer) => b.toString('hex');

let s: Stack;

async function stack() {
    s = await deployStack({ fund: '300' });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
}

/** Deploy a parent/root in the given mode, pointing at our resolver. */
async function deployParent(mode: number, salt: number): Promise<Address> {
    // `admin` varies per instance so each parent gets its own address — the whole
    // point is that MANY distinct parents front the SAME resolver.
    const owner = await s.bc.treasury(`parent-${mode}-${salt}`);
    const data = beginCell().storeAddress(owner.address).storeAddress(s.resolver)
        .storeUint(mode, 8).endCell();
    const addr = contractAddress(0, { code: PARENT_CODE(), data });
    await s.bc.sendMessage(internal({
        from: owner.address, to: addr, value: GRAM('2'),
        body: beginCell().endCell(), stateInit: { code: PARENT_CODE(), data },
    }));
    return addr;
}

interface Hop { at: string; sent: Buffer; bits: number }

/** The TEP-81 client walk, returning the terminal address and the exact bytes
 *  our resolver was handed. */
async function walk(entry: Buffer, start: Address, startName: string) {
    let query = Buffer.from(entry);
    let at = start;
    let name = startName;
    const hops: Hop[] = [];
    let resolverSaw: Buffer | null = null;

    for (let i = 0; i < 8; i++) {
        const n = query.length * 8;
        const r = await s.bc.runGetMethod(at, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(query).endCell() } as any,
            { type: 'int', value: BigInt(CATEGORY_WALLET) } as any,
        ]);
        const bits = r.stackReader.readNumber();
        const data = r.stackReader.readCellOpt();
        if (at.equals(s.resolver)) resolverSaw = Buffer.from(query);
        hops.push({ at: name, sent: Buffer.from(query), bits });

        if (bits === 0) return { ok: false, hops, resolverSaw, address: null as Address | null };

        const sl = data ? data.beginParse() : null;
        const tag = sl && sl.remainingBits >= 16 ? sl.loadUint(16) : -1;

        if (bits === n) {
            if (tag !== DNS_SMC_ADDRESS) return { ok: false, hops, resolverSaw, address: null };
            return { ok: true, hops, resolverSaw, address: sl!.loadAddress() };
        }
        if (tag !== DNS_NEXT_RESOLVER || bits % 8 !== 0) {
            return { ok: false, hops, resolverSaw, address: null };
        }
        at = sl!.loadAddress();
        name = at.equals(s.resolver) ? 'RESOLVER' : 'parent';
        query = query.subarray(bits / 8);
    }
    return { ok: false, hops, resolverSaw, address: null };
}

/** Register `name` and point its wallet record at `target`. */
async function register(name: string, salt: bigint, target: Address) {
    const who = await s.bc.treasury('holder');
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    await who.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, who.address)) });
    s.bc.now! += 120;
    const r = await who.send({
        to: s.registrar, value: GRAM('60'),
        body: revealBody({
            nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: who.address, name, content,
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, who.address),
        }),
    });
    expect(exitOf(r, s.registrar), 'registration must succeed').toBe(0);
    expect(exitOf(await who.send({
        to: s.resolver, value: GRAM('0.2'),
        body: setRecordBody({
            labelHash: h, category: CATEGORY_WALLET,
            record: beginCell().storeUint(DNS_SMC_ADDRESS, 16).storeAddress(target)
                .storeUint(0, 8).endCell(),
        }),
    }), s.resolver)).toBe(0);
    return h;
}

const NAME = '\u{1F308}\u{2728}';         // 🌈✨ — the doc's canonical example
const LABEL = Buffer.concat([Buffer.from(NAME, 'utf8'), Buffer.from([0])]);

describe('R7-21 · the resolver is root-agnostic, which is what makes `.emoji` free', () => {
    it('ONE registration resolves through a .ton-style parent AND a native .emoji root', async () => {
        await stack();
        const target = await s.bc.treasury('target');
        await register(NAME, 11n, target.address);

        // Path A — the LAUNCH configuration: 🌈✨.emojiverse.ton
        // The .ton collection has already consumed "emojiverse\0", so the domain
        // item receives "\0🌈✨\0" and passes "🌈✨\0" onward.
        const tonItem = await deployParent(0, 1);
        const a = await walk(Buffer.concat([Buffer.from([0]), LABEL]), tonItem, 'emojiverse.ton item');

        // Path B — the DESTINATION: 🌈✨.emoji as a native TLD.
        // A config-#4 entry receives the full internal name "emoji\0🌈✨\0" and
        // consumes its own label, leaving the separator (mode 3 — see
        // contracts/dns_parent.tolk for why eating it breaks a chain).
        const emojiRoot = await deployParent(3, 2);
        const b = await walk(internalName(`${NAME}.emoji`), emojiRoot, '.emoji root');

        expect(a.ok, 'the .ton path must resolve').toBe(true);
        expect(b.ok, 'the native .emoji path must resolve').toBe(true);
        expect(a.resolverSaw, 'the .ton path never reached the resolver').not.toBeNull();
        expect(b.resolverSaw, 'the .emoji path never reached the resolver').not.toBeNull();

        // THE INVARIANT: the same name resolves to the same address under both
        // roots. This — not byte-equality of the query — is what
        // docs/ROOT_STRATEGY.md promises and what `.emoji` adoption needs.
        expect(b.address!.toString(),
            'the two roots resolved the SAME name to DIFFERENT addresses — the ' +
            'resolver is not root-agnostic and adopting `.emoji` would fork the namespace')
            .toBe(a.address!.toString());
        expect(a.address!.toString()).toBe(target.address.toString());

        // THE MECHANISM: the two paths deliver DIFFERENT bytes, and the resolver
        // normalises them. Asserted rather than merely tolerated, so that if a
        // future parent shape changes this, the difference is visible in the diff
        // instead of silently altering which shapes are supported.
        expect(hex(a.resolverSaw!)).toBe(hex(LABEL));                       // "🌈✨\0"
        expect(hex(b.resolverSaw!)).toBe(hex(Buffer.concat([Buffer.from([0]), LABEL])));  // "\0🌈✨\0"
        expect(hex(a.resolverSaw!)).not.toBe(hex(b.resolverSaw!));
    });

    it('the FULL real .ton chain — root, collection, domain item — lands on the same answer', async () => {
        await stack();
        const target = await s.bc.treasury('target');
        await register(NAME, 12n, target.address);

        // Model the real shape: two label-consuming hops (the ".ton" root, then
        // the .ton collection eating "emojiverse") followed by the domain item.
        // Each hop is a SEPARATE contract, so this also proves the resolver does
        // not care how DEEP the chain above it is.
        //
        // The parents use MODE 3, not mode 2. Mode 2 eats its label's trailing \0
        // and the chain dies at the third hop with resolved_bits = 0, because the
        // domain item then has no self-reference byte to consume and 0 means
        // FAILED. That is a real property of TEP-81 and it is why this test is
        // written against a chain rather than a single parent — a one-hop test
        // cannot see it.
        const chain = async (mode: number, next: Address, tag: number) => {
            const owner = await s.bc.treasury(`chain-${tag}`);
            const data = beginCell().storeAddress(owner.address).storeAddress(next)
                .storeUint(mode, 8).endCell();
            const addr = contractAddress(0, { code: PARENT_CODE(), data });
            await s.bc.sendMessage(internal({
                from: owner.address, to: addr, value: GRAM('2'),
                body: beginCell().endCell(), stateInit: { code: PARENT_CODE(), data },
            }));
            return addr;
        };
        const domainItem = await chain(0, s.resolver, 10);      // eats "\0", -> resolver
        const tonCollection = await chain(3, domainItem, 11);   // eats "emojiverse", leaves "\0"
        const tonRoot = await chain(3, tonCollection, 12);      // eats "ton", leaves "\0"

        const full = internalName(`${NAME}.emojiverse.ton`);
        const r = await walk(full, tonRoot, '.ton root');

        expect(r.ok, `the full chain must resolve; hops: ${JSON.stringify(
            r.hops.map((h) => ({ at: h.at, sent: hex(h.sent), bits: h.bits })))}`).toBe(true);
        expect(r.address!.toString()).toBe(target.address.toString());
        // three hops above us, and the resolver STILL receives just the label
        expect(hex(r.resolverSaw!)).toBe(hex(LABEL));
    });

    it('parents invented AFTER registration work with no new registration', async () => {
        // This is the commercial claim in mechanical form: adopting `.emoji`
        // later must require nothing from existing holders. A parent deployed
        // after the fact, that the name has never heard of, must just work.
        await stack();
        const target = await s.bc.treasury('target');
        await register(NAME, 13n, target.address);
        s.bc.now! += 86400 * 30;                      // a month later

        const seen = new Set<string>();
        for (let i = 0; i < 4; i++) {
            const latecomer = await deployParent(i % 2 === 0 ? 0 : 3, 20 + i);
            const entry = i % 2 === 0
                ? Buffer.concat([Buffer.from([0]), LABEL])          // domain-item style
                : internalName(`${NAME}.brandnew${i}`);             // native-TLD style
            const r = await walk(entry, latecomer, `latecomer-${i}`);
            expect(r.ok, `parent ${i} failed to resolve`).toBe(true);
            expect(r.address!.toString()).toBe(target.address.toString());
            // the query shape differs by parent style; the ANSWER must not
            seen.add(latecomer.toString());
        }
        expect(seen.size, 'the parents must be genuinely distinct contracts').toBe(4);
    });

    it('the resolver stores nothing about any parent — its state is label-keyed only', async () => {
        // The structural half of the claim, checked behaviourally rather than by
        // grep: resolving through a parent must not WRITE anything. If the
        // resolver ever cached a parent, its state would grow on resolution and
        // two different parents could diverge.
        await stack();
        const target = await s.bc.treasury('target');
        await register(NAME, 14n, target.address);

        const stateOf = async () => {
            const c = await s.bc.getContract(s.resolver);
            const st: any = (c.account?.account?.storage?.state as any)?.state;
            return st?.data ? st.data.hash().toString('hex') : 'none';
        };
        const before = await stateOf();

        for (const mode of [0, 3, 0, 3]) {
            const p = await deployParent(mode, 30 + mode);
            const entry = mode === 0
                ? Buffer.concat([Buffer.from([0]), LABEL])
                : internalName(`${NAME}.someroot`);
            expect((await walk(entry, p, 'p')).ok).toBe(true);
        }
        expect(await stateOf(), 'resolution mutated resolver state — it is caching something')
            .toBe(before);
    });

    it('a name that was never registered fails under EVERY root, identically', async () => {
        // The mirror of the invariant. If some parent could make an unregistered
        // name resolve, the namespace would depend on the route rather than the
        // registry — and `.emoji` would be a different namespace from
        // `.emojiverse.ton` rather than the same one.
        await stack();
        const ghost = '\u{1F994}\u{1F409}';
        const ghostLabel = Buffer.concat([Buffer.from(ghost, 'utf8'), Buffer.from([0])]);

        for (const mode of [0, 1, 3]) {
            const p = await deployParent(mode, 40 + mode);
            const entry = mode === 3
                ? internalName(`${ghost}.emoji`)
                : Buffer.concat([Buffer.from([0]), ghostLabel]);
            const r = await walk(entry, p, `mode-${mode}`);
            expect(r.ok, `mode ${mode} resolved a name that was never registered`).toBe(false);
            expect(r.address).toBeNull();
        }
    });

    it('THE BRIDGE: the resolver treats "<label>\\0" and "\\0<label>\\0" identically', async () => {
        // This is the mechanism that makes root-agnosticism true, isolated.
        //
        // A `.ton` domain item consumes the self-reference byte before delegating,
        // so our resolver gets a bare label. A native TLD root consumes only its
        // own label and leaves the separator, so our resolver gets a LEADING \0.
        // Both must give the same answer, and the only reason they do is the
        // leading-\0 skip inside dnsresolve.
        //
        // If that skip is ever removed: `.emojiverse.ton` keeps working, every
        // other test in the repo stays green, and a native `.emoji` root returns
        // (0, null) for every name. The `.emoji` play dies without a single red
        // test. That is precisely the failure this assertion prevents.
        await stack();
        const target = await s.bc.treasury('target');
        await register(NAME, 16n, target.address);

        const ask = async (q: Buffer) => {
            const r = await s.bc.runGetMethod(s.resolver, 'dnsresolve', [
                { type: 'slice', cell: beginCell().storeBuffer(q).endCell() } as any,
                { type: 'int', value: BigInt(CATEGORY_WALLET) } as any,
            ]);
            const bits = r.stackReader.readNumber();
            const cell = r.stackReader.readCellOpt();
            let addr: string | null = null;
            if (cell) {
                const sl = cell.beginParse();
                if (sl.remainingBits >= 16 && sl.loadUint(16) === DNS_SMC_ADDRESS) {
                    addr = sl.loadAddress().toString();
                }
            }
            return { bits, addr };
        };

        const bare = await ask(LABEL);
        const prefixed = await ask(Buffer.concat([Buffer.from([0]), LABEL]));

        expect(bare.addr, 'a bare label must resolve').toBe(target.address.toString());
        expect(prefixed.addr,
            'a \\0-prefixed label must resolve to the SAME address — without this, ' +
            'a native .emoji root cannot resolve anything while .emojiverse.ton works')
            .toBe(target.address.toString());

        // The bit counts differ by exactly the skipped separator, and each must
        // equal its own query length so the client sees a COMPLETE resolution
        // rather than a partial one it would try to delegate onward.
        expect(bare.bits).toBe(LABEL.length * 8);
        expect(prefixed.bits).toBe((LABEL.length + 1) * 8);
    });

    it('THE INTEGRATION ASK: the generic client in wrappers/tonDnsClient.ts resolves both', async () => {
        // wrappers/tonDnsClient.ts is written to be handed to a wallet team. It is
        // a plain TEP-81 walker with ZERO emoji-specific code. If it resolves both
        // roots, then supporting `.emoji` costs a wallet nothing but dropping its
        // non-`.ton` input filter and knowing a root address.
        //
        // Exercising it HERE, in the suite, means the file we hand out is the file
        // that is tested — not a cleaned-up copy that drifted.
        await stack();
        const target = await s.bc.treasury('target');
        await register(NAME, 17n, target.address);

        const call = async (address: string, _m: string,
                            args: { subdomain: Buffer; category: bigint }) => {
            const r = await s.bc.runGetMethod(Address.parse(address), 'dnsresolve', [
                { type: 'slice', cell: beginCell().storeBuffer(args.subdomain).endCell() } as any,
                { type: 'int', value: args.category } as any,
            ]);
            return { bits: r.stackReader.readNumber(), data: r.stackReader.readCellOpt() };
        };

        // A native `.emoji` root: consumes "emoji", leaves the separator.
        const emojiRoot = await deployParent(3, 50);
        const viaEmoji = await dnsResolve(call, emojiRoot.toString(), `${NAME}.emoji`,
                                          BigInt(CATEGORY_WALLET));
        expect(viaEmoji.ok, `.emoji failed:\n${formatTrace(viaEmoji)}`).toBe(true);
        expect(viaEmoji.address!.toString()).toBe(target.address.toString());

        // The launch path. `emojiverse.ton` is two labels, so the chain needs a
        // root that eats "ton", a collection that eats "emojiverse", and the item.
        const item = await deployParent(0, 51);
        const mk = async (mode: number, next: Address, tag: number) => {
            const owner = await s.bc.treasury(`ask-${tag}`);
            const data = beginCell().storeAddress(owner.address).storeAddress(next)
                .storeUint(mode, 8).endCell();
            const addr = contractAddress(0, { code: PARENT_CODE(), data });
            await s.bc.sendMessage(internal({
                from: owner.address, to: addr, value: GRAM('2'),
                body: beginCell().endCell(), stateInit: { code: PARENT_CODE(), data },
            }));
            return addr;
        };
        const coll = await mk(3, item, 52);
        const tonRoot = await mk(3, coll, 53);
        const viaTon = await dnsResolve(call, tonRoot.toString(), `${NAME}.emojiverse.ton`,
                                        BigInt(CATEGORY_WALLET));
        expect(viaTon.ok, `.emojiverse.ton failed:\n${formatTrace(viaTon)}`).toBe(true);
        expect(viaTon.address!.toString()).toBe(target.address.toString());

        // Same client, same name, two entirely different roots, one answer.
        expect(viaEmoji.address!.toString()).toBe(viaTon.address!.toString());

        // And the internal-name encoding the client produces is the TEP-81 form:
        // labels reversed, each \0-terminated.
        expect(toInternalName('a.b.c').toString('hex'))
            .toBe(Buffer.from('63006200610 0'.replace(/ /g, ''), 'hex').toString('hex'));
    });

    it('sub-subdomains are refused, which is what keeps the parent boundary clean', async () => {
        // The resolver refuses residue after the first label. That refusal is
        // load-bearing for root-agnosticism: it is why the resolver can never be
        // handed — and so can never come to depend on — anything above it.
        await stack();
        const target = await s.bc.treasury('target');
        await register(NAME, 15n, target.address);

        const deeper = Buffer.concat([
            Buffer.from('sub', 'utf8'), Buffer.from([0]),
            Buffer.from(NAME, 'utf8'), Buffer.from([0]),
        ]);
        const r = await s.bc.runGetMethod(s.resolver, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(deeper).endCell() } as any,
            { type: 'int', value: BigInt(CATEGORY_WALLET) } as any,
        ]);
        expect(r.stackReader.readNumber(), 'a two-label query must not resolve').toBe(0);
    });
});
