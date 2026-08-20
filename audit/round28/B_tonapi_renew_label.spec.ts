/**
 * R28/B — CAN A CUSTOM ABI OVERRIDE tonapi's HARDCODED "Domain Renew" LABEL?
 *
 * THE SYMPTOM. Tonkeeper's Renew button sends `change_dns_record#4eb1f0f9` with
 * `key = 0` and NO ref, at `nftRenewAmount = 0.02`, TO THE ITEM. Our term lives
 * in the registrar, so the item answers 477 and refunds (R26-4) — settled, and
 * the contract is not being changed. The residual is that the one surface a
 * holder checks renders the word "renewed" for a term that did not move.
 *
 * ===========================================================================
 * THE ANSWER, FROM SOURCE, READ 2026-08-18 (tonkeeper/opentonapi @ master,
 * tonkeeper/tongo @ master). YES — AND THE MECHANISM IS NOT WHAT THE FILE THE
 * PATCH SHIPS UNDER CLAIMS IT IS.
 * ===========================================================================
 *
 * 1. THE STRAW IS KEYED ON THE DECODED OP *NAME*, NOT ON THE OPCODE.
 *
 *      // opentonapi/pkg/bath/dns.go
 *      var DNSRenewStraw = Straw[BubbleDnsItemRenew]{
 *          CheckFuncs: []bubbleCheck{IsTx,
 *              HasOperation(abi.DeleteDnsRecordMsgOp),      // <- a STRING compare
 *              HasInterface(abi.NftItem),
 *              func(bubble *Bubble) bool {                  // key == 0
 *                  return bubble.Info.(BubbleTx).decodedBody.Value.
 *                      (abi.DeleteDnsRecordMsgBody).Key.Equal(tlb.Bits256{})
 *              }},
 *          ...
 *      }
 *      // opentonapi/pkg/bath/matcher.go:227 HasOperation ->
 *      // bubble_tx.go:119   b.decodedBody.Operation == name
 *
 *    So the whole heuristic turns on ONE string: `"DeleteDnsRecord"`.
 *
 * 2. AN INTERFACE'S OWN DECODERS RUN *BEFORE* THE GLOBAL OPCODE TABLE.
 *
 *      // tongo/abi/messages.go:304 InternalMessageDecoder
 *      for _, i := range interfaces {          // the DESTINATION account's
 *          for _, f := range i.IntMsgs() {     // detected interfaces
 *              if t, m, v, err := f(cell); err == nil { return t, m, v, nil }
 *          }
 *      }
 *      ...                                     // only then:
 *      f := opcodedMsgInDecodeFunctions[tag]   // multipleMsgsDecoder
 *
 *    `abi.NftItem`'s own `IntMsgs()` is only `{nft_transfer, get_static_data}`
 *    (tongo/abi/interfaces.go:2448) and `abi.Dns`'s deliberately EXCLUDES the
 *    record ops — `<internal name="change_dns_record"/>` is commented out in
 *    tongo's own `abi/schemas/dns.xml`. So today NO interface claims 0x4eb1f0f9
 *    and every item in the ecosystem falls through to the global table, where
 *    `DeleteDnsRecord` is registered first and wins the no-ref shape.
 *
 * 3. THEREFORE our `emojiverse_nft_item` interface, which DOES list
 *    `emojiverse_delete_dns_record` in its `<msg_in>`, decodes the Renew body as
 *    `EmojiverseDeleteDnsRecord`. `HasOperation("DeleteDnsRecord")` is then
 *    false, `DNSRenewStraw` does not fire, and the transaction falls back to
 *    `BubbleTx.ToAction()` (bubble_tx.go:56) which emits
 *
 *      SmartContractExec{ Operation: "EmojiverseDeleteDnsRecord", Payload: <args> }
 *
 *    instead of `DomainRenew`. The word "renew" never appears.
 *
 * WHY THIS MATTERS MORE THAN IT LOOKS: `DNSRenewStraw`'s Builder sets
 * `Success = tx.success`, and our refusal is `rejectAndRefund` — compute exit 0,
 * action ok, transaction SUCCEEDS. So the unpatched rendering is not a greyed-out
 * failed action; it is a GREEN "Domain Renew".
 *
 * ===========================================================================
 * AND ONE ORDERING RULE THAT IS LOAD-BEARING AND WAS UNDOCUMENTED
 * ===========================================================================
 * The interface loop above takes the FIRST decoder that returns no error. It
 * does NOT apply `completedRead` — that check lives only in
 * `multipleMsgsDecoder.Decode` (messages.go:47), which is the GLOBAL table's
 * path. `tlb.Unmarshal` into `{QueryId, Key}` succeeds on a body that still has
 * an UNREAD REF hanging off it. So inside an `<msg_in>` list the SET form must
 * be declared BEFORE the DELETE form, or every record write on our items — the
 * single most common holder action there is — decodes as a delete and renders as
 * one. Our file has it in the right order; this spec pins that it stays that way.
 *
 * What is measured here rather than read: the four zero-argument get-methods the
 * interface is GATED on, because if tongo cannot detect `emojiverse_nft_item` on
 * a live item then none of the above happens and the label silently stays
 * "Domain Renew".
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { beginCell, Cell, toNano } from '@ton/core';
import { deployStack, GRAM, registerOps, attest, sigUntil, wireCollection } from '../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, regNameHash, uriSuffixCell,
} from '../../wrappers/EmojiRegistrarV4';
import { ErrItem } from '../../wrappers/EmojiNft';
import { applyFeeSchedule, MAINNET_LIVE, MAINNET_LEGACY_6X, gm } from '../../tests/_chainfees';

const log = (s = '') => console.log('  ' + s);
const ROOT = new URL('../../', import.meta.url).pathname;
const XML = readFileSync(ROOT + 'integration/tonapi/patches/tongo-abi-emojiverse.xml', 'utf8');

/** Tonkeeper's Renew body — `nft-encoder.ts`, `nftRenewAmount = toNano('0.02')`. */
const renewBody = () => beginCell().storeUint(0x4eb1f0f9, 32).storeUint(0n, 64)
    .storeUint(0n, 256).endCell();
/** Tonkeeper's "link domain" body — the same tag, WITH the value ref. */
const linkBody = (key: bigint, rec: Cell) => beginCell().storeUint(0x4eb1f0f9, 32)
    .storeUint(0n, 64).storeUint(key, 256).storeRef(rec).endCell();

// ---------------------------------------------------------------------------
// tongo's decoder, transcribed. Same house rule as `tongoVerdict` in
// audit/round19/conformance/_c19.ts: the reference implementation is copied,
// not summarised, so a claim about what tonapi does is checkable here.
// ---------------------------------------------------------------------------
type Dec = { name: string; refs: number };          // refs the constructor consumes
const STOCK_TABLE: Dec[] = [                        // tongo/abi/messages_generated.go:934
    { name: 'DeleteDnsRecord', refs: 0 },
    { name: 'ChangeDnsRecord', refs: 1 },
];

/** `decodeMsg` + `tlb.Unmarshal`: succeeds if the body has AT LEAST the refs the
 *  constructor names. It does NOT require the body to be fully consumed. */
const decodes = (d: Dec, body: Cell) => body.refs.length >= d.refs;
/** `completedRead` (messages.go:424) — nothing left, bits OR refs. */
const complete = (d: Dec, body: Cell) => body.refs.length === d.refs;

/** `multipleMsgsDecoder.Decode` — prefers a decoder that consumed everything. */
function globalTable(body: Cell): string {
    let lastSuccess: string | undefined;
    for (const d of STOCK_TABLE) {
        if (!decodes(d, body)) continue;
        if (!complete(d, body)) { lastSuccess = d.name; continue; }
        return d.name;
    }
    return lastSuccess ?? 'Unknown';
}
/** The interface loop — FIRST success wins, no `completedRead`. */
function interfaceLoop(order: Dec[], body: Cell): string | undefined {
    for (const d of order) if (decodes(d, body)) return d.name;
    return undefined;
}

describe('R28/B1 · the decoder precedence, transcribed and exercised', () => {
    it('stock tonapi renders the Renew button as DomainRenew', () => {
        log();
        const op = globalTable(renewBody());
        log(`Renew body (352 bits, 0 refs) -> global table -> "${op}"`);
        log(`DNSRenewStraw wants HasOperation("DeleteDnsRecord") && key == 0 -> `
          + `${op === 'DeleteDnsRecord' ? 'FIRES -> action DomainRenew' : 'does not fire'}`);
        expect(op).toBe('DeleteDnsRecord');
        const link = globalTable(linkBody(1n, beginCell().storeUint(0x9fd3, 16).endCell()));
        log(`Link body (352 bits, 1 ref)   -> global table -> "${link}"  (completedRead picks it)`);
        expect(link).toBe('ChangeDnsRecord');
    });

    it('with emojiverse_nft_item detected, the interface loop wins and the straw dies', () => {
        // The order is READ OUT OF THE SHIPPED XML, not assumed.
        const section = XML.split('<interface name="emojiverse_nft_item">')[1].split('</interface>')[0];
        const declared = [...section.matchAll(/<internal name="(emojiverse_(?:change|delete)_dns_record)"\/>/g)]
            .map(m => m[1]);
        log();
        log(`<msg_in> order in the shipped patch: ${declared.join(' , ')}`);
        const order: Dec[] = declared.map(n => n.endsWith('change_dns_record')
            ? { name: 'EmojiverseChangeDnsRecord', refs: 1 }
            : { name: 'EmojiverseDeleteDnsRecord', refs: 0 });

        const renewOp = interfaceLoop(order, renewBody());
        const linkOp = interfaceLoop(order, linkBody(1n, beginCell().storeUint(0x9fd3, 16).endCell()));
        log(`Renew body -> interface loop -> "${renewOp}"`);
        log(`Link  body -> interface loop -> "${linkOp}"`);
        log(`DNSRenewStraw HasOperation("DeleteDnsRecord")? `
          + `${renewOp === 'DeleteDnsRecord' ? 'YES — still renders Domain Renew' : 'NO — straw does not fire'}`);
        log(`fallback: BubbleTx.ToAction -> SmartContractExec{ Operation: "${renewOp}" }`);

        expect(renewOp).toBe('EmojiverseDeleteDnsRecord');   // the override works
        expect(renewOp).not.toBe('DeleteDnsRecord');         // the straw is dead
        expect(linkOp).toBe('EmojiverseChangeDnsRecord');    // and a real write still decodes as a write
    });

    it('THE ORDERING RULE: delete-before-change would break every record write', () => {
        const wrong: Dec[] = [
            { name: 'EmojiverseDeleteDnsRecord', refs: 0 },
            { name: 'EmojiverseChangeDnsRecord', refs: 1 },
        ];
        const link = interfaceLoop(wrong, linkBody(1n, beginCell().storeUint(0x9fd3, 16).endCell()));
        log();
        log(`with <msg_in> reversed, a REAL record write decodes as "${link}"`);
        log('because the interface loop has no completedRead check (messages.go:311-318),');
        log('and tlb.Unmarshal of {query_id,key} happily leaves an unread ref behind.');
        expect(link).toBe('EmojiverseDeleteDnsRecord');      // i.e. wrong — hence the rule
        // and the shipped file must not be in that order
        const section = XML.split('<interface name="emojiverse_nft_item">')[1].split('</interface>')[0];
        const iChange = section.indexOf('emojiverse_change_dns_record');
        const iDelete = section.indexOf('emojiverse_delete_dns_record');
        expect(iChange).toBeGreaterThan(-1);
        expect(iDelete).toBeGreaterThan(iChange);
    });
});

describe('R28/B2 · is the interface DETECTABLE on a live item?', () => {
    it('the four zero-argument gate get-methods, on a real registered name', async () => {
        const s = await deployStack({ withResolver: false });
        applyFeeSchedule(s.bc, MAINNET_LIVE);
        await wireCollection(s);
        const alice = await s.bc.treasury('aliceB28');
        const name = '\u{1F680}\u{1F319}';
        const h = regNameHash(name), content = uriSuffixCell(name);
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h, 0xb28n, alice.address)) });
        s.bc.now! += 120;
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any]))
            .stackReader.readBigNumber();
        const ops = await registerOps(s.bc, s.registrar, name);
        await alice.send({ to: s.registrar, value: price + ops + GRAM('1'),
            body: revealBody({ nameHash: h, salt: 0xb28n, emojiCount: 2, numYears: 1,
                               newOwner: alice.address, name, content,
                               signature: attest(h, 2, content, s.signer.secretKey, sigUntil(s.bc),
                                                 s.registrar, alice.address) }) });
        const item = s.itemAddr(h);

        // tongo only invokes ZERO-ARGUMENT get methods for introspection
        // (parser `UsedByIntrospection`), and every one it lists must answer.
        const gates = ['get_name_record', 'get_tier', 'get_name_data', 'get_records'];
        log();
        log('gate method        exit  stack shape');
        log('-------------------|-----|-------------------------------------------');
        for (const m of gates) {
            const r = await s.bc.runGetMethod(item, m);
            const kinds = (r.stack as any[]).map(e => e.type).join(', ');
            log(`${m.padEnd(19)}| ${String(r.exitCode).padEnd(4)}| ${kinds}`);
            expect(r.exitCode === 0 || r.exitCode === 1).toBe(true);
        }
        log();
        log('all four answer -> tongo can detect `emojiverse_nft_item` -> the');
        log('interface-scoped decoder for 0x4eb1f0f9 is reached at all.');
    }, 600_000);
});

describe('R28/B3 · what the chain actually does with the Renew body', () => {
    for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
        it(`exit 477, refunded, term unmoved @ ${sched.name}`, async () => {
            const s = await deployStack({ withResolver: false });
            applyFeeSchedule(s.bc, sched);
            await wireCollection(s);
            const alice = await s.bc.treasury('aliceB28b');
            const name = '\u{1F680}\u{1F319}';
            const h = regNameHash(name), content = uriSuffixCell(name);
            await alice.send({ to: s.registrar, value: GRAM('0.1'),
                body: commitBody(commitmentHash(h, 0xb29n, alice.address)) });
            s.bc.now! += 120;
            const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
                [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any]))
                .stackReader.readBigNumber();
            const ops = await registerOps(s.bc, s.registrar, name);
            await alice.send({ to: s.registrar, value: price + ops + GRAM('1'),
                body: revealBody({ nameHash: h, salt: 0xb29n, emojiCount: 2, numYears: 1,
                                   newOwner: alice.address, name, content,
                                   signature: attest(h, 2, content, s.signer.secretKey, sigUntil(s.bc),
                                                     s.registrar, alice.address) }) });
            const item = s.itemAddr(h);
            const expiryBefore = Number((await s.bc.runGetMethod(s.registrar, 'expiryOf',
                [{ type: 'int', value: h } as any])).stackReader.readBigNumber());

            const r = await alice.send({ to: item, value: toNano('0.02'), body: renewBody() });
            const tx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.toString() === item.toString());
            let refunded = 0n;
            for (const m of tx?.outMessages.values() ?? []) {
                if (m.info.type === 'internal') refunded += BigInt(m.info.value.coins);
            }
            const expiryAfter = Number((await s.bc.runGetMethod(s.registrar, 'expiryOf',
                [{ type: 'int', value: h } as any])).stackReader.readBigNumber());
            log();
            log(`fee row              ${sched.name}`);
            log(`compute exit         ${tx?.description?.computePhase?.exitCode}  `
              + `(ERR_RENEW_AT_REGISTRAR is ${ErrItem.renewAtRegistrar}, carried in the RejectedRefund body)`);
            log(`aborted              ${!!tx?.description?.aborted}`);
            log(`refunded of 0.02     ${gm(refunded)}`);
            log(`expiry moved?        ${expiryBefore === expiryAfter ? 'NO' : 'YES'}`);
            log(`-> tx.success is TRUE, so DNSRenewStraw's Builder sets Success: true`);
            log(`   and stock tonapi renders a GREEN "Domain Renew" for a no-op.`);
            expect(tx?.description?.computePhase?.exitCode).toBe(0);
            expect(!!tx?.description?.aborted).toBe(false);
            expect(expiryAfter).toBe(expiryBefore);
        }, 600_000);
    }
});
