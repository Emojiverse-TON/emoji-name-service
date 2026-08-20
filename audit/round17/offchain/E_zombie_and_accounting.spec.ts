// R17-OFFCHAIN-E.
//  1. The permissionless "zombie item": AdoptItem on a registered name whose
//     item does not exist. This is the state that makes a conformant TEP-62
//     reader throw (the GetGems class), and it is reachable by anyone for
//     0.3 GRAM.
//  2. Off-chain accounting predicates in scripts/: the SlowMist false-top-up
//     class, mirrored to the outbound side.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    deployStack, GRAM, YEAR, ITEM_CODE, regNameHash, uriSuffixCell, register, wire, num,
} from './_states';
import { itemAddress, transferBody, resyncOwnerBody } from '../../../wrappers/EmojiNft';
import {
    adoptItemBody, ADOPT_ITEM_MIN_VALUE, pushTermBody, PUSH_TERM_MIN_VALUE,
    setNftCollectionBody,
} from '../../../wrappers/EmojiRegistrarV4';
import { exitOrRefusal } from '../../../tests/_fixture';
import { readNftDataStrict, readNftDataLenient, short } from './_reader';

const g = (v: bigint) => (Number(v) / 1e9).toFixed(6);

describe('R17-OC-E1 — the zombie item', () => {
    it('AdoptItem cannot repair the "no item at all" case its own docstring names', async () => {
        const s = await deployStack({});
        const buyer = await s.bc.treasury('buyer');
        const stranger = await s.bc.treasury('stranger');
        // the documented divergence: name sold BEFORE SetNftCollection was wired
        const { h, r } = await register(s, '🚀🌙', 2, buyer);
        console.log('  reveal exit                 :', exitOrRefusal(r, s.registrar));
        await wire(s);
        const item = itemAddress(ITEM_CODE(), h, s.collection);
        const acct0 = await s.bc.getContract(item);
        console.log('  item before adopt           :', (acct0.accountState as any)?.type ?? 'none');

        const regBefore = (await s.bc.getContract(s.registrar)).balance;
        const sent = ADOPT_ITEM_MIN_VALUE + GRAM('0.2');
        const res = await stranger.send({ to: s.registrar, value: sent, body: adoptItemBody(h) });
        const regAfter = (await s.bc.getContract(s.registrar)).balance;

        const phase = (addr: Address) => {
            for (const t of res.transactions)
                if (t.address?.toString(16).padStart(64, '0') === addr.hash.toString('hex')) {
                    const d: any = t.description;
                    return { exit: d?.computePhase?.exitCode, aborted: !!d?.aborted,
                             action: d?.actionPhase?.resultCode, sent: d?.actionPhase?.totalActions };
                }
            return null;
        };
        console.log('  registrar tx                :', JSON.stringify(phase(s.registrar)));
        console.log('  collection tx               :', JSON.stringify(phase(s.collection)));
        console.log('  ITEM tx                     :', JSON.stringify(phase(item)));
        const acct1 = await s.bc.getContract(item);
        console.log('  item after adopt            :', (acct1.accountState as any)?.type,
                    ' balance', g(acct1.balance));
        console.log('  registrar balance delta     :', g(regAfter - regBefore));

        const strict = await readNftDataStrict(s.bc, item);
        const len = await readNftDataLenient(s.bc, item);
        console.log('  STRICT TEP-62 reader        :', strict.ok ? 'OK' : strict.error);
        console.log('  lenient reader              :', len.ok ? JSON.stringify({
            init: len.value.init, owner: short(len.value.owner) }) : len.error);
        const regOwner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: h } as any])).stackReader.readAddress();
        console.log('  registrar ownerOf           :', short(regOwner), '(the buyer)');

        // second and third attempts
        const r2 = await stranger.send({ to: s.registrar, value: sent, body: adoptItemBody(h) });
        console.log('  2nd AdoptItem, item tx      :', JSON.stringify(phase.call(null, item) && (() => {
            for (const t of r2.transactions)
                if (t.address?.toString(16).padStart(64, '0') === item.hash.toString('hex'))
                    return { exit: (t.description as any)?.computePhase?.exitCode };
            return null;
        })()));
        // and PushTerm, the other repair op
        const r3 = await stranger.send({ to: s.registrar, value: PUSH_TERM_MIN_VALUE + GRAM('0.1'),
            body: pushTermBody(h) });
        let e3: any;
        for (const t of r3.transactions)
            if (t.address?.toString(16).padStart(64, '0') === item.hash.toString('hex'))
                e3 = (t.description as any)?.computePhase?.exitCode;
        console.log('  PushTerm, item tx exit      :', e3);
        // can the holder sell it?
        const market = await s.bc.treasury('market');
        const tr = await buyer.send({ to: item, value: GRAM('1'),
            body: transferBody({ newOwner: market.address, forwardTonAmount: 1n,
                                 forwardPayload: beginCell().endCell() }) });
        let et: any;
        for (const t of tr.transactions)
            if (t.address?.toString(16).padStart(64, '0') === item.hash.toString('hex'))
                et = (t.description as any)?.computePhase?.exitCode;
        console.log('  holder AskTransfer exit     :', et, '(405 = ERR_NOT_INIT)');
        console.log('\n  wrappers/EmojiRegistrarV4.ts:591-595 says AdoptItem repairs the case where');
        console.log('  the registry is on nonce N and the item is on nonce M "(or with no item at all)".');
        expect(strict.ok).toBe(false);
    });

    it('and ANY stranger can create the same zombie for any unminted name, with no registration at all',
       async () => {
        const s = await deployStack({});
        await wire(s);
        const stranger = await s.bc.treasury('stranger');
        const { itemInitStateCell } = await import('../../../wrappers/EmojiNft');
        const h = regNameHash('🦄🐸');
        const item = itemAddress(ITEM_CODE(), h, s.collection);
        await s.bc.sendMessage(internal({
            from: stranger.address, to: item, value: GRAM('0.06'), body: beginCell().endCell(),
            stateInit: { code: ITEM_CODE(), data: itemInitStateCell(h, s.collection) } }));
        const strict = await readNftDataStrict(s.bc, item);
        const acct = await s.bc.getContract(item);
        console.log('  cost                         :', '0.06 GRAM');
        console.log('  account                      :', (acct.accountState as any)?.type);
        console.log('  STRICT TEP-62 reader         :', strict.ok ? 'OK' : strict.error);
        console.log('  isAvailable(🦄🐸) at registrar:',
            await num(s.bc, s.registrar, 'isAvailable', [h]));
        console.log('\n  An indexer crawling the collection sees an item whose owner_address is');
        console.log('  TVM null. Whether that item is skipped, errors the crawl, or is attributed');
        console.log('  to the collection address is the indexer\'s choice — the GetGems `.ton` bug.');
        expect(strict.ok).toBe(false);
    });
});

describe('R17-OC-E2 — off-chain accounting predicates', () => {
    it('scripts/verify-send.ts declares a send CONFIRMED from an out-message alone', async () => {
        const s = await deployStack({});
        const sender = await s.bc.treasury('sender');
        // The realistic case: the `wallet` record points at an address that was
        // never deployed (a stale record, or a recipient who never activated the
        // wallet). A BOUNCEABLE transfer carrying a comment — what every wallet
        // sends when the user types a memo — bounces back in full.
        const target = new Address(0, Buffer.alloc(32, 0x5a));
        const res = await sender.send({ to: target, value: GRAM('5'), bounce: true,
            body: beginCell().storeUint(0, 32).storeStringTail('payment for 🚀🌙.emoji').endCell() });

        // --- verify-send.ts's exact predicate, lines 41-50 ---------------------
        let hit = false, valueSeen = 0n;
        for (const t of res.transactions) {
            if (t.address?.toString(16).padStart(64, '0') !== sender.address.hash.toString('hex')) continue;
            for (const m of t.outMessages.values()) {
                if (m.info.type !== 'internal') continue;
                if ((m.info.dest as Address).equals(target)) { hit = true; valueSeen = m.info.value.coins; }
            }
        }
        // --- what actually happened -------------------------------------------
        let destExit: any, bouncedBack = 0n;
        for (const t of res.transactions) {
            if (t.address?.toString(16).padStart(64, '0') === target.hash.toString('hex'))
                destExit = (t.description as any)?.computePhase?.exitCode;
            for (const m of t.outMessages.values()) {
                const i: any = m.info;
                if (i.type === 'internal' && i.bounced && (i.dest as Address).equals(sender.address))
                    bouncedBack += i.value.coins;
            }
        }
        console.log('  verify-send.ts predicate     : hit =', hit, ' value', g(valueSeen));
        console.log('  it would print               :',
            hit ? '"CONFIRMED — a send from this wallet landed on the address …"' : 'not confirmed');
        console.log('  destination account state    :',
            (await s.bc.getContract(target)).accountState?.type ?? 'none/uninit');
        console.log('  destination compute exit     :', destExit);
        console.log('  value BOUNCED back to sender :', g(bouncedBack));
        console.log('\n  SlowMist false-top-up, mirrored: the script reads a MESSAGE, not a');
        console.log('  balance delta or the destination transaction, so a fully returned send');
        console.log('  reads as delivered. It is the artifact the project uses as its');
        console.log('  "funds reached the name" proof (docs/LAUNCH_READINESS.md).');
        expect(hit).toBe(true);
        expect(bouncedBack).toBeGreaterThan(0n);
    });

    it('the same predicate shape in revenue-escrow-audit.ts paidOutTo(), plus a 40-tx window', () => {
        const src = require('fs').readFileSync('scripts/revenue-escrow-audit.ts', 'utf8');
        const m = /getTransactions\(from, \{ limit: (\d+) \}\)/.exec(src);
        console.log('  paidOutTo() sums out-message VALUES over the last', m?.[1], 'transactions');
        console.log('  - a payout that is delivered and then bounced is still counted as paid');
        console.log('    (immune here only because every payout in this system is NoBounce);');
        console.log('  - no pagination: past', m?.[1], 'txs since `sinceLt` the sum silently truncates');
        console.log('    and the invariant reports a shortfall that did not happen.');
        expect(m?.[1]).toBe('40');
    });
});

describe('R17-OC-E3 — wipe-on-transfer, from a marketplace\'s point of view', () => {
    it('list then DELIST on an escrow marketplace destroys the seller\'s records', async () => {
        const s = await deployStack({});
        await wire(s);
        const seller = await s.bc.treasury('seller');
        const market = await s.bc.treasury('market');   // stands in for a sale contract
        const { h } = await register(s, '🐶🐱', 2, seller);
        const item = itemAddress(ITEM_CODE(), h, s.collection);
        const { itemSetRecordBody } = await import('../../../wrappers/EmojiNft');
        const catWallet = BigInt('0x' + require('crypto').createHash('sha256').update('wallet').digest('hex'));
        await seller.send({ to: item, value: GRAM('0.15'),
            body: itemSetRecordBody({ category: catWallet,
                record: beginCell().storeUint(0x9fd3, 16).storeAddress(seller.address).storeUint(0, 8).endCell() }) });

        const records = async () => {
            const r = await s.bc.runGetMethod(item, 'get_records', []);
            return r.stackReader.readNumber();
        };
        const walkWallet = async () => {
            const q = beginCell().storeBuffer(Buffer.from([0])).endCell();
            const r = await s.bc.runGetMethod(item, 'dnsresolve',
                [{ type: 'slice', cell: q } as any, { type: 'int', value: catWallet } as any]);
            return { bits: r.stackReader.readNumber(), rec: r.stackReader.readCellOpt() ? 'present' : 'none' };
        };
        console.log('  after the seller sets `wallet` :', await records(), 'records;',
                    JSON.stringify(await walkWallet()));
        const mv = (from: any, to: Address) => from.send({ to: item, value: GRAM('1'),
            body: transferBody({ newOwner: to, forwardTonAmount: 1n, forwardPayload: beginCell().endCell() }) });
        await mv(seller, market.address);        // LIST: escrow into the sale contract
        console.log('  after LIST (-> sale contract)  :', await records(), 'records;',
                    JSON.stringify(await walkWallet()));
        await mv(market, seller.address);        // DELIST: sale contract returns it
        console.log('  after DELIST (-> back to seller):', await records(), 'records;',
                    JSON.stringify(await walkWallet()));
        console.log('\n  The seller listed and cancelled. Their name now resolves nowhere and');
        console.log('  they must re-set every record. Documented in docs/FRONTEND_TOUCHPOINTS.md:215');
        console.log('  for the project\'s own mini-app; NOT in integration/emojiZone.ts,');
        console.log('  integration/PR_KIT.md, integration/README.md or wrappers/tonDnsClient.ts.');
        expect(await records()).toBe(0);
    });
});
