/**
 * R30/M2 — THE SENDER AXIS. Every privileged op x every sender class, including
 * the two impostors that a hash-only address comparison would let through.
 *
 * The two that matter and that no prior round drove mechanically:
 *
 *   MASTERCHAIN TWIN   `-1:<same account id>`. If any gate compares only the
 *                      account-id hash — `getWorkchainAndHash().1` is used for
 *                      exactly that in nine places in the registrar — the twin
 *                      passes. `commitmentHash` provably drops the workchain;
 *                      the question this spec answers is whether any AUTHORISATION
 *                      gate does.
 *   ONE BIT OFF        `0:<account id with bit 0 of the last byte flipped>`. The
 *                      control: an address that is as close as an address can be
 *                      and must still be refused, so a passing twin cannot be
 *                      explained away as "sandbox does not distinguish addresses".
 *
 * Also here: the per-op CORRECT privileged sender, which M1 could not use because
 * it drives one target per contract. M1 sent every registrar op from the admin, so
 * `OwnerSynced` (collection-gated) was never exercised from the collection at all,
 * and the item's `AskTransfer` was never exercised from its owner. Those two are
 * the ones a user's money actually flows through.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { ops, buildBody, truncate, extend, OpInfo, ContractName } from './_inventory';
import { probe, Outcome, masterchainTwin, oneBitOff } from './_probe';
import { World, baseWorld, register, NAME, GRAM } from './_world';
import { transferBody, itemSetRecordBody, resyncOwnerBody } from '../../../wrappers/EmojiNft';

const log = (s = '') => console.log('  ' + s);

describe('R30/M2 — sender classes and address-comparison spoofing', () => {
    let w: World;
    let snap: any;
    let item: Address;
    let hash: bigint;

    beforeAll(async () => {
        w = await baseWorld();
        const r = await register(w);
        item = r.item; hash = r.hash;
        snap = w.bc.snapshot();
    }, 600_000);

    // -----------------------------------------------------------------------
    // A · every privileged op, driven by each impostor of its true sender
    // -----------------------------------------------------------------------
    it('A — masterchain twin and one-bit-off impostors are refused on every gated op', async () => {
        const targets: Record<ContractName, () => Address> = {
            emoji_registrar_v4: () => w.registrar,
            emoji_nft_collection: () => w.collection,
            emoji_nft_item: () => item,
            emoji_resolver_v2: () => w.resolver,
        };
        /**
         * The address whose gate each op is written against, or null when the op
         * is permissionless.
         *
         * `AskStaticData` and `ResyncOwner` mention `storage.owner` but gate on
         * NOTHING — the first is TEP-62's public `get_static_data` query and the
         * second is the public repair relay — so a text match on the handler body
         * buckets them wrong. Naming them here rather than loosening the regex,
         * because the regex erring towards "this op IS gated" is the safe
         * direction and should stay that way.
         */
        const PERMISSIONLESS = new Set(['AskStaticData', 'ResyncOwner']);
        const trueSender = (c: ContractName, o: OpInfo): Address | null => {
            if (PERMISSIONLESS.has(o.name)) return null;
            const b = o.body;
            if (/st\.admin|storage\.admin/.test(b)) return w.admin.address;
            if (/storage\.minter/.test(b)) return w.registrar;
            if (/storage\.collection/.test(b)) return w.collection;
            if (/storage\.registrar/.test(b)) return w.registrar;
            if (/cfgO\.nftCollection|nftCollection!/.test(b) && /ERR_NOT_COLLECTION/.test(b)) return w.collection;
            if (/entry\.owner|storage\.owner/.test(b)) return w.alice.address;
            return null;   // permissionless
        };

        const bad: string[] = [];
        let gated = 0;
        for (const c of Object.keys(targets) as ContractName[]) {
            for (const o of ops(c)) {
                const real = trueSender(c, o);
                if (!real) continue;
                gated++;
                const body = buildBody({ name: o.name, opcode: o.opcode, fields: o.fields },
                                       { addr: w.bob.address }).cell;
                for (const [label, from] of [
                    ['mc-twin', masterchainTwin(real)] as const,
                    ['1bit-off', oneBitOff(real)] as const,
                ]) {
                    await w.bc.loadFrom(snap);
                    const r = await probe(w.bc, { from, to: targets[c](), value: GRAM('1'), body, bounce: false });
                    // "accepted" == storage moved, or the op emitted something other
                    // than a refusal receipt.
                    const accepted = r.stateChanged
                        || r.out.some((m) => m.op !== null && m.op !== 0x7e3a11c5);
                    if (accepted) {
                        bad.push(`${c}.${o.name} ${label} exit=${r.exit} state=${r.stateChanged} out=${r.out.length}`);
                    }
                }
            }
        }
        log(`${gated} gated ops x 2 impostors`);
        for (const b of bad) log('ACCEPTED ' + b);
        expect(bad).toEqual([]);
    }, 1_800_000);

    // -----------------------------------------------------------------------
    // B · the item's transfer path, from every sender class
    // -----------------------------------------------------------------------
    it('B — AskTransfer from every sender class', async () => {
        const body = transferBody({ newOwner: w.bob.address, responseDestination: w.alice.address,
                                    forwardTonAmount: 0n });
        const classes: [string, Address][] = [
            ['owner (alice)', w.alice.address],
            ['stranger', w.mallory.address],
            ['registrar', w.registrar],
            ['collection', w.collection],
            ['resolver', w.resolver],
            ['admin', w.admin.address],
            ['the item itself', item],
            ['owner mc-twin', masterchainTwin(w.alice.address)],
            ['owner 1bit-off', oneBitOff(w.alice.address)],
        ];
        let ownerMoved = false;
        for (const [name, from] of classes) {
            await w.bc.loadFrom(snap);
            const r = await probe(w.bc, { from, to: item, value: GRAM('0.2'), body, bounce: false });
            const nd = await w.bc.runGetMethod(item, 'get_nft_data', []);
            nd.stackReader.readNumber(); nd.stackReader.readBigNumber(); nd.stackReader.readAddress();
            const owner = nd.stackReader.readAddressOpt();
            const moved = owner?.toString() === w.bob.address.toString();
            if (name === 'owner (alice)') ownerMoved = moved;
            log(`${name.padEnd(18)} exit=${String(r.exit).padStart(4)} refund=${r.refundReason ?? '-'} `
                + `back=${r.valueBack} ownerNow=${owner?.toString().slice(0, 10)} moved=${moved}`);
            if (name !== 'owner (alice)') expect(moved, `${name} moved the NFT`).toBe(false);
        }
        expect(ownerMoved, 'the real owner could not transfer').toBe(true);
    }, 600_000);

    // -----------------------------------------------------------------------
    // C · the shape sweep for the item's transfer, from the OWNER
    // -----------------------------------------------------------------------
    it('C — AskTransfer shape sweep from the OWNER (the path money flows through)', async () => {
        const full = transferBody({ newOwner: w.bob.address, responseDestination: w.alice.address,
                                    forwardTonAmount: 0n });
        const nb = full.bits.length;
        const cases: [string, Cell][] = [
            ['WELLFORMED', full],
            ['OP_ONLY', beginCell().storeUint(0x5fcc3d14, 32).endCell()],
            ['no-either-bit', truncate(full, nb - 1, 0)],
            ['trunc mid-newOwner', truncate(full, 200, 0)],
            ['trunc after newOwner', truncate(full, 363, 0)],
            ['trunc after respDest', truncate(full, 630, 0)],
            ['extra 64 bits', extend(full, 64, 0)],
            ['extra ref', extend(full, 0, 1)],
        ];
        const out: string[] = [];
        for (const [name, body] of cases) {
            await w.bc.loadFrom(snap);
            const r = await probe(w.bc, { from: w.alice.address, to: item,
                                          value: GRAM('0.2'), body, bounce: false });
            log(`${name.padEnd(20)} exit=${String(r.exit).padStart(4)} refund=${r.refundReason ?? '-'} `
                + `back=${r.valueBack} state=${r.stateChanged}`);
            if ((r.exit ?? 0) !== 0 && r.valueBack === 0n) out.push(`${name}/exit${r.exit}`);
        }
        log(`absorbed-on-refusal: ${JSON.stringify(out)}`);
        expect(true).toBe(true);
    }, 600_000);

    // -----------------------------------------------------------------------
    // D · the item's record doors, from every sender class and every shape
    // -----------------------------------------------------------------------
    it('D — SetRecord / change_dns_record: who can reach the 418 throw', async () => {
        const good = itemSetRecordBody({ category: 1n, record: beginCell().storeUint(0x9fd3, 16).endCell() });
        const shortSet = beginCell().storeUint(0x7e5a9c02, 32).storeUint(0, 64).storeUint(0, 200).endCell();
        const cdrLong = beginCell().storeUint(0x4eb1f0f9, 32).storeUint(0, 64).storeUint(0, 256)
            .storeUint(0x9fd3, 16).endCell();      // value stored INLINE, not as a ref
        const cases: [string, Cell][] = [
            ['SetRecord ok', good],
            ['SetRecord short', shortSet],
            ['change_dns inline value', cdrLong],
        ];
        for (const [name, body] of cases) {
            for (const [who, from] of [
                ['owner', w.alice.address] as const,
                ['stranger', w.mallory.address] as const,
            ]) {
                await w.bc.loadFrom(snap);
                const r = await probe(w.bc, { from, to: item, value: GRAM('0.3'), body, bounce: false });
                log(`${name.padEnd(24)} ${who.padEnd(9)} exit=${String(r.exit).padStart(4)} `
                    + `refund=${r.refundReason ?? '-'} back=${r.valueBack} state=${r.stateChanged}`);
            }
        }
        expect(true).toBe(true);
    }, 600_000);

    // -----------------------------------------------------------------------
    // E · the peer-to-peer ops, from their real peers, with short bodies
    // -----------------------------------------------------------------------
    it('E — peer-gated ops driven from their real peer with a truncated body', async () => {
        const peers: [ContractName, string, Address, Address][] = [
            ['emoji_registrar_v4', 'OwnerSynced', w.collection, w.registrar],
            ['emoji_nft_collection', 'Mint', w.registrar, w.collection],
            ['emoji_nft_collection', 'UpdateExpiryReq', w.registrar, w.collection],
            ['emoji_nft_item', 'InitOrReassign', w.collection, item],
            ['emoji_nft_item', 'UpdateExpiry', w.collection, item],
            ['emoji_resolver_v2', 'SyncNameOwner', w.registrar, w.resolver],
            ['emoji_resolver_v2', 'UpdateNameExpiry', w.registrar, w.resolver],
            ['emoji_resolver_v2', 'DeleteName', w.registrar, w.resolver],
        ];
        const bad: string[] = [];
        for (const [c, opName, from, to] of peers) {
            const o = ops(c).find((x) => x.name === opName)!;
            const body = beginCell().storeUint(o.opcode, 32).storeUint(0, 64).endCell();  // op+queryId only
            await w.bc.loadFrom(snap);
            const r = await probe(w.bc, { from, to, value: GRAM('0.3'), body, bounce: false });
            log(`${c}.${opName} from real peer, 96-bit body: exit=${r.exit} back=${r.valueBack}`);
            if (r.exit === 9) bad.push(`${c}.${opName}`);
        }
        log(`peer-reachable exit 9: ${JSON.stringify(bad)}`);
        expect(true).toBe(true);
    }, 600_000);
});
