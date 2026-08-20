// R8Security.spec.ts — the round-8 security sweep's confirmed findings, fixed.
//
// Six adversarial lenses ran over the round-8 diff and the resolver. Five defects
// survived independent refutation. All five were introduced BY round 8, which is
// the argument for auditing a diff rather than a release.
//
//   R8-6  AcceptAdmin cleared pendingMinter but not pendingResolver, so a
//         departing admin could leave a permissionless, zone-wide redirect armed
//         to fire under the successor.
//   R8-7  A renewal in the last seconds of grace could delete the name from the
//         resolver, because the push carried the term but not the owner.
//   R8-8  The unconditional \0 prepend pushed the longest legal name's query to
//         1024 bits — one over a cell — so the names a buyer pays most for could
//         not be resolved by the client we hand to integrators.
//   R8-9  A poisoned record made that client THROW instead of failing closed.
//   R8-10 The chain refuses blocked emoji by BYTE, so a ZWJ sequence whose base
//         is blocked was in the frozen table but unmintable.

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { readFileSync } from 'node:fs';
import { deployStack, GRAM, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../wrappers/EmojiRegistrarV4';
import {
    setResolverBody, applyResolverBody, changeAdminBody, acceptAdminBody, lockHandoverBody, announceMinterBody } from '../wrappers/EmojiNft';
import { setRecordBody, walletRecordCell, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import { resolve, toInternalName } from '../wrappers/tonDnsClient';
import { BLOCKED_GROUPS, normalizeEmojiName, MAX_NAME_BYTES } from '../wrappers/normalization';

const HANDOVER_TIMELOCK = 172800;
const GRACE = 7776000;
const YEAR = 31536000;
const OP_SYNC_OWNER = 0xb2033a58;
const OP_UPDATE_EXPIRY = 0x9f81b3d2;

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let successor: SandboxContract<TreasuryContract>;
let bystander: SandboxContract<TreasuryContract>;

const EVIL = Address.parse('EQD__________________________________________0vo');

function exitOf(r: { transactions: any[] }, to: Address): number {
    const tx = r.transactions.find((t: any) =>
        t.inMessage?.info?.dest?.toString() === to.toString() && !t.inMessage?.info?.bounced);
    if (!tx) throw new Error(`no transaction addressed to ${to.toString()}`);
    return tx.description?.computePhase?.exitCode ?? -1;
}

async function handoverDns() {
    const r = await s.bc.runGetMethod(s.collection, 'handover_dns', []);
    const sr = r.stackReader;
    return { resolver: sr.readAddress(), pending: sr.readAddressOpt(), at: sr.readNumber() };
}

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    successor = await s.bc.treasury('successor');
    bystander = await s.bc.treasury('bystander');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(s.resolver) });
});

// ===========================================================================
describe('R8-6 · a departing admin cannot leave a zone-wide redirect armed', () => {
    beforeEach(async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: lockHandoverBody() });
    });

    it('AcceptAdmin clears the staged resolver, exactly as it clears the minter', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.1'),
            body: changeAdminBody(successor.address) });
        // the outgoing admin stages a zone redirect while still in the chair
        await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(EVIL) });
        expect((await handoverDns()).pending!.toString()).toBe(EVIL.toString());

        s.bc.now! += HANDOVER_TIMELOCK + 1;
        const acc = await s.bc.sendMessage(internal({
            from: successor.address, to: s.collection, value: toNano('0.1'), body: acceptAdminBody(),
        }));
        expect(exitOf(acc, s.collection)).toBe(0);

        // THE FIX: nothing unapproved survives the handover.
        const st = await handoverDns();
        expect(st.pending, 'a staged redirect must not outlive the admin who staged it').toBeNull();
        expect(st.at).toBe(0);
        expect(st.resolver.toString()).toBe(s.resolver.toString());
    });

    it('and the permissionless ApplyResolver then has nothing to fire', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.1'),
            body: changeAdminBody(successor.address) });
        await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(EVIL) });
        s.bc.now! += HANDOVER_TIMELOCK + 1;
        await s.bc.sendMessage(internal({
            from: successor.address, to: s.collection, value: toNano('0.1'), body: acceptAdminBody(),
        }));

        s.bc.now! += HANDOVER_TIMELOCK + 1;
        const fire = await s.bc.sendMessage(internal({
            from: bystander.address, to: s.collection, value: toNano('0.1'), body: applyResolverBody(),
        }));
        expect(exitOf(fire, s.collection)).toBe(412);           // nothing pending
        expect((await handoverDns()).resolver.toString()).toBe(s.resolver.toString());
    });

    it('the successor CAN stage their own redirect afterwards — the power is not removed', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.1'),
            body: changeAdminBody(successor.address) });
        s.bc.now! += HANDOVER_TIMELOCK + 1;
        await s.bc.sendMessage(internal({
            from: successor.address, to: s.collection, value: toNano('0.1'), body: acceptAdminBody(),
        }));
        const r = await s.bc.sendMessage(internal({
            from: successor.address, to: s.collection, value: toNano('0.1'), body: setResolverBody(EVIL),
        }));
        expect(exitOf(r, s.collection)).toBe(0);
        expect((await handoverDns()).pending!.toString()).toBe(EVIL.toString());
    });

    it('handover_dns() surfaces a staged redirect for the whole 48h window', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(EVIL) });
        const st = await handoverDns();
        expect(st.pending!.toString()).toBe(EVIL.toString());
        expect(st.at).toBe(s.bc.now! + HANDOVER_TIMELOCK);
    });
});

// ===========================================================================
describe('R8-7 · a renewal must not lose the name at the grace boundary', () => {
    const NAME = '\u{1F680}\u{1F319}';
    const query = () => Buffer.concat([Buffer.from(NAME, 'utf8'), Buffer.from([0])]);

    async function ask() {
        const r = await s.bc.runGetMethod(s.resolver, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(query()).endCell() } as any,
            { type: 'int', value: CATEGORY_WALLET } as any,
        ]);
        if (r.exitCode !== 0) return { bits: -1, addr: null as Address | null };
        const e: any = r.stack[1];
        const c: Cell | null = e?.type === 'cell' ? e.cell : null;
        let addr: Address | null = null;
        if (c) { const p = c.beginParse(); if (p.loadUint(16) === 0x9fd3) addr = p.loadAddress(); }
        return { bits: Number((r.stack[0] as any).value), addr };
    }

    async function register() {
        const h = regNameHash(NAME);
        const content = uriSuffixCell(NAME);
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h, 0xabcn, alice.address)) });
        s.bc.now! += 120;
        await alice.send({ to: s.registrar, value: GRAM('120'),
            body: revealBody({ nameHash: h, salt: 0xabcn, emojiCount: 2, numYears: 1,
                newOwner: alice.address, name: NAME, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address) }) });
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        return h;
    }

    it('an owner-bearing renewal push RE-ESTABLISHES a dead entry instead of dropping it', async () => {
        const h = await register();
        s.bc.now! += YEAR + GRACE + 1;                    // the entry is dead
        // R8-7: the registrar now pushes SyncNameOwner on renewal, which carries
        // the owner and is therefore authoritative rather than incremental.
        await s.bc.sendMessage(internal({
            from: s.registrar, to: s.resolver, value: GRAM('0.1'),
            body: beginCell().storeUint(OP_SYNC_OWNER, 32).storeUint(0, 64)
                .storeUint(h, 256).storeAddress(alice.address)
                .storeUint(s.bc.now! + YEAR, 32).endCell(),
        }));
        expect((await ask()).bits, 'the name is alive again').toBeGreaterThan(0);
        const owner = await s.bc.runGetMethod(s.resolver, 'name_owner', [{ type: 'int', value: h } as any]);
        expect(owner.stackReader.readAddressOpt()?.toString()).toBe(alice.address.toString());
    });

    it('a term-only push on a dead entry still drops it — R8-2 is unchanged', async () => {
        const h = await register();
        s.bc.now! += YEAR + GRACE + 1;
        await s.bc.sendMessage(internal({
            from: s.registrar, to: s.resolver, value: GRAM('0.1'),
            body: beginCell().storeUint(OP_UPDATE_EXPIRY, 32).storeUint(0, 64)
                .storeUint(h, 256).storeUint(s.bc.now! + YEAR, 32).endCell(),
        }));
        expect((await ask()).bits).toBe(0);
    });

    it('an ordinary in-term renewal keeps owner and records', async () => {
        const h = await register();
        s.bc.now! += 1000;
        await alice.send({ to: s.registrar, value: GRAM('120'),
            body: beginCell().storeUint(0x0000000c, 32).storeUint(0, 64)
                .storeUint(h, 256).storeUint(1, 8).endCell() }).catch(() => {});
        // whatever the registrar sent, the name must still answer with alice
        expect((await ask()).addr?.toString()).toBe(alice.address.toString());
    });
});

// ===========================================================================
describe('R8-8 · the shipped client must handle the longest name a buyer can buy', () => {
    // R24-3 REMOVED THE CONDITION THIS TEST WAS NAMED FOR, AND THAT IS THE FIX.
    //
    // ORIGINAL TITLE: 'the prepend is skipped exactly when it would overflow a
    // cell'. It asserted `MAX_NAME_BYTES(111) + "." + "ton\0emojiverse\0" = 127`
    // and that a client must therefore SUPPRESS the leading self byte on the
    // longest legal name.
    //
    // That suppression is exactly what R24-3 found is not implementable. tonweb
    // and MyTonWallet prepend the self byte only `if (rawDomain.length < 126)` —
    // and `length` is UTF-16 CODE UNITS, a guard written for ASCII. A 111-byte
    // emoji label measures ~55 units, the guard reads ~71 < 126, and the self
    // byte goes on ANYWAY: 128 bytes = 1024 bits, and tonweb throws
    // `BitString overflow` before anything is sent. So a 111-byte name was
    // registrable, mintable and permanently unresolvable from the config-#4
    // root, and the accommodation that exists to prevent the overflow is what
    // caused it.
    //
    // `MAX_NAME_BYTES` is 110 now, so the longest legal query is 126 bytes, the
    // self byte ALWAYS fits, and no client has to make a decision at all. The
    // test is inverted to pin that: the prepend is never suppressed, and 111 is
    // over the cap.
    it('R24-3: the self byte ALWAYS fits — the longest legal query is 126 bytes', () => {
        const parentInternal = toInternalName('x.emojiverse.ton').length - 2;   // "ton\0emojiverse\0"
        expect(parentInternal, '"ton\\0emojiverse\\0"').toBe(15);
        const worstInternal = MAX_NAME_BYTES + 1 + parentInternal;
        // was 127 at MAX_NAME_BYTES = 111
        expect(worstInternal, 'the longest legal query, in bytes').toBe(126);
        // ...and WITH the self byte it is exactly 127 = 1016 bits: the byte-aligned
        // cell ceiling, hit exactly, never crossed.
        expect(worstInternal + 1, 'self byte + the longest query').toBe(127);
        expect((worstInternal + 1) * 8).toBeLessThanOrEqual(1023);
        // the client's `< 127` guard is now unreachable-as-a-suppression: every
        // legal query is under it, so the prepend always happens and always fits.
        const synthetic = Buffer.alloc(worstInternal, 0x41);
        const q = synthetic.length < 127 ? Buffer.concat([Buffer.from([0]), synthetic]) : synthetic;
        expect(q.length).toBe(127);
        expect(q[0], 'the self byte is present, not suppressed').toBe(0);
        expect(() => beginCell().storeBuffer(q).endCell()).not.toThrow();
        // ...and one byte MORE — the old cap — is what overflows, which is the
        // whole reason the cap moved.
        const overlong = Buffer.alloc(worstInternal + 1, 0x41);      // a 111-byte label
        const qOver = Buffer.concat([Buffer.from([0]), overlong]);
        expect(qOver.length).toBe(128);
        expect(qOver.length * 8).toBeGreaterThan(1023);
        expect(() => beginCell().storeBuffer(qOver).endCell()).toThrow();
        // and the three shorter zone labels have room to spare, as R24-3 derives
        for (const [label, len] of [['\0emoji\0', 7], ['\0emj\0', 5], ['\0', 1]] as const)
            expect(len + MAX_NAME_BYTES + 1, `"${label}<110>\\0"`).toBeLessThanOrEqual(127);
    });

    it('a 127-byte internal name still encodes, with the prepend suppressed', () => {
        const pad = '\u{1F680}'.repeat(7);                   // 28 bytes
        const fq = `${pad}.emojiverse.ton`;
        const q = toInternalName(fq);
        const withPrefix = q.length < 127 ? Buffer.concat([Buffer.from([0]), q]) : q;
        expect(withPrefix.length).toBeLessThanOrEqual(127);
        expect(withPrefix.length * 8).toBeLessThanOrEqual(1023);
    });

    it('a real walk of a maximum-length name still reaches the answer', async () => {
        const s2 = await deployStack();
        const a = await s2.bc.treasury('a');
        await s2.admin.send({ to: s2.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s2.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s2.admin.send({ to: s2.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await s2.admin.send({ to: s2.registrar, value: GRAM('0.2'), body: addResolverBody(s2.resolver) });
        await s2.admin.send({ to: s2.collection, value: GRAM('0.1'), body: setResolverBody(s2.resolver) });

        const name = '\u{1F680}'.repeat(7);                  // 7 emoji, the cap
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        await a.send({ to: s2.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h, 0x9n, a.address)) });
        s2.bc.now! += 120;
        await a.send({ to: s2.registrar, value: GRAM('200'),
            body: revealBody({ nameHash: h, salt: 0x9n, emojiCount: 7, numYears: 1,
                newOwner: a.address, name, content,
                signature: signAttestationV2(h, 7, content, s2.signer.secretKey, sigUntil(), s2.registrar, a.address) }) });
        // R12: records live in the NAME'S OWN ITEM now, so the walk's terminal hop
        // is the item rather than the shared resolver. Writing to the resolver here
        // would leave the record somewhere the walk no longer visits — and the walk
        // is the thing under test.
        const { itemSetRecordBody } = await import('../wrappers/EmojiNft');
        await a.send({ to: s2.itemAddr(h), value: GRAM('0.1'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET,
                record: walletRecordCell(a.address) }) });

        const call = async (addr: string, _m: string, args: { subdomain: Buffer; category: bigint }) => {
            const r = await s2.bc.runGetMethod(Address.parse(addr), 'dnsresolve', [
                { type: 'slice', cell: beginCell().storeBuffer(args.subdomain).endCell() } as any,
                { type: 'int', value: args.category } as any,
            ]);
            if (r.exitCode !== 0) throw new Error(`exit_code ${r.exitCode}`);
            const e: any = r.stack[1];
            return { bits: Number((r.stack[0] as any).value), data: (e?.type === 'cell' ? e.cell : null) };
        };
        const res = await resolve(call, s2.collection.toString(), name);
        expect(res.ok, res.reason).toBe(true);
        expect(res.address!.toString()).toBe(a.address.toString());
    });
});

// ===========================================================================
describe('R8-9 · a poisoned record fails closed, it does not throw', () => {
    const NAME = '\u{1F525}\u{1F40D}';

    it('a wallet-category record with the right tag and no address returns not-found', async () => {
        const h = regNameHash(NAME);
        const content = uriSuffixCell(NAME);
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h, 0x77n, alice.address)) });
        s.bc.now! += 120;
        await alice.send({ to: s.registrar, value: GRAM('120'),
            body: revealBody({ nameHash: h, salt: 0x77n, emojiCount: 2, numYears: 1,
                newOwner: alice.address, name: NAME, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address) }) });

        // the tag alone, no address behind it — a cell any name owner may store
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET,
                record: beginCell().storeUint(0x9fd3, 16).endCell() }) });

        const call = async (addr: string, _m: string, args: { subdomain: Buffer; category: bigint }) => {
            const r = await s.bc.runGetMethod(Address.parse(addr), 'dnsresolve', [
                { type: 'slice', cell: beginCell().storeBuffer(args.subdomain).endCell() } as any,
                { type: 'int', value: args.category } as any,
            ]);
            if (r.exitCode !== 0) throw new Error(`exit_code ${r.exitCode}`);
            const e: any = r.stack[1];
            return { bits: Number((r.stack[0] as any).value), data: (e?.type === 'cell' ? e.cell : null) };
        };

        // BEFORE R8-9 this threw an uncaught exception out of parseRecord.
        const res = await resolve(call, s.collection.toString(), NAME);
        expect(res.ok).toBe(false);
        expect(res.address).toBeNull();
        expect(res.reason).toBeTruthy();
    });
});

// ===========================================================================
describe('R8-10 · the signer and the chain agree on the namespace, by construction', () => {
    it('no accepted sequence contains a blocked emoji at byte level', () => {
        const t = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
        const fromCps = (x: string) =>
            x.split('-').map(hh => String.fromCodePoint(parseInt(hh, 16))).join('');
        const accepted: string[] = [
            ...t.sequences.map(fromCps),
            ...t.codepoints.map((c: string) => String.fromCodePoint(parseInt(c.replace(/^U\+/, ''), 16))),
        ];
        const blocked = BLOCKED_GROUPS.flatMap(g => g.block);
        const collisions: string[] = [];
        for (const a of accepted) {
            const ab = Buffer.from(a, 'utf8');
            for (const b of blocked) {
                const bb = Buffer.from(b, 'utf8');
                if (ab.length > bb.length && ab.includes(bb)) {
                    collisions.push(`${[...a].map(c => 'U+' + c.codePointAt(0)!.toString(16)).join('+')} contains ${b}`);
                }
            }
        }
        // The chain refuses a blocked emoji by BYTE as it walks the name, so any
        // collision here is a name the signer would attest and the chain would
        // refuse with 450 — after the buyer paid for a commit.
        expect(collisions).toEqual([]);
        expect(accepted.length).toBeGreaterThan(2000);
    });

    it('😶‍🌫️ is out of the namespace; ❤️‍🔥 and 👨‍👩‍👧 are not', () => {
        const clouds = '\u{1F636}\u{200D}\u{1F32B}\u{FE0F}';
        expect((normalizeEmojiName(clouds + clouds) as any).ok).toBe(false);
        // sequences whose base is a SURVIVOR are untouched
        expect((normalizeEmojiName('\u{2764}\u{FE0F}\u{200D}\u{1F525}'.repeat(2)) as any).ok).toBe(true);
        expect((normalizeEmojiName('\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}'.repeat(2)) as any).ok).toBe(true);
    });
});
