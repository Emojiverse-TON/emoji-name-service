// typedform.spec.ts — WHAT A HUMAN TYPES vs WHAT WE STORED.
//
// Every DNS test in this repo passes the SAME string to registration and to
// resolution, so none of them can see this class of bug. Real wallets do not do
// that: MyTonWallet, tonweb, tongo and tonapi all pass the user's raw typed
// bytes to `dnsresolve` with no emoji-aware normalisation whatsoever — that is
// the whole point of our "no emoji code in the client" pitch.
//
// So the question this file asks is: if a user types or pastes a variant of the
// name whose bytes differ from the canonical form we stored, does it resolve?

import { describe, it, expect, beforeEach } from 'vitest';
import { beginCell, Cell, Address } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../wrappers/EmojiRegistrarV4';
import { setRecordBody, walletRecordCell, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import { announceMinterBody } from '../wrappers/EmojiNft';
import { normalizeEmojiName } from '../wrappers/normalization';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

const cps = (x: string) => [...x].map(c => 'U+' + c.codePointAt(0)!.toString(16).toUpperCase()).join(' ');

/** Exactly what MyTonWallet sends: encodeDomain(base) then a prepended \0.
 *  See mytonwallet/src/api/chains/ton/util/dns.ts — dnsResolve():
 *      let rawDomain = encodeDomain(domain);           // "<label>\0"
 *      if (rawDomain.length < 126) rawDomain = `\0${rawDomain}`;
 *      Buffer.from(rawDomain)                          // utf-8 */
function asMyTonWalletSends(label: string): Buffer {
    return Buffer.from('\0' + label.toLowerCase() + '\0', 'utf8');
}

/** The bare shape a `.ton` domain item hands down (no leading \0). */
function asTonItemSends(label: string): Buffer {
    return Buffer.from(label + '\0', 'utf8');
}

async function ask(sub: Buffer) {
    const r = await s.bc.runGetMethod(s.resolver, 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(sub).endCell() } as any,
        { type: 'int', value: CATEGORY_WALLET } as any,
    ]);
    if (r.exitCode !== 0) return { bits: -1, addr: null as Address | null, exit: r.exitCode };
    const bits = Number((r.stack[0] as any).value);
    const e: any = r.stack[1];
    const c: Cell | null = e?.type === 'cell' ? e.cell : null;
    let addr: Address | null = null;
    if (c) { const p = c.beginParse(); if (p.loadUint(16) === 0x9fd3) addr = p.loadAddress(); }
    return { bits, addr, exit: 0 };
}

async function registerCanonical(name: string, emojiCount: number) {
    const nameHash = regNameHash(name);
    const salt = 0xbeefn;
    const content = uriSuffixCell(name);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
    s.bc.now! += 120;
    const res = await alice.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash, salt, emojiCount, numYears: 1, newOwner: alice.address, name, content,
            signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address) }) });
    await alice.send({ to: s.resolver, value: GRAM('0.1'),
        body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
            record: walletRecordCell(alice.address) }) });
    return { nameHash, res };
}

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
});

describe('the canonical form is not the typed form', () => {
    it('canonicalisation is PER-EMOJI: some gain VS-16, some lose it', () => {
        // The direction is not uniform, which is exactly why no client-side rule
        // can predict the stored bytes without our table.
        const rows: string[] = [];
        let gains = 0, loses = 0, same = 0;
        for (const e of ['❤', '❤️', '☺', '☺️', '✌', '✌️', '⭐', '⭐️', '🚀', '🌙']) {
            const r = normalizeEmojiName(e + e) as any;
            const canon = r.ok ? r.canonical : '';
            const typedVS = e.includes('\uFE0F');
            const canonVS = canon.includes('\uFE0F');
            if (r.ok) { if (!typedVS && canonVS) gains++; else if (typedVS && !canonVS) loses++; else same++; }
            rows.push(`typed ${cps(e).padEnd(15)} -> canonical ${cps(canon).padEnd(31)} ${r.ok ? (typedVS === canonVS ? 'unchanged' : typedVS ? 'VS-16 STRIPPED' : 'VS-16 ADDED') : 'rejected'}`);
        }
        console.log('\n    ' + rows.join('\n    '));
        // Both directions really occur. That is the finding in one assertion.
        expect(gains, 'some emoji gain VS-16 under canonicalisation').toBeGreaterThan(0);
        expect(loses, 'and others lose it').toBeGreaterThan(0);
        expect(same).toBeGreaterThan(0);
    });

    it('THE BUG: a paste that carries VS-16 does not resolve, and vice versa', async () => {
        // ⭐ is Emoji_Presentation=Yes, so its canonical form carries NO VS-16.
        // But a huge amount of web text emits ⭐️ (U+2B50 U+FE0F) defensively, and
        // pasting that is an ordinary user action.
        const canonical = '⭐⭐';                    // what we store
        const pasted = '⭐️⭐️';                     // U+2B50 U+FE0F, twice
        expect(canonical).not.toBe(pasted);
        expect((normalizeEmojiName(canonical) as any).canonical).toBe(canonical);

        await registerCanonical(canonical, 2);

        const good = await ask(asMyTonWalletSends(canonical));
        expect(good.addr?.toString(), 'the canonical form must resolve').toBe(alice.address.toString());

        const typed = await ask(asMyTonWalletSends(pasted));
        // This is the finding: same name to a human, no answer from the chain.
        expect(typed.bits, 'pasted VS-16 form returns lookup-failed').toBe(0);
        expect(typed.addr).toBeNull();
    });

    it('THE MIRROR: an emoji whose canonical form KEEPS VS-16 fails the other way', async () => {
        // ❤ is Emoji_Presentation=No, so its canonical form carries VS-16 and
        // matches what a phone keyboard emits. A user who types the bare text
        // heart — or any source that strips VS-16 — misses.
        const canonical = '❤️❤️';                  // U+2764 U+FE0F, twice
        const bare = '❤❤';                          // U+2764, twice
        expect((normalizeEmojiName(canonical) as any).canonical).toBe(canonical);

        await registerCanonical(canonical, 2);

        expect((await ask(asMyTonWalletSends(canonical))).addr?.toString()).toBe(alice.address.toString());
        const stripped = await ask(asMyTonWalletSends(bare));
        expect(stripped.bits, 'VS-16-stripped form returns lookup-failed').toBe(0);
    });

    it('both parent shapes work for the canonical form (this part is fine)', async () => {
        const canonical = '🚀🌙';
        await registerCanonical(canonical, 2);
        expect((await ask(asMyTonWalletSends(canonical))).addr?.toString()).toBe(alice.address.toString());
        expect((await ask(asTonItemSends(canonical))).addr?.toString()).toBe(alice.address.toString());
    });
});
