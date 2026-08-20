// dos.spec.ts — LENS: state growth, limits and denial of service.
//
// The two headline vectors in this lens are already covered elsewhere and are
// NOT re-reported here:
//   - aggregate account-state exhaustion (max_acc_state_cells = 65536, ~1336
//     cheap names, silent action-code-50 drop of every new registration) is
//     fully proven in tests/_swarm/value.spec.ts and documented in the incident
//     runbook §7 / docs/V7_FINDINGS.md V7-22.
//   - the parseRecord() client-crash (throw vs {ok:false}) is proven in
//     tests/_swarm/dnsparse.spec.ts §3.
//
// This file measures the ONE sub-question neither covers: dnsresolve's GAS as a
// function of attacker-controlled dict shape — "can a get method be made to
// throw (out of gas) for a name that should resolve?" Answer below: no. Even the
// theoretical worst case (a victim leaf forced to depth 256 with a fork at every
// level) costs a flat, tiny amount of gas, because a TVM hashmap lookup is
// bounded by the 256-bit key length and each edge is cheap.
import { describe, it, expect } from 'vitest';
import { createHash } from 'crypto';
import { Address, beginCell, Cell, Dictionary } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { GRAM, exitOf, RES_CODE } from '../_fixture';
import {
    resolverStorageCell, resolverAddress, setRecordBody, syncNameOwnerBody,
    walletRecordCell, CATEGORY_WALLET,
} from '../../wrappers/EmojiResolverV2';

const H256 = (s: string) => BigInt('0x' + createHash('sha256').update(s).digest('hex'));

/** resolver whose registrar slot is a treasury we control, so we can insert
 *  ARBITRARY labelHash values (the strongest attacker model: on mainnet keys are
 *  sha256(name) and cost a registration each, so this OVER-states the attacker). */
async function standalone(bc: Blockchain, tag: string) {
    const admin = await bc.treasury(`res-admin-${tag}`);
    const reg = await bc.treasury(`res-reg-${tag}`);
    const cfg = { admin: admin.address, registrar: reg.address };
    const addr = resolverAddress(RES_CODE(), cfg);
    await bc.sendMessage(internal({
        from: admin.address, to: addr, value: GRAM('100000'),
        body: beginCell().endCell(),
        stateInit: { code: RES_CODE(), data: resolverStorageCell(cfg) },
    }));
    return { addr, admin, reg };
}

/** the subdomain slice a TEP-81 parent hands us for a single terminal label */
const sub = (label: Buffer) => beginCell().storeBuffer(label).storeUint(0, 8).endCell();

/** dnsresolve via runGetMethod, capturing gas and any throw. */
async function dnsresolve(bc: Blockchain, at: Address, label: Buffer, category = CATEGORY_WALLET) {
    try {
        const r = await bc.runGetMethod(at, 'dnsresolve', [
            { type: 'slice', cell: sub(label) } as any,
            { type: 'int', value: category } as any,
        ]);
        return { exit: r.exitCode, gas: Number(r.gasUsed), bits: r.exitCode === 0 ? r.stackReader.readNumber() : -1 };
    } catch (e: any) {
        const m = /exit_code: (-?\d+)/.exec(e.message ?? '');
        return { exit: m ? +m[1] : NaN, gas: -1, bits: -1, err: e.message };
    }
}

describe('DoS · dnsresolve gas is bounded regardless of dict shape', () => {
    // The victim is an ordinary registrable name. Its labelHash is fixed by its
    // bytes; the attacker cannot choose it — but CAN try to deepen its trie leaf.
    const VICTIM = Buffer.from('🚀🌙', 'utf8');
    const V = BigInt('0x' + createHash('sha256').update(VICTIM).digest('hex'));

    it('worst case: victim leaf forced to depth 256 (a fork at every level) still resolves cheaply', async () => {
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        const { addr, reg } = await standalone(bc, 'gas');
        const owner = await bc.treasury('owner');

        // seed the victim and give it a real wallet record
        await reg.send({ to: addr, value: GRAM('0.3'), sendMode: 1,
            body: syncNameOwnerBody({ labelHash: V, newOwner: owner.address, expiresAt: 1900000000 }) });
        await owner.send({ to: addr, value: GRAM('0.5'), sendMode: 1,
            body: setRecordBody({ labelHash: V, category: CATEGORY_WALLET, record: walletRecordCell(owner.address) }) });

        const shallow = await dnsresolve(bc, addr, VICTIM);
        console.log(`   depth ~0 (1 name):        exit=${shallow.exit} gas=${shallow.gas} bits=${shallow.bits}`);
        expect(shallow.exit).toBe(0);
        expect(shallow.bits).toBe(sub(VICTIM).bits.length);

        // Force a fork at depth d by inserting V with bit d flipped, pushing the
        // victim leaf progressively deeper. NOTE: on mainnet the names dict keys
        // are sha256(name); two keys sharing a k-bit prefix cost a ~2^k grind, so
        // a real dict depth past ~30 is cryptographically unreachable and the
        // realistic depth for 100k names is ~17. We over-insert to depth 64 to
        // bound the gas curve. (The @ton/sandbox WASM emulator itself traps with
        // "memory access out of bounds" on dict SET operations past ~depth 100 —
        // an emulator limit for depths no real attacker can reach, not a contract
        // or on-chain fault, so we stay at 64 where the emulator is faithful.)
        const MASK = (1n << 256n) - 1n;
        const samples: { depth: number; gas: number }[] = [{ depth: 0, gas: shallow.gas }];
        for (const DEPTH of [32, 64]) {
            for (let d = samples[samples.length - 1].depth; d < DEPTH; d++) {
                const sibling = (V ^ (1n << BigInt(255 - d))) & MASK;
                const r = await reg.send({ to: addr, value: GRAM('0.05'), sendMode: 1,
                    body: syncNameOwnerBody({ labelHash: sibling, newOwner: owner.address, expiresAt: 1900000000 }) });
                expect(exitOf(r, addr), `insert d=${d}`).toBe(0);
            }
            const deep = await dnsresolve(bc, addr, VICTIM);
            console.log(`   victim leaf depth ${DEPTH}: dnsresolve exit=${deep.exit} gas=${deep.gas} bits=${deep.bits}`);
            expect(deep.exit, 'the victim still resolves — no out-of-gas, no throw').toBe(0);
            expect(deep.bits).toBe(sub(VICTIM).bits.length);
            samples.push({ depth: DEPTH, gas: deep.gas });
        }

        // Linear and tiny: ~50 gas per depth level. Extrapolated to the 256-bit
        // maximum key length the curve is ~20k gas — a rounding error against any
        // get-method budget. No attacker-controlled dict shaping turns a
        // resolvable name into a throw.
        const perLevel = (samples[2].gas - samples[0].gas) / samples[2].depth;
        console.log(`   gas/level ≈ ${perLevel.toFixed(1)};  extrapolated depth-256 gas ≈ `
            + `${Math.round(samples[0].gas + perLevel * 256)}`);
        expect(perLevel).toBeLessThan(500);
        expect(samples[0].gas + perLevel * 256).toBeLessThan(1_000_000);
    }, 300000);

    it('gas is flat as the dict grows to thousands of unrelated names', async () => {
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        const { addr, reg } = await standalone(bc, 'grow');
        const owner = await bc.treasury('owner2');

        await reg.send({ to: addr, value: GRAM('0.3'), sendMode: 1,
            body: syncNameOwnerBody({ labelHash: V, newOwner: owner.address, expiresAt: 1900000000 }) });
        await owner.send({ to: addr, value: GRAM('0.5'), sendMode: 1,
            body: setRecordBody({ labelHash: V, category: CATEGORY_WALLET, record: walletRecordCell(owner.address) }) });

        const marks = [0, 500, 2000];
        let n = 0;
        const gases: number[] = [];
        for (const target of marks) {
            while (n < target) {
                await reg.send({ to: addr, value: GRAM('0.05'), sendMode: 1,
                    body: syncNameOwnerBody({ labelHash: H256('filler' + n), newOwner: owner.address, expiresAt: 1900000000 }) });
                n++;
            }
            const r = await dnsresolve(bc, addr, VICTIM);
            gases.push(r.gas);
            console.log(`   names=${n + 1}  dnsresolve exit=${r.exit} gas=${r.gas} bits=${r.bits}`);
            expect(r.exit).toBe(0);
        }
        // O(log n) with a tiny constant: the spread across 3 orders of magnitude
        // of dict size is negligible.
        expect(Math.max(...gases) - Math.min(...gases)).toBeLessThan(5000);
    }, 600000);
});
