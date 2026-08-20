// verify_3.spec.ts — ADVERSARIAL VERIFICATION of the claim:
//
//   "Repointing the zone does not migrate anything: the documented one-message
//    resolver upgrade takes every existing name dark and silently drops every
//    holder's records."
//
// Three experiments, all against the prebuilt build/*.boc.b64:
//
//   A. REPRODUCE. Point the zone at a freshly-deployed EMPTY record contract.
//      Does a live name go dark?
//   B. THE SAME UPGRADE, DONE PROPERLY. A resolver's entire state — including
//      the whole `names` dict — is ONE cell. Deploy the successor with that cell
//      as its state-init data (which is what "ship a resolver v2" means on TON,
//      since neither contract has set_code) and send the SAME single SetResolver.
//      Does the name still resolve? Did any item get touched?
//   C. IS ANYTHING LOST? v1 is not mutated by a repoint. Point back at it —
//      one message — and see whether the holder's record is still there, both
//      before and after a permissionless heal has been fired at the new zone.
//
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell, beginCell, contractAddress } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { deployStack, GRAM, Stack, RES_CODE } from '../_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../../wrappers/EmojiRegistrarV4';
import { setResolverBody, resyncOwnerBody , announceMinterBody } from '../../wrappers/EmojiNft';
import {
    setRecordBody, walletRecordCell, resolverStorageCell, CATEGORY_WALLET,
} from '../../wrappers/EmojiResolverV2';
import { resolve } from '../../wrappers/tonDnsClient';

const NAME = '\u{1F680}\u{1F319}';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let other: SandboxContract<TreasuryContract>;   // a distinct admin, to fork an address
let bystander: SandboxContract<TreasuryContract>;

async function ask(at: Address, bytes: Buffer, category: bigint = CATEGORY_WALLET) {
    const r = await s.bc.runGetMethod(at, 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(bytes).endCell() } as any,
        { type: 'int', value: category } as any,
    ]);
    if (r.exitCode !== 0) return { bits: -1, data: null as Cell | null, exit: r.exitCode };
    const e: any = r.stack[1];
    return { bits: Number((r.stack[0] as any).value), data: (e?.type === 'cell' ? e.cell : null), exit: 0 };
}

const client = async (address: string, _m: string,
                      args: { subdomain: Buffer; category: bigint }) => {
    const r = await ask(Address.parse(address), args.subdomain, args.category);
    if (r.exit !== 0) throw new Error(`exit_code ${r.exit}`);
    return { bits: r.bits, data: r.data };
};

async function zonePointer(): Promise<Address> {
    const r = await s.bc.runGetMethod(s.collection, 'collection_resolver', []);
    return r.stackReader.readAddress();
}

async function nameOwnerOn(res: Address, nameHash: bigint): Promise<Address | null> {
    const r = await s.bc.runGetMethod(res, 'name_owner', [{ type: 'int', value: nameHash } as any]);
    return r.stackReader.readAddressOpt();
}

async function walk() {
    return await resolve(client, s.collection.toString(), NAME);
}

async function registerToAlice() {
    const nameHash = regNameHash(NAME);
    const salt = 0xf00dn;
    const content = uriSuffixCell(NAME);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
    s.bc.now! += 120;
    await alice.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash, salt, emojiCount: 2, numYears: 1, newOwner: alice.address,
            name: NAME, content,
            signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, 4102444800, s.registrar, alice.address) }) });
    await alice.send({ to: s.resolver, value: GRAM('0.1'),
        body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
            record: walletRecordCell(alice.address) }) });
    return nameHash;
}

/** The live storage cell of a deployed contract, exactly as the chain holds it. */
async function liveData(at: Address): Promise<Cell> {
    const c = await s.bc.getContract(at);
    const st: any = c.accountState;
    expect(st?.type, 'contract must be active').toBe('active');
    return st.state.data as Cell;
}

/** Deploy a record contract at `data` and return its address. */
async function deployResolverWith(data: Cell): Promise<Address> {
    const addr = contractAddress(0, { code: RES_CODE(), data });
    await s.bc.sendMessage(internal({
        from: s.admin.address, to: addr, value: GRAM('5'),
        body: beginCell().endCell(), stateInit: { code: RES_CODE(), data },
    }));
    return addr;
}

/** How many messages the whole system processed, so "one message" can be counted. */
function txCount(res: any): number {
    return res.transactions.length;
}

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    other = await s.bc.treasury('other');
    bystander = await s.bc.treasury('bystander');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(s.resolver) });
});

// ===========================================================================
describe('A · REPRODUCTION — repointing at a BLANK record contract', () => {
    it('does take the name dark, exactly as claimed', async () => {
        const nameHash = await registerToAlice();
        const live = await walk();
        expect(live.ok, live.reason).toBe(true);
        expect(live.address!.toString()).toBe(alice.address.toString());

        // an EMPTY successor: same code, our registrar, a different admin purely
        // so the (code,data) pair — and therefore the address — differs from v1.
        const blank = await deployResolverWith(
            resolverStorageCell({ admin: other.address, registrar: s.registrar }));
        expect(blank.toString()).not.toBe(s.resolver.toString());
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(blank) });
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(blank) });

        expect((await zonePointer()).toString()).toBe(blank.toString());
        const after = await walk();
        expect(after.ok).toBe(false);
        expect(after.hops[1].resolvedBits).toBe(0);
        expect(await nameOwnerOn(blank, nameHash)).toBeNull();
        // So the arithmetic is not in dispute: a record contract that holds no
        // records answers for no names. The question is whether that is what the
        // documented upgrade does.
    });
});

// ===========================================================================
// B. THE SAME ONE-MESSAGE UPGRADE, WITH THE SUCCESSOR BUILT THE WAY A RESOLVER
//    v2 IS ACTUALLY BUILT.
//
// Neither contract has set_code, so "resolver v2" is necessarily a NEW address:
// new code, and a data cell the deployer chooses. ResolverStorage is
// {admin, registrar, handover-ref, names-dict} — the entire `names` dict,
// every owner binding and every record, is ONE cell in that state, publicly
// readable from v1's account state. A successor deployed with it inherits the
// whole namespace before it ever receives a message.
//
// Here v2 is deployed with v1's LIVE storage cell, with only `admin` changed so
// the address forks (a real v2 forks on the code hash instead, and would not
// even need that). Then: the one SetResolver.
// ===========================================================================
describe('B · the successor carries the state — the one-message upgrade works', () => {
    it('one SetResolver, and the name resolves through v2 with the record intact', async () => {
        const nameHash = await registerToAlice();
        expect((await walk()).address!.toString()).toBe(alice.address.toString());

        // ---- snapshot v1's storage and fork it into v2 -------------------
        const snap = liveData; // (named for the trace)
        const d = (await snap(s.resolver)).beginParse();
        d.loadAddress();                       // admin (replaced below)
        const registrar = d.loadAddress();     // unchanged: same registrar
        const handover = d.loadRef();
        expect(registrar.toString()).toBe(s.registrar.toString());
        const v2data = beginCell()
            .storeAddress(other.address)       // the ONLY difference from v1
            .storeAddress(registrar)
            .storeRef(handover)
            .storeSlice(d)                     // ...the entire `names` dict
            .endCell();
        const v2 = await deployResolverWith(v2data);
        expect(v2.toString(), 'a genuinely different contract').not.toBe(s.resolver.toString());

        // the successor already answers for the name, before any sync at all
        expect((await nameOwnerOn(v2, nameHash))!.toString()).toBe(alice.address.toString());

        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(v2) });

        // ---- THE ONE MESSAGE --------------------------------------------
        const itemAddr = s.itemAddr(nameHash);
        const before = await liveData(itemAddr);
        const res = await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: setResolverBody(v2) });
        expect(txCount(res), 'one inbound tx, no fan-out, no per-item work')
            .toBeLessThanOrEqual(2);
        expect((await liveData(itemAddr)).hash().toString('hex'),
            'not a single item was touched').toBe(before.hash().toString('hex'));

        // ---- the whole zone came with it --------------------------------
        expect((await zonePointer()).toString()).toBe(v2.toString());
        const after = await walk();
        expect(after.hops.map(h => h.resolver)).toEqual([s.collection.toString(), v2.toString()]);
        expect(after.ok, after.reason).toBe(true);
        expect(after.address!.toString(), 'alice\'s wallet record survived the migration')
            .toBe(alice.address.toString());

        // and alice still owns it on v2: she can write records there.
        await alice.send({ to: v2, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(bystander.address) }) });
        expect((await walk()).address!.toString()).toBe(bystander.address.toString());
    });
});

// ===========================================================================
// C. IS ANYTHING DESTROYED?
// ===========================================================================
describe('C · a blank-successor repoint destroys nothing and is one message from undone', () => {
    it('v1 still holds the record, and pointing back restores it in one message', async () => {
        const nameHash = await registerToAlice();
        const blank = await deployResolverWith(
            resolverStorageCell({ admin: other.address, registrar: s.registrar }));
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(blank) });
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(blank) });
        expect((await walk()).ok, 'dark').toBe(false);

        // v1 was never written to. Its record is exactly where it was.
        const direct = await ask(s.resolver,
            Buffer.concat([Buffer.from(NAME, 'utf8'), Buffer.from([0])]));
        expect(direct.bits).toBeGreaterThan(0);
        expect(direct.data).not.toBeNull();

        // ONE message back.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(s.resolver) });
        const back = await walk();
        expect(back.ok, back.reason).toBe(true);
        expect(back.address!.toString()).toBe(alice.address.toString());
        expect(await nameOwnerOn(s.resolver, nameHash)).not.toBeNull();
    });

    it('even after the permissionless heal fires at the new zone, v1 keeps the record', async () => {
        const nameHash = await registerToAlice();
        const blank = await deployResolverWith(
            resolverStorageCell({ admin: other.address, registrar: s.registrar }));
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(blank) });
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(blank) });

        // anyone can drive item -> collection -> registrar -> fan-out.
        await bystander.send({ to: s.itemAddr(nameHash), value: GRAM('0.5'), body: resyncOwnerBody() });
        // the heal binds the name on the blank successor...
        expect((await nameOwnerOn(blank, nameHash))!.toString()).toBe(alice.address.toString());
        // ...and the SAME fan-out reached v1, whose owner was already alice, so
        // V7-14's keepRecords path fired: no wipe.
        const direct = await ask(s.resolver,
            Buffer.concat([Buffer.from(NAME, 'utf8'), Buffer.from([0])]));
        expect(direct.data, 'v1 record survived the heal').not.toBeNull();

        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(s.resolver) });
        const back = await walk();
        expect(back.ok, back.reason).toBe(true);
        expect(back.address!.toString()).toBe(alice.address.toString());
    });
});

// ===========================================================================
// D. THE HONEST CAVEAT, MEASURED. A state-init deploy is one message, and an
//    internal message is capped at max_msg_cells (8192 on mainnet). So how many
//    names fit in a carried-state migration? Measure the marginal cost per name.
// ===========================================================================
describe('D · how far the carried-state migration scales', () => {
    it('measures the cells a names dict costs per name', async () => {
        function cells(root: Cell): number {
            const seen = new Set<string>();
            const walkC = (c: Cell) => {
                const h = c.hash().toString('hex');
                if (seen.has(h)) return;
                seen.add(h);
                for (const r of c.refs) walkC(r);
            };
            walkC(root);
            return seen.size;
        }
        const base = cells(await liveData(s.resolver));
        const names = ['\u{1F680}\u{1F319}', '\u{1F631}\u{1F308}', '\u{1F947}\u{1F3AF}', '\u{1F3B2}\u{1F525}'];
        const counts: number[] = [];
        for (const n of names) {
            const nameHash = regNameHash(n);
            const salt = BigInt(n.length) + 0x1234n;
            const content = uriSuffixCell(n);
            await alice.send({ to: s.registrar, value: GRAM('0.1'),
                body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
            s.bc.now! += 120;
            await alice.send({ to: s.registrar, value: GRAM('120'),
                body: revealBody({ nameHash, salt, emojiCount: 2, numYears: 1, newOwner: alice.address,
                    name: n, content,
                    signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, 4102444800, s.registrar, alice.address) }) });
            await alice.send({ to: s.resolver, value: GRAM('0.1'),
                body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                    record: walletRecordCell(alice.address) }) });
            counts.push(cells(await liveData(s.resolver)));
        }
        const perName = (counts[counts.length - 1] - base) / names.length;
        // eslint-disable-next-line no-console
        console.log(`  base=${base} after=${counts.join(',')} -> ~${perName} cells/name;` +
                    ` one 8192-cell message carries ~${Math.floor(8192 / perName)} names`);
        expect(perName).toBeGreaterThan(0);
    });
});
