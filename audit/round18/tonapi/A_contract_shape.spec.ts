// R18 · tonapi — IS THE CONTRACT SIDE ACTUALLY tonapi-SHAPED?
//
// One gate, run against contracts/*.tolk AS BUILT, covering every place where
// tonkeeper/tongo's decoders will refuse or crash on an answer that a human
// would call correct. The five predicates transcribed here were read out of
// tonkeeper/tongo and tonkeeper/opentonapi source, not paraphrased:
//
//   abi/get_methods.go        DecodeGetNftDataResult is a STACK-SHAPE GATE that
//                             runs BEFORE any unmarshalling. Slots 2 and 3 must
//                             be VmStkSlice and slot 4 VmStkCell, or the answer
//                             is "can not decode outputs" — not a degraded read,
//                             NO read, and the account stops being an NFT.
//   abi/inspect.go            an interface is detected only from ZERO-ARGUMENT
//                             get methods, so `nft_item` rests entirely on
//                             get_nft_data and `nft_collection` entirely on
//                             get_collection_data.
//   pkg/api/emulation.go:337  `verified` == the collection's
//                             get_nft_address_by_index(index) equals the item's
//                             own address.
//   contract/dns/dns.go:89-95 a null result is wrapped in ErrNotResolved -> 404.
//                        :96  resolved_bits & 0b111 != 0 -> 404.
//                        :102 a FULL match unmarshals tlb.DNSRecordSet and
//                             returns that error RAW -> HTTP 500.
//                        :127 a PARTIAL match continues with
//                             dom[resolved_bits/8:] and NO length check, so
//                             over-reporting is a Go slice-out-of-range PANIC.
//
// Everything below is measured on a real registered name, on an unminted item,
// and on an AdoptItem-repaired item, because those are three different storage
// shapes and only one of them was ever the happy path.
import { describe, it, expect } from 'vitest';
import { beginCell, Address, Cell } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    stack, wireCollection, register, GRAM, R18Stack,
    readNftDataStrict, readNftDataLenient, stackKinds, TONGO_NFT_STACK, isAddrNone,
    dnsresolveRaw, tongoVerdict, nonceOf, short, ITEM_CODE, CATEGORY_WALLET, callGet,
} from '../item/_r18';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { adoptItemBody, ADOPT_ITEM_MIN_VALUE, regNameHash } from '../../../wrappers/EmojiRegistrarV4';
import {
    itemInitStateCell, itemSetRecordBody, lockHandoverBody, setResolverBody,
} from '../../../wrappers/EmojiNft';

const NAME = '\u{1F680}\u{1F319}';        // 🚀🌙
const NAME2 = '\u{1F680}\u{1F41B}';       // 🚀🐛

/** tongo's DecodeGetCollectionDataResult gate: [int, cell, slice]. */
const TONGO_COLLECTION_STACK = ['VmStkTinyInt', 'VmStkCell', 'VmStkSlice'];

const walletRecord = (a: Address) =>
    beginCell().storeUint(0x9fd3, 16).storeAddress(a).storeUint(0, 8).endCell();

/** "\0" + label + "\0" — what a zone-table client (tonapi, MyTonWallet) sends. */
const zoneQuery = (label: string) =>
    Buffer.concat([Buffer.from([0]), Buffer.from(label, 'utf8'), Buffer.from([0])]);

/** "\0emoji\0" + label + "\0" — what a root-walking client sends. */
const rootQuery = (label: string) =>
    Buffer.concat([Buffer.from('\0emoji\0', 'utf8'), Buffer.from(label, 'utf8'), Buffer.from([0])]);

async function rawStack(s: R18Stack, addr: Address, method: string, args: any[] = []) {
    const r = await s.bc.runGetMethod(addr, method, args as any);
    return { exit: r.exitCode, kinds: stackKinds(r.stack as any[]), stack: r.stack as any[] };
}

// ===========================================================================
describe('T1 — get_nft_data survives tongo\'s stack-shape gate in all three item states', () => {

    it('MINTED — the happy path, slots 3 and 4 are a real slice and a real cell', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { h, item } = await register(s, NAME, 2, alice);

        const raw = await rawStack(s, item, 'get_nft_data');
        console.log(`\n  minted      stack kinds : ${raw.kinds.join(' ')}`);
        expect(raw.exit).toBe(0);
        expect(raw.kinds).toEqual(TONGO_NFT_STACK);

        const strict = await readNftDataStrict(s.bc, item);
        expect(strict.ok).toBe(true);
        expect(strict.value!.init).toBe(true);
        expect(strict.value!.owner!.toString()).toBe(alice.address.toString());
        expect(strict.value!.index).toBe(h);
    });

    it('UNMINTED — an item shell with no owner still answers a SLICE, not a TVM null', async () => {
        // The permissionless 0.06 GRAM shell: a correct item account at a name's
        // derived address, holding owner == null. Before the fix this returned
        // VmStkNull in slot 3 and tongo stopped seeing an NFT at all.
        const s = await stack(false);
        const mallory = await s.bc.treasury('mallory');
        const h = regNameHash(NAME);
        const item = s.itemAddr(h);
        await s.bc.sendMessage(internal({
            from: mallory.address, to: item, value: GRAM('0.06'), body: beginCell().endCell(),
            stateInit: { code: ITEM_CODE(), data: itemInitStateCell(h, s.collection) },
        }));

        const raw = await rawStack(s, item, 'get_nft_data');
        console.log(`  unminted    stack kinds : ${raw.kinds.join(' ')}`);
        expect(raw.exit).toBe(0);
        expect(raw.kinds).toEqual(TONGO_NFT_STACK);

        // slot 3 is addr_none b{00} — a first-class arm of tlb.MsgAddress, which
        // is what makes it decodable where a null is not.
        const ownerSlice: Cell = raw.stack[3].cell;
        expect(isAddrNone(ownerSlice)).toBe(true);
        console.log(`  unminted    owner slot  : addr_none (2 zero bits, 0 refs) — decodes as MsgAddress`);
        // slot 4 must be a CELL, not a null. It is legitimately empty.
        expect(raw.stack[4].cell.bits.length).toBe(0);
        expect(raw.stack[4].cell.refs.length).toBe(0);

        const lenient = await readNftDataLenient(s.bc, item);
        expect(lenient.ok).toBe(true);
        expect(lenient.value!.init).toBe(false);
        expect(lenient.value!.owner).toBe(null);

        // MEASURED AND REPORTED AS-IS, because it is easy to read the wrong
        // lesson from it: @ton/core's readAddress() ALSO throws on addr_none
        // ("Invalid address: 0"), since it only accepts addr_std. That reader is
        // the non-conformant party — TEP-62 types owner_address as MsgAddress,
        // of which addr_none is an arm, and Go's tlb.MsgAddress (tlb/messages.go
        // :315) decodes it cleanly. The load-bearing property is the tongo stack
        // gate above, which is what decides whether tonapi sees an NFT at all.
        const strict = await readNftDataStrict(s.bc, item);
        console.log(`  @ton/core readAddress() : ${strict.ok ? 'ok' : strict.error}` +
            `  <- strictly a @ton/core limitation, not a tongo one`);
        expect(strict.ok).toBe(false);
    });

    it('ADOPT-REPAIRED — the item AdoptItem brought back into the issuance', async () => {
        const s = await stack(false);              // registrar not wired: nothing mints
        const alice = await s.bc.treasury('alice');
        const { h, item } = await register(s, NAME2, 2, alice);

        const before = await s.bc.getContract(item);
        expect(before.accountState?.type ?? 'uninit').toBe('uninit');

        await wireCollection(s);
        await alice.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.2'),
            body: adoptItemBody(h) });

        const raw = await rawStack(s, item, 'get_nft_data');
        console.log(`  adopted     stack kinds : ${raw.kinds.join(' ')}   nonce ${await nonceOf(s.bc, item)}`);
        expect(raw.exit).toBe(0);
        expect(raw.kinds).toEqual(TONGO_NFT_STACK);

        const strict = await readNftDataStrict(s.bc, item);
        expect(strict.ok).toBe(true);
        expect(strict.value!.init).toBe(true);
        expect(strict.value!.index).toBe(h);
        expect(strict.value!.owner!.toString()).toBe(alice.address.toString());
        expect(strict.value!.collection!.toString()).toBe(s.collection.toString());
        // the content cell must be a real cell in slot 4, not an empty stand-in
        expect(strict.value!.content).toBeTruthy();
    });
});

// ===========================================================================
describe('T2 — get_collection_data is the three-slot, non-null stack tongo requires', () => {

    it('[VmStkTinyInt, VmStkCell, VmStkSlice] with next_item_index = -1', async () => {
        const s = await stack();
        const raw = await rawStack(s, s.collection, 'get_collection_data');
        console.log(`\n  get_collection_data     : ${raw.kinds.join(' ')}`);
        expect(raw.exit).toBe(0);
        expect(raw.kinds).toEqual(TONGO_COLLECTION_STACK);

        const r = await s.bc.runGetMethod(s.collection, 'get_collection_data', []);
        const next = r.stackReader.readNumber();
        const content = r.stackReader.readCell();          // throws on a null
        const owner = r.stackReader.readAddress();         // throws on a null
        console.log(`  next_item_index         : ${next}   (-1 = non-sequential; ours is the name hash)`);
        console.log(`  owner                   : ${short(owner)}`);
        expect(next).toBe(-1);
        expect(content).toBeTruthy();
        expect(owner).toBeTruthy();
    });

    it('the gate holds on a collection that has minted NOTHING', async () => {
        // An empty collection is the state tonapi first sees, and it is the one
        // most likely to hold a null somewhere nobody looked.
        const s = await stack(false);
        const raw = await rawStack(s, s.collection, 'get_collection_data');
        console.log(`  empty collection        : ${raw.kinds.join(' ')}`);
        expect(raw.exit).toBe(0);
        expect(raw.kinds).toEqual(TONGO_COLLECTION_STACK);
    });
});

// ===========================================================================
describe('T3 — the `verified` round-trip closes, exactly the way tonapi closes it', () => {

    it('item.index -> collection.get_nft_address_by_index -> the item\'s own address', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { h, item } = await register(s, NAME, 2, alice);

        // Step 1: read the index off the ITEM, as tonapi does (256-bit, from the
        // stack — never from the API's lossy int64 rendering of it).
        const nft = await readNftDataStrict(s.bc, item);
        const index = nft.value!.index;
        expect(index).toBe(h);

        // Step 2: ask the COLLECTION where that index lives.
        const r = await s.bc.runGetMethod(s.collection, 'get_nft_address_by_index',
            [{ type: 'int', value: index } as any]);
        const claimed = r.stackReader.readAddress();

        console.log(`\n  index                   : 0x${index.toString(16).slice(0, 16)}… (256 bits)`);
        console.log(`  collection claims        : ${short(claimed)}`);
        console.log(`  item actually at         : ${short(item)}`);
        expect(claimed.toString()).toBe(item.toString());
        console.log(`  verified                 : TRUE`);
    });

    it('and it closes for an item the collection has never minted', async () => {
        // `verified` is a pure derivation, so it must hold before indexing and
        // before minting — otherwise a fresh name renders as a fake NFT for as
        // long as the mint takes to land.
        const s = await stack();
        const h = regNameHash(NAME2);
        const r = await s.bc.runGetMethod(s.collection, 'get_nft_address_by_index',
            [{ type: 'int', value: h } as any]);
        expect(r.stackReader.readAddress().toString()).toBe(s.itemAddr(h).toString());
    });

    it('a WRONG index does not name our item — the check has discriminating power', async () => {
        const s = await stack();
        const h = regNameHash(NAME);
        const r = await s.bc.runGetMethod(s.collection, 'get_nft_address_by_index',
            [{ type: 'int', value: h + 1n } as any]);
        expect(r.stackReader.readAddress().toString()).not.toBe(s.itemAddr(h).toString());
    });
});

// ===========================================================================
describe('T4 — dnsresolve never emits the shape that makes tonapi answer 500', () => {

    it('every reachable answer, classified by the real dns.go control flow', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { h, item } = await register(s, NAME, 2, alice);

        const rows: Array<{ where: string; q: string; bits: number; kind: string; http: number; why: string }> = [];
        const probe = async (where: string, at: Address, label: string, q: Buffer, cat: bigint) => {
            const r = await dnsresolveRaw(s.bc, at, q, cat);
            const v = r.exit === 0
                ? tongoVerdict(r.bits, r.kind!, r.cell, q.length)
                : { http: 404 as const, why: `exit ${r.exit} -> "method execution failed" -> ErrNotResolved` };
            rows.push({ where, q: label, bits: r.bits, kind: r.kind ?? '-', http: v.http, why: v.why });
            return { r, v };
        };

        // --- the zone-table walk: collection then item -----------------------
        await probe('collection', s.collection, '\\0<name>\\0', zoneQuery(NAME), 0n);
        await probe('collection', s.collection, '\\0emoji\\0<name>\\0', rootQuery(NAME), 0n);
        await probe('collection', s.collection, '\\0 (the zone itself)', Buffer.from([0]), 0n);
        await probe('item', item, '\\0 (no records set)', Buffer.from([0]), 0n);
        await probe('item', item, '\\0 (wallet category)', Buffer.from([0]), CATEGORY_WALLET);

        // now give the name a record and re-probe the full-match path
        await alice.send({ to: item, value: GRAM('0.3'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecord(alice.address) }) });
        await probe('item', item, '\\0 (1 record, cat 0)', Buffer.from([0]), 0n);
        await probe('item', item, '\\0 (1 record, wallet)', Buffer.from([0]), CATEGORY_WALLET);
        await probe('item', item, '\\0 (1 record, unknown cat)', Buffer.from([0]), 0xdeadn);

        // and a name that does not exist
        await probe('collection', s.collection, '\\0<unregistered>\\0', zoneQuery(NAME2), 0n);
        await probe('item', s.itemAddr(regNameHash(NAME2)), '\\0 (never minted)', Buffer.from([0]), 0n);

        console.log('\n  where       query                       bits  slot1          http  why');
        for (const r of rows) {
            console.log(`  ${r.where.padEnd(11)} ${r.q.padEnd(26)} ${String(r.bits).padStart(4)}  ` +
                `${r.kind.padEnd(14)} ${String(r.http).padStart(4)}  ${r.why}`);
        }

        // THE ASSERTION THAT MATTERS: no path produces a 500.
        for (const r of rows) expect(r.http).not.toBe(500);
        // and at least one 200 and one 404, or the table proves nothing
        expect(rows.some((r) => r.http === 200)).toBe(true);
        expect(rows.some((r) => r.http === 404)).toBe(true);
    });

    it('the 500 shape is unrepresentable: deleting the last record nulls the dict', async () => {
        // (bits, EMPTY CELL) is the one lethal answer — tongo takes the
        // full-match branch, tries to unmarshal tlb.DNSRecordSet, fails with
        // "not enough bits", and that error is returned RAW rather than wrapped
        // in ErrNotResolved. Only an empty dict root can produce it, so the
        // property to prove is that an empty dict root cannot exist.
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { item } = await register(s, NAME, 2, alice);

        await alice.send({ to: item, value: GRAM('0.3'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecord(alice.address) }) });
        const withOne = await dnsresolveRaw(s.bc, item, Buffer.from([0]), 0n);
        expect(withOne.kind).toBe('VmStkCell');

        await alice.send({ to: item, value: GRAM('0.3'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: null }) });
        const withNone = await dnsresolveRaw(s.bc, item, Buffer.from([0]), 0n);
        console.log(`\n  after deleting the last record : bits=${withNone.bits} slot1=${withNone.kind}`);
        expect(withNone.kind).toBe('VmStkNull');
        expect(tongoVerdict(withNone.bits, withNone.kind!, withNone.cell, 1).http).toBe(404);
    });
});

// ===========================================================================
describe('T5 — resolved_bits is byte-aligned and never exceeds the query', () => {

    it('at every query length, at both hops, for registered and unregistered names', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { item } = await register(s, NAME, 2, alice);

        const probes: Array<{ at: Address; where: string; q: Buffer; label: string }> = [];
        for (const label of [NAME, NAME2, '\u{1F680}', '\u{1F1EC}\u{1F1E7}', '\u{260E}\u{FE0F}\u{1F680}']) {
            probes.push({ at: s.collection, where: 'collection', q: zoneQuery(label), label: `\\0${label}\\0` });
            probes.push({ at: s.collection, where: 'collection', q: rootQuery(label), label: `\\0emoji\\0${label}\\0` });
        }
        for (let n = 1; n <= 8; n++) {
            probes.push({ at: item, where: 'item', q: Buffer.alloc(n), label: `${n} zero bytes` });
        }
        probes.push({ at: s.collection, where: 'collection', q: Buffer.alloc(0), label: 'empty' });
        probes.push({ at: item, where: 'item', q: Buffer.alloc(0), label: 'empty' });

        let checked = 0;
        for (const p of probes) {
            const r = await dnsresolveRaw(s.bc, p.at, p.q, 0n);
            if (r.exit !== 0) continue;                 // a throw is a clean 404 upstream
            checked++;
            // dns.go:96 — a non-multiple of 8 is rejected outright
            expect(r.bits % 8).toBe(0);
            // dns.go:127 — dom[bits/8:] with NO length check. Over-reporting is a
            // Go slice-out-of-range PANIC, i.e. a 500 with a stack trace.
            expect(r.bits / 8).toBeLessThanOrEqual(p.q.length);
            expect(r.bits).toBeGreaterThanOrEqual(0);
        }
        console.log(`\n  ${checked} dnsresolve answers, all byte-aligned and all within the query length`);
        expect(checked).toBeGreaterThan(10);
    });

    it('a RAGGED (non-byte-aligned) slice throws rather than reporting ragged bits', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { item } = await register(s, NAME, 2, alice);
        for (const [where, at] of [['collection', s.collection], ['item', item]] as Array<[string, Address]>) {
            const ragged = beginCell().storeUint(0, 4).endCell();     // 4 bits
            let exit = 0;
            try {
                // @ton/sandbox THROWS on a non-zero get-method exit rather than
                // returning it, so the refusal has to be caught to be measured.
                const r = await s.bc.runGetMethod(at, 'dnsresolve',
                    [{ type: 'slice', cell: ragged } as any, { type: 'int', value: 0n } as any]);
                exit = r.exitCode;
            } catch (e: any) {
                const m = /exit_code:\s*(-?\d+)/.exec(e.message ?? '');
                exit = m ? Number(m[1]) : -1;
            }
            console.log(`  ${where.padEnd(11)} 4-bit slice -> exit ${exit}` +
                ` (ERR_BAD_SUBDOMAIN; tongo turns "method execution failed" into ErrNotResolved -> 404)`);
            expect(exit).not.toBe(0);
        }
    });
});

// ===========================================================================
describe('T6 — the interface gate: every method tonapi keys on is ZERO-ARGUMENT', () => {

    it('get_nft_data and get_collection_data take no arguments and exit 0', async () => {
        // abi/inspect.go only calls no-argument methods, so an interface can only
        // ever rest on those. This is why tonapi's own `dns` interface is
        // undetectable (dnsresolve takes two arguments) and why nft_item rests
        // entirely on get_nft_data.
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { item } = await register(s, NAME, 2, alice);

        for (const [addr, method, where] of [
            [item, 'get_nft_data', 'item'],
            [s.collection, 'get_collection_data', 'collection'],
        ] as Array<[Address, string, string]>) {
            const r = await callGet(s.bc, addr, method, []);
            expect(r.ok).toBe(true);
        }

        // and the project-specific gates named in patches/tongo-abi-emojiverse.xml
        for (const [addr, method] of [
            [item, 'get_name_record'], [item, 'get_tier'],
            [item, 'get_name_data'], [item, 'get_records'],
            [s.collection, 'handover'], [s.collection, 'collection_resolver'],
            [s.collection, 'minter'],
            [s.registrar, 'contractInfo'], [s.registrar, 'traction'],
            [s.registrar, 'maxEmojiCount'],
        ] as Array<[Address, string]>) {
            const r = await callGet(s.bc, addr, method, []);
            if (!r.ok) console.log(`  !! ${method} -> ${r.error}`);
            expect(r.ok).toBe(true);
        }
        console.log('\n  all 12 interface-gating get methods answer with no arguments');
    });

    it('FINDING — the ITEM keeps the no-null house rule; the COLLECTION does not, '
        + 'and the ABI schema has to declare those slots nullable', async () => {
        // The house rule the item follows: no optional address ever leaves a
        // get-method as a TVM null, because a reader that succeeds on the TEP-62
        // method and then falls over on a project-specific one is the worse of
        // the two failures — nobody is testing for it.
        //
        // The COLLECTION's staged-handover getters do NOT follow it: an
        // unstaged `address?` slot comes back VmStkNull. That is measured here
        // rather than asserted away, because it has a concrete consequence for
        // this round's deliverable: tongo generates a stack-shape precheck from
        // the ABI schema, and a slot declared `<slice>msgaddress</slice>` that
        // arrives as VmStkNull fails it — which would mean the
        // `emojiverse_nft_collection` INTERFACE IS NEVER DETECTED.
        //
        // The fix that ships is in the schema, not the contract:
        // `nullable="true"` generates `!= "VmStkSlice" && != "VmStkNull"`,
        // exactly as nft_sale.xml:83 already does for nft_owner_address.
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { item } = await register(s, NAME, 2, alice);

        const measured: Record<string, number> = {};
        for (const [addr, method, where] of [
            [item, 'get_nft_data', 'item'], [item, 'get_name_data', 'item'],
            [item, 'get_name_record', 'item'], [item, 'get_tier', 'item'],
            [s.collection, 'get_collection_data', 'collection'],
            [s.collection, 'handover', 'collection'],
            [s.collection, 'collection_resolver', 'collection'],
            [s.collection, 'minter', 'collection'],
            [s.registrar, 'contractInfo', 'registrar'],
            [s.registrar, 'traction', 'registrar'],
            [s.registrar, 'maxEmojiCount', 'registrar'],
        ] as Array<[Address, string, string]>) {
            const raw = await rawStack(s, addr, method);
            measured[method] = raw.kinds.filter((k) => k === 'VmStkNull').length;
            console.log(`  ${where.padEnd(11)} ${method.padEnd(22)} ${raw.kinds.join(' ')}`);
        }

        // The item and the TEP-62 surface must be null-free — that is the fix
        // this round shipped and it must not regress.
        expect(measured['get_nft_data']).toBe(0);
        expect(measured['get_name_data']).toBe(0);
        expect(measured['get_name_record']).toBe(0);
        expect(measured['get_tier']).toBe(0);
        expect(measured['get_collection_data']).toBe(0);
        expect(measured['minter']).toBe(0);
        // …and the registrar gates in the ABI schema must be too.
        expect(measured['contractInfo']).toBe(0);
        expect(measured['traction']).toBe(0);
        expect(measured['maxEmojiCount']).toBe(0);

        // These two are the known, pinned exceptions. If a contract change ever
        // makes them null-free, this test fails and the `nullable="true"`
        // attributes in the schema can be dropped.
        expect(measured['handover']).toBe(2);              // pendingAdmin, pendingMinter
        expect(measured['collection_resolver']).toBe(1);   // pendingResolver

        // And the schema must already declare exactly those slots nullable.
        const xml = readFileSync(fileURLToPath(
            new URL('../../../integration/tonapi/patches/tongo-abi-emojiverse.xml', import.meta.url)), 'utf-8');
        for (const slot of ['pending_admin', 'pending_minter', 'pending_resolver']) {
            expect(xml).toMatch(new RegExp(`<slice name="${slot}" nullable="true">msgaddress</slice>`));
        }
        console.log('\n  schema declares pending_admin / pending_minter / pending_resolver nullable');
    });

    it('a STAGED optional address reads back as a real slice — the null means absence', async () => {
        // The control that stops the previous test being read as "these getters
        // are broken". The null is ABSENCE. Stage something and the same slot
        // becomes a VmStkSlice, so `nullable="true"` is widening the accepted
        // set rather than papering over a wrong type.
        const s = await stack();
        const bob = await s.bc.treasury('bob');
        await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: lockHandoverBody() });
        await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(bob.address) });
        const raw = await rawStack(s, s.collection, 'collection_resolver');
        console.log(`  collection_resolver after SetResolver : ${raw.kinds.join(' ')}`);
        expect(raw.kinds[1]).toBe('VmStkSlice');
    });
});
