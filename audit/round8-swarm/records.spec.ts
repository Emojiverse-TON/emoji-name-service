// LENS: record storage and the category dictionary (SetRecord 0xd4255c7a).
// Scratch probes. Nothing here is a claim until it runs.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell, Dictionary } from '@ton/core';
import { contractAddress } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { readFileSync } from 'fs';
import { deployStack, GRAM, GRACE, exitOf, Stack } from '../_fixture';

const PARENT_CODE = () => Cell.fromBase64(readFileSync('build/dns_parent.boc.b64', 'utf-8'));
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody,
} from '../../wrappers/EmojiRegistrarV4';
import { transferBody, resyncOwnerBody , announceMinterBody } from '../../wrappers/EmojiNft';
import {
    setRecordBody, CATEGORY_WALLET, walletRecordCell, subdomainCell, CATEGORY,
} from '../../wrappers/EmojiResolverV2';
import { resolve as dnsResolve, formatTrace } from '../../wrappers/tonDnsClient';

let s: Stack;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map((v) => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();

async function stack(fund = '80') {
    s = await deployStack({ fund });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
}

async function register(buyer: SandboxContract<TreasuryContract>, name: string, n: number, salt: bigint) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
    s.bc.now! += 120;
    await buyer.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash: h, salt, emojiCount: n, numYears: 1,
            newOwner: buyer.address, name, content,
            signature: signAttestationV2(h, n, content, s.signer.secretKey, 4102444800, s.registrar, buyer.address) }) });
    return h;
}

const setRec = (who: SandboxContract<TreasuryContract>, h: bigint, cat: bigint, record: Cell | null) =>
    who.send({ to: s.resolver, value: GRAM('0.15'), body: setRecordBody({ labelHash: h, category: cat, record }) });

/** dnsresolve straight at the resolver with a bare "<label>\0" subdomain. */
async function ask(label: string, category: bigint) {
    const r = await s.bc.runGetMethod(s.resolver, 'dnsresolve', [
        { type: 'slice', cell: subdomainCell(label) } as any,
        { type: 'int', value: category } as any,
    ]);
    return { bits: r.stackReader.readNumber(), data: r.stackReader.readCellOpt() };
}

/** How many categories the dict actually holds, read straight off category 0. */
function dictKeys(dict: Cell | null): bigint[] {
    if (!dict) return [];
    const d = Dictionary.loadDirect(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell(), dict);
    return [...d.keys()];
}
const dictSize = (dict: Cell | null) => dictKeys(dict).length;

// ---------------------------------------------------------------------------
describe('P1 · cap accounting across a permissionless same-owner resync', () => {
    it('recordCount survives ResyncOwner; the 9th category is still refused', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const stranger = await s.bc.treasury('stranger');
        const h = await register(alice, '🚀🌙', 2, 1001n);

        let accepted = 0;
        for (let i = 0; i < 8; i++) {
            const r = await setRec(alice, h, 1000n + BigInt(i), walletRecordCell(alice.address));
            if (exitOf(r, s.resolver) === 0) accepted++;
        }
        expect(accepted).toBe(8);
        const before = await ask('🚀🌙', 0n);
        console.log('   after 8 writes: dict entries =', dictSize(before.data));

        // permissionless heal, same owner -> records must survive, count must too
        await stranger.send({ to: s.itemAddr(h), value: GRAM('0.3'), body: resyncOwnerBody() });

        const after = await ask('🚀🌙', 0n);
        console.log('   after ResyncOwner: dict entries =', dictSize(after.data));
        expect(dictSize(after.data)).toBe(8);          // records survive (V7-14)

        // if the counter was reset, this 9th write lands and the cap is evaded
        const ninth = await setRec(alice, h, 2000n, walletRecordCell(alice.address));
        const e = exitOf(ninth, s.resolver);
        const post = await ask('🚀🌙', 0n);
        console.log('   9th write exit =', e, ' dict entries now =', dictSize(post.data));
        expect(e).toBe(407);
    });

    it('repeated resyncs cannot pump the dict past the cap', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const stranger = await s.bc.treasury('stranger');
        const h = await register(alice, '🚀🌙🔥', 3, 1002n);

        let cat = 5000n;
        for (let round = 0; round < 4; round++) {
            for (let i = 0; i < 8; i++) {
                await setRec(alice, h, cat++, walletRecordCell(alice.address));
            }
            await stranger.send({ to: s.itemAddr(h), value: GRAM('0.3'), body: resyncOwnerBody() });
        }
        const d = await ask('🚀🌙🔥', 0n);
        console.log('   dict entries after 4 fill+resync rounds =', dictSize(d.data));
        expect(dictSize(d.data)).toBeLessThanOrEqual(8);
    });
});

// ---------------------------------------------------------------------------
describe('P2 · delete accounting', () => {
    it('deleting a category that was never set does not free a slot', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const h = await register(alice, '🚀🌙', 2, 1003n);
        for (let i = 0; i < 8; i++) await setRec(alice, h, 3000n + BigInt(i), walletRecordCell(alice.address));

        // 20 deletes of categories that do not exist
        for (let i = 0; i < 20; i++) {
            const r = await setRec(alice, h, 90000n + BigInt(i), null);
            expect(exitOf(r, s.resolver)).toBe(0);
        }
        const extra = await setRec(alice, h, 4242n, walletRecordCell(alice.address));
        const d = await ask('🚀🌙', 0n);
        console.log('   after 20 phantom deletes: extra write exit =', exitOf(extra, s.resolver),
                    ' dict entries =', dictSize(d.data));
        expect(exitOf(extra, s.resolver)).toBe(407);
        expect(dictSize(d.data)).toBe(8);
    });

    it('deleting the same category twice does not free two slots', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const h = await register(alice, '🚀🌙', 2, 1004n);
        for (let i = 0; i < 8; i++) await setRec(alice, h, 3000n + BigInt(i), walletRecordCell(alice.address));
        await setRec(alice, h, 3000n, null);
        await setRec(alice, h, 3000n, null);
        await setRec(alice, h, 3000n, null);
        const a = await setRec(alice, h, 7001n, walletRecordCell(alice.address));
        const b = await setRec(alice, h, 7002n, walletRecordCell(alice.address));
        const d = await ask('🚀🌙', 0n);
        console.log('   double-delete: exits', exitOf(a, s.resolver), exitOf(b, s.resolver),
                    ' dict entries =', dictSize(d.data));
        expect(dictSize(d.data)).toBeLessThanOrEqual(8);
    });

    it('deleting the last record leaves the name resolvable with a null dict', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const h = await register(alice, '🚀🌙', 2, 1005n);
        await setRec(alice, h, CATEGORY_WALLET, walletRecordCell(alice.address));
        await setRec(alice, h, CATEGORY_WALLET, null);
        const r = await ask('🚀🌙', CATEGORY_WALLET);
        console.log('   after deleting the only record: bits =', r.bits, ' data =', r.data);
        expect(r.bits).toBeGreaterThan(0);      // still resolved, just empty
        expect(r.data).toBeNull();
    });
});

// ---------------------------------------------------------------------------
describe('P3 · record SHAPE and what the shipped client does with it', () => {
    // Every shape below is (a) accepted by SetRecord — the contract bounds SIZE
    // and never SHAPE — and (b) fed to the reference client the project hands to
    // wallet teams. resolve()'s documented contract is {ok, address, hops, reason}.
    const SHAPES: [string, Cell][] = [
        // dns_smc_address tag, then addr_none$00 where MsgAddressInt was promised
        ['9fd3 + addr_none', beginCell().storeUint(0x9fd3, 16).storeUint(0, 2).storeUint(0, 8).endCell()],
        // dns_smc_address tag, then addr_extern$01
        ['9fd3 + addr_extern', beginCell().storeUint(0x9fd3, 16).storeUint(1, 2).storeUint(0, 9).endCell()],
        // dns_smc_address tag, then addr_var$11
        ['9fd3 + addr_var', beginCell().storeUint(0x9fd3, 16).storeUint(3, 2).storeUint(0, 100).endCell()],
        // dns_smc_address tag, then addr_std WITH the anycast bit set
        ['9fd3 + anycast', beginCell().storeUint(0x9fd3, 16).storeUint(0b101, 3)
            .storeUint(1, 5).storeUint(0, 32).storeUint(0, 8).storeUint(0, 256).endCell()],
        // dns_smc_address tag and then nothing at all
        ['9fd3 + truncated', beginCell().storeUint(0x9fd3, 16).endCell()],
        // dns_next_resolver tag with a malformed address
        ['ba93 + addr_none', beginCell().storeUint(0xba93, 16).storeUint(0, 2).endCell()],
    ];

    const caller = () => async (address: string, _m: string,
                                args: { subdomain: Buffer; category: bigint }) => {
        const r = await s.bc.runGetMethod(Address.parse(address), 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(args.subdomain).endCell() } as any,
            { type: 'int', value: args.category } as any,
        ]);
        return { bits: r.stackReader.readNumber(), data: r.stackReader.readCellOpt() };
    };

    it('FINDING: a shape-poisoned wallet record makes resolve() THROW, not fail', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const h = await register(alice, '🚀🌙', 2, 1006n);
        const call = caller();

        // baseline: a well-formed record resolves
        await setRec(alice, h, CATEGORY_WALLET, walletRecordCell(alice.address));
        const good = await dnsResolve(call, s.resolver.toString(), '🚀🌙', CATEGORY_WALLET);
        expect(good.ok).toBe(true);

        const crashed: string[] = [];
        for (const [label, poison] of SHAPES) {
            const w = await setRec(alice, h, CATEGORY_WALLET, poison);
            const storeExit = exitOf(w, s.resolver);
            // the READ still works — the chain is healthy, the record is just junk
            const raw = await ask('🚀🌙', CATEGORY_WALLET);
            let outcome: string;
            try {
                const res = await dnsResolve(call, s.resolver.toString(), '🚀🌙', CATEGORY_WALLET);
                outcome = `returned ok=${res.ok} reason=${res.reason}`;
            } catch (e: any) {
                outcome = `THREW ${e.message}`;
                crashed.push(label);
            }
            console.log(`   ${label.padEnd(22)} store=${storeExit} bits=${raw.bits} -> ${outcome}`);
        }
        console.log('   shapes that crash the shipped client:', crashed);
        expect(crashed).toEqual([]);      // resolve() must never throw
    });

    it('FINDING (full chain): the crash reproduces through a real parent delegation', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const h = await register(alice, '🚀🌙', 2, 1016n);
        const poison = beginCell().storeUint(0x9fd3, 16).storeUint(0, 2).storeUint(0, 8).endCell();
        expect(exitOf(await setRec(alice, h, CATEGORY_WALLET, poison), s.resolver)).toBe(0);

        // a native `.emoji` root that consumes "emoji" and delegates the rest
        const owner = await s.bc.treasury('parent-owner');
        const data = beginCell().storeAddress(owner.address).storeAddress(s.resolver)
            .storeUint(3, 8).endCell();
        const root = contractAddress(0, { code: PARENT_CODE(), data });
        await s.bc.sendMessage(internal({
            from: owner.address, to: root, value: GRAM('2'),
            body: beginCell().endCell(), stateInit: { code: PARENT_CODE(), data },
        }));

        let threw: any = null;
        try {
            const r = await dnsResolve(caller(), root.toString(), '🚀🌙.emoji', CATEGORY_WALLET);
            console.log('   full-chain walk:\n' + formatTrace(r));
        } catch (e: any) { threw = e; }
        console.log('   full-chain resolve() threw =', threw && threw.message);
        expect(threw).toBeNull();
    });

    it('a wallet record in the masterchain resolves as a send target', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const h = await register(alice, '🚀🌙', 2, 1007n);
        const mc = new Address(-1, alice.address.hash);
        await setRec(alice, h, CATEGORY_WALLET, walletRecordCell(mc));
        const call = async (address: string, _m: string,
                            args: { subdomain: Buffer; category: bigint }) => {
            const r = await s.bc.runGetMethod(Address.parse(address), 'dnsresolve', [
                { type: 'slice', cell: beginCell().storeBuffer(args.subdomain).endCell() } as any,
                { type: 'int', value: args.category } as any,
            ]);
            return { bits: r.stackReader.readNumber(), data: r.stackReader.readCellOpt() };
        };
        const res = await dnsResolve(call, s.resolver.toString(), '🚀🌙', CATEGORY_WALLET);
        console.log('   masterchain wallet record ->', res.ok, res.address?.toString());
    });

    it('a dns_next_resolver stored under the wallet category', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const evil = await s.bc.treasury('evil');
        const h = await register(alice, '🚀🌙', 2, 1008n);
        const nextRes = beginCell().storeUint(0xba93, 16).storeAddress(evil.address).endCell();
        await setRec(alice, h, CATEGORY_WALLET, nextRes);
        const call = async (address: string, _m: string,
                            args: { subdomain: Buffer; category: bigint }) => {
            const r = await s.bc.runGetMethod(Address.parse(address), 'dnsresolve', [
                { type: 'slice', cell: beginCell().storeBuffer(args.subdomain).endCell() } as any,
                { type: 'int', value: args.category } as any,
            ]);
            return { bits: r.stackReader.readNumber(), data: r.stackReader.readCellOpt() };
        };
        const res = await dnsResolve(call, s.resolver.toString(), '🚀🌙', CATEGORY_WALLET);
        console.log('   next_resolver-under-wallet ->', res.ok, res.reason, res.address?.toString());
        expect(res.ok).toBe(false);
    });
});

// ---------------------------------------------------------------------------
describe('P4 · special categories', () => {
    it('a record written under category 0 is invisible to dnsresolve(.,0)', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const h = await register(alice, '🚀🌙', 2, 1009n);
        const r0 = await setRec(alice, h, 0n, walletRecordCell(alice.address));
        console.log('   category 0 write exit =', exitOf(r0, s.resolver));
        const q = await ask('🚀🌙', 0n);
        console.log('   dnsresolve(.,0) returns dict with', dictSize(q.data), 'entries');
        // does the phantom category-0 record eat a slot?
        let accepted = 0;
        for (let i = 0; i < 10; i++) {
            const r = await setRec(alice, h, 8000n + BigInt(i), walletRecordCell(alice.address));
            if (exitOf(r, s.resolver) === 0) accepted++;
        }
        console.log('   further categories accepted after the cat-0 write =', accepted);
    });

    it('dnsresolve tolerates a negative / oversized category argument', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const h = await register(alice, '🚀🌙', 2, 1010n);
        await setRec(alice, h, CATEGORY_WALLET, walletRecordCell(alice.address));
        for (const cat of [-1n, (1n << 256n) - 1n, 1n << 255n]) {
            try {
                const r = await ask('🚀🌙', cat);
                console.log('   category', cat.toString(16).slice(0, 12), '-> bits', r.bits, 'data', !!r.data);
            } catch (e: any) {
                console.log('   category', cat.toString(16).slice(0, 12), '-> THREW', e.message);
            }
        }
    });
});

// ---------------------------------------------------------------------------
describe('P5 · size bound vs a deduplicated DAG', () => {
    it('a 4-distinct-cell DAG that expands to many nodes when walked naively', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const h = await register(alice, '🚀🌙', 2, 1011n);

        // 4 DISTINCT cells, each full, each referencing the next FOUR times.
        const d = beginCell().storeUint(0, 1023).endCell();
        const c = beginCell().storeUint(0, 1023).storeRef(d).storeRef(d).storeRef(d).storeRef(d).endCell();
        const b = beginCell().storeUint(0, 1023).storeRef(c).storeRef(c).storeRef(c).storeRef(c).endCell();
        const a = beginCell().storeUint(0, 1023).storeRef(b).storeRef(b).storeRef(b).storeRef(b).endCell();

        const walk = (x: Cell): number => 1 + x.refs.reduce((t, r) => t + walk(r), 0);
        console.log('   DAG: distinct cells = 4, naive walk visits', walk(a), 'nodes');

        const r = await setRec(alice, h, 6000n, a);
        console.log('   store 4-cell DAG exit =', exitOf(r, s.resolver));
    });
});

// ---------------------------------------------------------------------------
describe('P6 · a lapsed name keeps its records in the shared resolver forever', () => {
    it('records outlive the name and nothing on chain can evict them', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const h = await register(alice, '🚀🌙', 2, 1012n);
        for (let i = 0; i < 8; i++) await setRec(alice, h, 3300n + BigInt(i), walletRecordCell(alice.address));

        const exp = Number(await num(s.registrar, 'expiryOf', [h]));
        s.bc.now = exp + GRACE + 10 * 365 * 86400;   // ten years past release
        const t = await s.bc.runGetMethod(s.resolver, 'name_term', [{ type: 'int', value: h } as any]);
        const expiresAt = t.stackReader.readNumber();
        const live = t.stackReader.readBoolean();
        console.log('   ten years past release: name_term =', expiresAt, live);
        expect(live).toBe(false);
        // the entry (and its 8 record cells) are still in the resolver's state
        expect(expiresAt).toBeGreaterThan(0);
        const q = await ask('🚀🌙', 0n);
        console.log('   dnsresolve after release: bits =', q.bits, 'data =', !!q.data);
    });
});

// ---------------------------------------------------------------------------
describe('P7 · exotic cells as records', () => {
    it('does SetRecord accept a pruned-branch record, and can any client read it?', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const h = await register(alice, '🚀🌙', 2, 1013n);

        let pruned: Cell | null = null;
        try {
            const b = beginCell()
                .storeUint(1, 8)            // pruned branch type
                .storeUint(1, 8)            // level mask = 1
                .storeBuffer(Buffer.alloc(32, 0xab))   // hash
                .storeUint(1, 16);          // depth
            pruned = new Cell({ exotic: true, bits: b.endCell().bits, refs: [] });
            console.log('   built pruned branch, isExotic =', pruned.isExotic);
        } catch (e: any) {
            console.log('   could not build a pruned branch:', e.message);
        }
        if (!pruned) return;

        // (a) exotic as the record ROOT
        try {
            const r = await setRec(alice, h, 7700n, pruned);
            console.log('   exotic ROOT store exit =', exitOf(r, s.resolver));
        } catch (e: any) { console.log('   exotic ROOT send threw:', e.message); }

        // (b) exotic as a REF inside an ordinary record root
        const wrapped = beginCell().storeUint(0x9fd3, 16).storeRef(pruned).endCell();
        try {
            const r2 = await setRec(alice, h, 7701n, wrapped);
            console.log('   exotic REF store exit =', exitOf(r2, s.resolver));
            const got = await ask('🚀🌙', 7701n);
            console.log('   read back: bits =', got.bits, ' cell =', got.data?.toString().slice(0, 40));
            if (got.data) {
                try { got.data.beginParse(); console.log('   beginParse ok'); }
                catch (e: any) { console.log('   beginParse THREW:', e.message); }
            }
        } catch (e: any) { console.log('   exotic REF send threw:', e.message); }
    });
});

// ---------------------------------------------------------------------------
describe('P8 · measured permanent state cost per name', () => {
    let uniq = 0;
    /** 4 DISTINCT full cells — the largest record SetRecord accepts. */
    function maxRecord(): Cell {
        const d = beginCell().storeUint(BigInt(++uniq), 64).storeUint(0, 959).endCell();
        const c = beginCell().storeUint(BigInt(++uniq), 64).storeUint(0, 959).storeRef(d).endCell();
        const b = beginCell().storeUint(BigInt(++uniq), 64).storeUint(0, 959).storeRef(c).endCell();
        return beginCell().storeUint(BigInt(++uniq), 64).storeUint(0, 959).storeRef(b).endCell();
    }
    function distinctCells(root: Cell): number {
        const seen = new Set<string>();
        const walk = (c: Cell) => {
            const k = c.hash().toString('hex');
            if (seen.has(k)) return;
            seen.add(k);
            for (const r of c.refs) walk(r);
        };
        walk(root);
        return seen.size;
    }
    async function resolverStateCells(): Promise<number> {
        const acc: any = (await s.bc.getContract(s.resolver)).account;
        const data = acc?.account?.storage?.state?.state?.data as Cell | undefined;
        return data ? distinctCells(data) : -1;
    }

    it('measures cells added per name at 8 max-size records, then extrapolates', async () => {
        await stack('300');
        const base = await resolverStateCells();
        const marks: number[] = [];
        for (let n = 0; n < 3; n++) {
            const who = await s.bc.treasury('bulk' + n);
            const name = ['🚀🌙🔥🐍💎🌟', '🥇🎯🎪🎨🎭🎬', '🍕🍔🌮🍜🍣🍱'][n];
            const h = await register(who, name, 6, 40000n + BigInt(n));
            for (let i = 0; i < 8; i++) {
                const r = await setRec(who, h, 100n + BigInt(i), maxRecord());
                if (exitOf(r, s.resolver) !== 0) throw new Error('record rejected: ' + exitOf(r, s.resolver));
            }
            marks.push(await resolverStateCells());
        }
        const perName = (marks[2] - base) / 3;
        console.log('   resolver state cells: base', base, '->', marks.join(' -> '));
        console.log('   cells per fully-loaded name =', perName);
        console.log('   names needed to reach max_acc_state_cells (65536) =', Math.ceil((65536 - base) / perName));
        console.log('   cost at the 1.5 GRAM Common floor =',
                    Math.ceil((65536 - base) / perName) * 1.5, 'GRAM (one year, never renewed)');
        expect(perName).toBeGreaterThan(0);
    });
});

// ---------------------------------------------------------------------------
describe('P9 · the one poisoned shape that does NOT crash: anycast rewrite', () => {
    it('resolve() returns ok=true for an address that is not the record 256 bits', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const h = await register(alice, '🚀🌙', 2, 1014n);

        // addr_std$10 anycast:(depth=8, rewrite_pfx=0xFF) workchain:0 address:alice
        const rec = beginCell()
            .storeUint(0x9fd3, 16)
            .storeUint(0b10, 2).storeBit(true)     // addr_std, anycast present
            .storeUint(8, 5).storeUint(0xff, 8)    // depth=8, rewrite_pfx=0xFF
            .storeInt(0, 8)                        // workchain 0
            .storeBuffer(alice.address.hash)       // the literal 256 bits
            .storeUint(0, 8)                       // flags
            .endCell();
        const w = await setRec(alice, h, CATEGORY_WALLET, rec);
        console.log('   store anycast wallet record exit =', exitOf(w, s.resolver));

        const call = async (address: string, _m: string,
                            args: { subdomain: Buffer; category: bigint }) => {
            const r = await s.bc.runGetMethod(Address.parse(address), 'dnsresolve', [
                { type: 'slice', cell: beginCell().storeBuffer(args.subdomain).endCell() } as any,
                { type: 'int', value: args.category } as any,
            ]);
            return { bits: r.stackReader.readNumber(), data: r.stackReader.readCellOpt() };
        };
        const res = await dnsResolve(call, s.resolver.toString(), '🚀🌙', CATEGORY_WALLET);
        console.log('   record literal 256 bits :', alice.address.hash.toString('hex'));
        console.log('   resolve() ok            :', res.ok);
        console.log('   resolve() address hash  :', res.address?.hash.toString('hex'));
        console.log('   same?                   :', res.address?.equals(alice.address));
        expect(res.ok).toBe(true);
        expect(res.address!.equals(alice.address)).toBe(true);
    });
});
