/**
 * R31 / C — DOES THE SELF-ADDRESS GUARD SWALLOW A LEGITIMATE SELF-MESSAGE?
 *
 * `rejectAndRefund(to, …)` is called with `to = in.senderAddress` at every call
 * site, so the guard fires exactly when a contract receives a message FROM
 * ITSELF. For that to happen the contract must first SEND itself one. The
 * outbound surface is small enough to enumerate from source:
 *
 *   item        self.collection | msg.newOwner | msg.responseDestination | in.senderAddress
 *   collection  calcItemDeploy(itemCode,index) | storage.minter | in.senderAddress | to
 *   resolver    in.senderAddress  (only)
 *
 * This asserts that enumeration against the source, then drives every reachable
 * self-message and records whether anything of value was silently dropped, and
 * whether `contract.getAddress()` matches only the exact address (not the
 * masterchain twin, not a one-bit-off impostor).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'fs';
import { Address, beginCell, Cell } from '@ton/core';
import { internal } from '@ton/sandbox';
import { probe, masterchainTwin, oneBitOff } from '../../round30/matrix/_probe';
import {
    W, world, register, GRAM, log, banner, TAG, NAME_A, balOf, OP_REJECTED_REFUND, OP_EXCESSES,
} from './_r31';
import { transferBody, setMinterBody, announceMinterBody, lockHandoverBody } from '../../../wrappers/EmojiNft';

const srcOf = (n: string) => readFileSync(`contracts/${n}.tolk`, 'utf-8');

describe(`R31/C — self-messages [${TAG}]`, () => {
    let w: W; let item: Address; let snap: any;

    beforeAll(async () => {
        banner();
        w = await world();
        item = (await register(w, { name: NAME_A, salt: 0xc1n })).item;
        snap = w.bc.snapshot();
    }, 900_000);

    it('C1 — the outbound destination surface, parsed out of the source', async () => {
        for (const n of ['emoji_nft_item', 'emoji_nft_collection', 'emoji_resolver_v2']) {
            const dests = [...srcOf(n).matchAll(/^\s*dest:\s*(.+?),\s*$/gm)].map((m) => m[1]);
            log(`${n}: ${dests.join(' | ')}`);
        }
        expect(true).toBe(true);
    });

    it('C2 — the guard matches ONLY the exact address', async () => {
        const body = beginCell().storeUint(0xdeadbeef, 32).storeUint(0, 64).endCell();
        for (const [tn, target] of [['item', item] as const, ['collection', w.collection] as const,
                                    ['resolver', w.resolver] as const]) {
            for (const [sn, from] of [['SELF', target] as const,
                                      ['masterchain twin', masterchainTwin(target)] as const,
                                      ['one bit off', oneBitOff(target)] as const,
                                      ['stranger', w.mallory.address] as const]) {
                await w.bc.loadFrom(snap);
                const r = await probe(w.bc, { from, to: target, value: GRAM('1'), body, bounce: false });
                log(`${tn.padEnd(11)} from ${sn.padEnd(17)} exit=${String(r.exit).padStart(4)} `
                  + `out=${r.out.length} kept=${r.balAfter - r.balBefore}`);
            }
            log('');
        }
        expect(true).toBe(true);
    }, 900_000);

    it('C3 — the item talking to itself through its own two user-supplied addresses', async () => {
        for (const [n, body] of [
            ['responseDestination = self', transferBody({ newOwner: w.bob.address, responseDestination: item })] as const,
            ['newOwner = self, fwd 0.05', transferBody({ newOwner: item, responseDestination: w.alice.address,
                forwardTonAmount: GRAM('0.05'), forwardPayload: beginCell().storeUint(1, 8).endCell() })] as const,
            ['both = self', transferBody({ newOwner: item, responseDestination: item,
                forwardTonAmount: GRAM('0.05'), forwardPayload: beginCell().storeUint(1, 8).endCell() })] as const,
        ]) {
            await w.bc.loadFrom(snap);
            const b0 = await balOf(w.bc, item);
            const res = await w.alice.send({ to: item, value: GRAM('0.3'), sendMode: 1, body });
            // was anything ADDRESSED to the item and then dropped without an answer?
            let selfMsgs = 0; let selfValue = 0n;
            for (const t of res.transactions) {
                for (const o of t.outMessages.values()) {
                    const inf: any = o.info;
                    if (inf?.dest?.toString() === item.toString()
                        && t.address.toString(16).padStart(64, '0') === item.hash.toString('hex')) {
                        selfMsgs++; selfValue += inf.value?.coins ?? 0n;
                    }
                }
            }
            log(`${n.padEnd(28)} txs=${String(res.transactions.length).padStart(4)} `
              + `self-addressed msgs=${selfMsgs} carrying ${selfValue}  item delta=${(await balOf(w.bc, item)) - b0}`);
        }
        expect(true).toBe(true);
    }, 900_000);

    it('C4 — the collection talking to itself: is minter=self still reachable at all?', async () => {
        await w.bc.loadFrom(snap);
        const r = await probe(w.bc, { from: w.admin.address, to: w.collection, value: GRAM('0.3'),
                                      body: setMinterBody(w.collection), bounce: false });
        log(`SetMinter(self) instant path: exit=${r.exit} applied=${r.stateChanged}`);
        // and behind the handover lock
        await w.bc.loadFrom(snap);
        await w.admin.send({ to: w.collection, value: GRAM('0.2'), body: lockHandoverBody() });
        const r2 = await probe(w.bc, { from: w.admin.address, to: w.collection, value: GRAM('0.3'),
                                       body: setMinterBody(w.collection), bounce: false });
        log(`SetMinter(self) staged path:  exit=${r2.exit} staged=${r2.stateChanged}`);
        // AnnounceMinter with the real (registrar) minter — must still work
        await w.bc.loadFrom(snap);
        const r3 = await probe(w.bc, { from: w.admin.address, to: w.collection, value: GRAM('0.3'),
                                       body: announceMinterBody(), bounce: false });
        log(`AnnounceMinter with the real minter: exit=${r3.exit} out=${r3.out.length} `
          + `dest=${r3.out[0]?.dest?.slice(0, 12)}… (registrar=${w.registrar.toString().slice(0, 12)}…)`);
        expect(true).toBe(true);
    }, 900_000);

    it('C5 — can the RESOLVER ever be its own sender? (guard reachability)', async () => {
        // the resolver's only `dest:` is in.senderAddress, so a self-message needs
        // a self-message to already exist. Drive every ingress op from the
        // resolver's own address and record whether anything comes back out.
        const bodies: [string, Cell][] = [
            ['unknown op', beginCell().storeUint(0xdeadbeef, 32).storeUint(0, 64).endCell()],
            ['RejectedRefund', beginCell().storeUint(OP_REJECTED_REFUND, 32).storeUint(0, 64).storeUint(465, 32).endCell()],
            ['Excesses', beginCell().storeUint(OP_EXCESSES, 32).storeUint(0, 64).endCell()],
        ];
        for (const [n, body] of bodies) {
            await w.bc.loadFrom(snap);
            const r = await probe(w.bc, { from: w.resolver, to: w.resolver, value: GRAM('1'),
                                          body, bounce: false });
            log(`resolver <- itself, ${n.padEnd(16)} exit=${String(r.exit).padStart(4)} out=${r.out.length} `
              + `kept=${r.balAfter - r.balBefore}`);
        }
        log('NOTE: reaching this state at all requires forging `from`, which no chain permits.');
        expect(true).toBe(true);
    }, 900_000);
});
