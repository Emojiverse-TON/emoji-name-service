// R17-B. BOUNCE INGRESS.
//
// Corpus section C ("bounce check must be first") and section B (Hack Challenge
// #6: "bounce arrives with an op that isn't the expected one and falls into the
// payout branch"). Three questions, all measured:
//
//   1. is the bounce check the FIRST thing the entry point does, in the EMITTED
//      code, before any op dispatch?
//   2. can a bounced message whose first 32 bits collide with a real opcode reach
//      a value-moving handler?
//   3. is the `bounced` header bit attacker-settable at all (i.e. is the guard
//      load-bearing against a hostile sender, not just against real bounces)?
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, contractAddress, toNano } from '@ton/core';
import { readFileSync } from 'fs';
import {
    deployStack, GRAM, legacyFees, Labels, printSends, sendsOf, internal,
    num, bal, stateHash, phases, register, wire, itemAddress, ITEM_CODE,
    regNameHash, uriSuffixCell, withdrawFeesBody, transferBody, adoptItemBody,
    settleAuctionBody, placeBidBody, exitOrRefusal,
} from './_r17';

// R21-I3: was `Cell.fromBase64(readFileSync('/tmp/r17/helpers/r17_probe.boc.b64'))`
// — a round-17 scratch tree that does not exist on a fresh runner, so B3 and B5
// died with ENOENT for a reason unrelated to the contracts. The probe sources are
// now vendored under ./helpers and compiled by the repo's own tolk 1.4.2.
import { probeCode } from './helpers/compile';

// registrar / collection / item opcodes worth colliding with (value-moving first)
const COLLIDE: [string, number][] = [
    ['WithdrawFees (registrar, pays out)', 0x00000004],
    ['SettleAuction (registrar, hammer)', 0x00000042],
    ['PlaceBid (registrar, escrow)', 0x00000041],
    ['AdoptItem (registrar, mints)', 0x00000029],
    ['SweepCommitment (registrar, bounty)', 0x00000027],
    ['Reveal (registrar, issues a name)', 0x00000011],
    ['OwnerSynced (registrar, rewrites owner)', 0x5ea3cc24],
    ['Mint (collection, deploys item)', 0x1f04537a],
    ['SyncOwner (collection, relays owner)', 0x4d92bb13],
    ['InitOrReassign (item, rebinds owner)', 0x2b71c34f],
    ['AskTransfer (item, moves the NFT)', 0x5fcc3d14],
    ['UpdateExpiry (item, extends term)', 0x3c81aa02],
];

describe('R17-B — bounce ingress', () => {
    it('B1 — INMSG_BOUNCED is the first instruction of every entry point (emitted asm)', async () => {
        const { runTolkCompiler } = await import('@ton/tolk-js');
        const { join } = await import('path');
        for (const t of ['emoji_registrar_v4', 'emoji_nft_collection', 'emoji_nft_item',
                         'emoji_resolver_v2']) {
            const res: any = await runTolkCompiler({
                entrypointFileName: `contracts/${t}.tolk`,
                fsReadCallback: (p: string) => readFileSync(p.startsWith('@stdlib/')
                    ? join('node_modules/@ton/tolk-js/dist/tolk-stdlib', p.slice(8) + (p.endsWith('.tolk') ? '' : '.tolk'))
                    : p, 'utf-8'),
            });
            expect(res.status).toBe('ok');
            const body = res.fiftCode.split('onInternalMessage() PROC:<{')[1];
            const ops = body.split('\n').map((l: string) => l.trim())
                .filter((l: string) => l && !l.startsWith('//'));
            // c2 SAVE / SAMEALTSAVE are prologue bookkeeping emitted for functions
            // that contain a `return` inside a match arm; skip them.
            const first = ops.filter((o: string) => o !== 'c2 SAVE' && o !== 'SAMEALTSAVE')[0];
            console.log(`  ${t.padEnd(22)} first emitted op = ${first}   (then ${ops.slice(0, 6).join(' / ')})`);
            expect(first).toBe('INMSG_BOUNCED');
        }
    });

    it('B2 — a bounced message whose first 32 bits are a real opcode changes nothing', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        await wire(s);
        const { h } = await register(s, '\u{1F680}\u{1F319}', 2, buyer);
        const it = itemAddress(ITEM_CODE(), h, s.collection);

        const targets: [string, Address][] = [
            ['REGISTRAR', s.registrar], ['COLLECTION', s.collection], ['ITEM', it],
            ['RESOLVER', s.resolver],
        ];
        // the sender that would PASS each contract's authorization check
        const priv: Record<string, Address> = {
            REGISTRAR: s.collection,   // OwnerSynced's only accepted sender
            COLLECTION: s.registrar,   // minter
            ITEM: s.collection,        // the item's only accepted sender
            RESOLVER: s.registrar,
        };

        console.log('\n  target      op                                        exit  aborted  out  Δstate  Δbalance');
        for (const [label, addr] of targets) {
            for (const [name, op] of COLLIDE) {
                const before = await stateHash(s.bc, addr);
                const balBefore = await bal(s.bc, addr);
                // full-length plausible body behind the opcode so nothing can be
                // blamed on a short read
                const body = beginCell().storeUint(op, 32).storeUint(0, 64)
                    .storeUint(h, 256).storeAddress(buyer.address)
                    .storeUint(0xffffffff, 32).endCell();
                const res = await s.bc.sendMessage(internal({
                    from: priv[label], to: addr, value: GRAM('1'), body, bounced: true, bounce: false,
                }));
                const p = phases(res, addr)[0] ?? {};
                const after = await stateHash(s.bc, addr);
                const balAfter = await bal(s.bc, addr);
                const outs = sendsOf(res, new Labels()).length;
                const line = `  ${label.padEnd(11)} ${name.padEnd(41)} ${String(p.exit).padStart(4)}  ` +
                    `${String(p.aborted).padEnd(7)} ${String(outs).padStart(3)}  ` +
                    `${(after !== before ? 'CHANGED' : 'same   ')} ` +
                    `${((balAfter - balBefore) / 1000000n)}k`;
                console.log(line);
                expect(after, `${label} state after bounced ${name}`).toBe(before);
                expect(outs, `${label} outgoing after bounced ${name}`).toBe(0);
            }
        }
    });

    it('B3 — a contract CANNOT forge the `bounced` bit: the action phase clears it', async () => {
        // Hypothesis under test: int_msg_info.bounced is written by the SENDER, so
        // a hostile contract can hand-build a message with bounced=1 and aim it at
        // a handler whose bounce branch it wants to enter.
        // RESULT: REFUTED against the real emulator. The out-message the probe
        // builds parses as bounced=true off the wire (see _probe_layout.mjs), but
        // the action phase re-serialises CommonMsgInfo and delivers bounced=false.
        // So the only messages that ever carry the flag are genuine bounces.
        const s = await deployStack();
        legacyFees(s.bc);
        const attacker = await s.bc.treasury('attacker');
        const data = beginCell().storeUint(0, 1).endCell();
        const PROBE = await probeCode('r17_probe');
        const probe = contractAddress(0, { code: PROBE, data });
        await s.bc.sendMessage(internal({
            from: attacker.address, to: probe, value: GRAM('20'), body: beginCell().endCell(),
            stateInit: { code: PROBE, data },
        }));

        const L = new Labels().add(s.registrar, 'REGISTRAR').add(probe, 'PROBE');
        // forge: bounced=1, body = WithdrawFees(everything -> attacker)
        const payload = withdrawFeesBody(toNano('1000'), attacker.address);
        const before = await stateHash(s.bc, s.registrar);
        const balBefore = await bal(s.bc, s.registrar);
        const res = await attacker.send({ to: probe, value: GRAM('5'),
            body: beginCell().storeUint(0x600d0001, 32).storeAddress(s.registrar)
                .storeCoins(GRAM('2')).storeRef(payload).endCell() });
        const rows = printSends('forged bounced WithdrawFees', res, L);
        const forged = rows.find(r => r.dest === 'REGISTRAR');
        const regTx = res.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === s.registrar.hash.toString('hex'));
        const probeTx = res.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === probe.hash.toString('hex'));
        const emitted = [...(probeTx?.outMessages?.values?.() ?? [])][0] as any;
        console.log(`  probe built header with bounced=1; as EMITTED: bounced=${emitted?.info?.bounced}, ` +
            `bounce=${emitted?.info?.bounce}`);
        console.log(`  forged msg reached registrar: ${!!regTx}`);
        console.log(`  inbound bounced flag as seen by the registrar: ` +
            `${(regTx?.inMessage?.info as any)?.bounced}`);
        console.log(`  registrar exit: ${(regTx?.description as any)?.computePhase?.exitCode} ` +
            `(401 = ERR_NOT_ADMIN — it went down the NORMAL dispatch, not the bounce branch), ` +
            `out messages: ${regTx?.outMessages?.size}`);
        console.log(`  registrar state ${(await stateHash(s.bc, s.registrar)) === before ? 'UNCHANGED' : 'CHANGED'}, ` +
            `balance delta ${(await bal(s.bc, s.registrar)) - balBefore}`);
        expect(forged).toBeTruthy();
        // the measured fact: the flag does NOT survive the action phase
        expect((regTx?.inMessage?.info as any)?.bounced).toBe(false);
        expect(regTx?.outMessages?.size).toBe(0);
        expect(await stateHash(s.bc, s.registrar)).toBe(before);
    });

    it('B4 — a bounced message is still CREDITED: value arrives and stays', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const stranger = await s.bc.treasury('stranger');
        const before = await bal(s.bc, s.registrar);
        const res = await s.bc.sendMessage(internal({
            from: stranger.address, to: s.registrar, value: GRAM('7'),
            body: beginCell().storeUint(0xffffffff, 32).storeUint(0x11, 32).endCell(),
            bounced: true, bounce: false,
        }));
        const after = await bal(s.bc, s.registrar);
        const p = phases(res, s.registrar)[0];
        console.log(`  bounced 7 GRAM -> registrar: exit=${p.exit} aborted=${p.aborted} ` +
            `balance ${Number(before) / 1e9} -> ${Number(after) / 1e9} (Δ ${(Number(after - before) / 1e9).toFixed(9)})`);
        expect(after).toBeGreaterThan(before);
        // and nothing goes back out
        expect(sendsOf(res, new Labels()).length).toBe(0);
    });

    it('B5 — Tolk emits the guard even with NO onBouncedMessage handler (control)', async () => {
        const code = await probeCode('nobounce_handler');   // R21-I3: was /tmp/r17/helpers
        const bc = (await deployStack()).bc;
        const a = await bc.treasury('a');
        const data = beginCell().endCell();
        const addr = contractAddress(0, { code, data });
        await bc.sendMessage(internal({ from: a.address, to: addr, value: GRAM('5'),
            body: beginCell().endCell(), stateInit: { code, data } }));
        const marker0 = await num(bc, addr, 'marker');
        // NON-bounced: the handler runs and writes the marker
        await bc.sendMessage(internal({ from: a.address, to: addr, value: GRAM('1'),
            body: beginCell().storeUint(0x11111111, 32).storeUint(0, 64).endCell() }));
        const marker1 = await num(bc, addr, 'marker');
        // reset by redeploying a fresh instance, then send the SAME body bounced
        const addr2 = contractAddress(0, { code, data: beginCell().storeUint(1, 32).endCell() });
        await bc.sendMessage(internal({ from: a.address, to: addr2, value: GRAM('5'),
            body: beginCell().endCell(),
            stateInit: { code, data: beginCell().storeUint(1, 32).endCell() } }));
        const res = await bc.sendMessage(internal({ from: a.address, to: addr2, value: GRAM('1'),
            body: beginCell().storeUint(0x11111111, 32).storeUint(0, 64).endCell(), bounced: true }));
        const marker2 = await num(bc, addr2, 'marker');
        console.log(`  no-handler control: marker before=${marker0} after plain=0x${marker1.toString(16)} ` +
            `after BOUNCED=0x${marker2.toString(16)} (exit ${phases(res, addr2)[0]?.exit})`);
        expect(marker1).toBe(0xBADBADn);
        expect(marker2).toBe(1n);   // untouched
    });
});
