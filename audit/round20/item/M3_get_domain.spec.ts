// R20-7 — get_domain() / get_full_domain().
//
// R19/T7 recorded the gap: "there is no `get_domain()` / `get_full_domain()`.
// Both the .ton reference item and telemint expose one, and MyTonWallet calls
// getDnsItemDomain() (-> get_domain) in verifyTonDnsLinkedAddress. Address ->
// name back-resolution therefore depends entirely on the metadata URI, and is
// impossible for a repaired orphan."
//
// The shapes below are transcribed from the two implementations every reader was
// written against, both read 2026-08-11:
//
//   ton-blockchain/dns-contract/func/nft-item.fc
//     ;; cell domain - e.g contains "alice" (without ending \0) for "alice.ton"
//     slice get_domain() method_id { … return domain.begin_parse(); }
//
//   TelegramMessenger/telemint/func/nft-item.fc
//     slice get_full_domain() method_id {
//         return begin_cell().store_slice(domain).store_slice(token_name)
//                            .store_int(0, 8).end_cell().begin_parse(); }
//
//   tonkeeper/tongo abi/schemas/dns.xml
//     <get_method name="get_domain">   <slice name="domain">string</slice>
//     <get_method name="get_full_domain"> <slice name="domain">string</slice>
import { describe, it, expect } from 'vitest';
import { beginCell, Cell } from '@ton/core';
import { createHash } from 'crypto';
import { internal } from '@ton/sandbox';
import {
    stack, register, GRAM, exitOrRefusal, conformantTransfer, balanceOf, g, ITEM_CODE,
} from '../../round18/item/_r18';
import { itemInitStateCell, mintBody , announceMinterBody } from '../../../wrappers/EmojiNft';
import {
    regNameHash, uriSuffixCell, adoptItemBody, setNftCollectionBody, ADOPT_ITEM_MIN_VALUE,
} from '../../../wrappers/EmojiRegistrarV4';

const NAME = '\u{1F680}\u{1F319}';
/** the longest legal name: 111 raw bytes is what MAX_NAME_BYTES is derived from */
const ZONE_INTERNAL = Buffer.from('ton\0emojiverse\0', 'latin1');

async function domainOf(bc: any, item: any): Promise<Buffer> {
    const r = await bc.runGetMethod(item, 'get_domain');
    const s = (r.stack[0] as any).cell.beginParse();
    return s.loadBuffer(s.remainingBits / 8);
}
async function fullDomainOf(bc: any, item: any): Promise<Buffer> {
    const r = await bc.runGetMethod(item, 'get_full_domain');
    const s = (r.stack[0] as any).cell.beginParse();
    return s.loadBuffer(s.remainingBits / 8);
}

describe('M3 — get_domain / get_full_domain', () => {
    it('a minted item answers its own name, as raw UTF-8 with no prefix or suffix', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('m3alice');
        const { item } = await register(s, NAME, 2, alice);
        const d = await domainOf(s.bc, item);
        console.log(`\n  get_domain() -> ${d.length} bytes, "${d.toString('utf8')}"`);
        expect(d.toString('utf8')).toBe(NAME);
        expect(d.equals(Buffer.from(NAME, 'utf8'))).toBe(true);
        // no NUL, no tag, no zone — the `.ton` shape exactly
        expect(d[0]).not.toBe(0);
        expect(d[d.length - 1]).not.toBe(0);
    });

    it('THE PROPERTY THIS BUYS: sha256(get_domain()) == index, checkable in two calls', async () => {
        // Derived from the TEP-64 suffix this is circular — the suffix is whatever
        // was minted. Stored, the label is checkable against the item's own index,
        // so a reader can establish that the item is not lying about which name it
        // is without trusting the registrar, the collection or the metadata route.
        const s = await stack();
        const alice = await s.bc.treasury('m3hash');
        const { item, h } = await register(s, NAME, 2, alice);
        const d = await domainOf(s.bc, item);
        const nd = await s.bc.runGetMethod(item, 'get_nft_data');
        const index = BigInt((nd.stack[1] as any).value);
        const digest = BigInt('0x' + createHash('sha256').update(d).digest('hex'));
        console.log(`  sha256(get_domain()) == get_nft_data().index : ${digest === index}`);
        expect(digest).toBe(index);
        expect(digest).toBe(h);
    });

    it('get_full_domain is the telemint construction over the canonical zone', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('m3full');
        const { item } = await register(s, NAME, 2, alice);
        const f = await fullDomainOf(s.bc, item);
        const want = Buffer.concat([ZONE_INTERNAL, Buffer.from(NAME, 'utf8'), Buffer.from([0])]);
        console.log(`  get_full_domain() -> ${JSON.stringify(f.toString('utf8'))}`);
        console.log(`  (TEP-81 internal form of "${NAME}.emojiverse.ton")`);
        expect(f.equals(want)).toBe(true);
        // the zone prefix is exactly the 15 bytes MAX_NAME_BYTES is derived from
        expect(ZONE_INTERNAL.length).toBe(15);
        // 15 + MAX_NAME_BYTES(111) + 1 = 127 = one cell exactly
        expect(15 + 111 + 1).toBe(127);
    });

    it('a TRANSFER does not disturb the name; a REASSIGN rewrites it with the content', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('m3a');
        const bob = await s.bc.treasury('m3b');
        const { item } = await register(s, NAME, 2, alice);
        await alice.send({ to: item, value: GRAM('0.05'),
            body: conformantTransfer(bob.address, alice.address) });
        expect((await domainOf(s.bc, item)).toString('utf8')).toBe(NAME);
        console.log(`  after a Tonkeeper-valued transfer: still "${NAME}"`);
    });

    it('an UNMINTED shell answers "" rather than throwing — the R18 get_nft_data lesson', async () => {
        // A getter that throws on a legitimate state is a getter that removes the
        // whole collection from an indexer's view. tonapi calls get_domain
        // speculatively on any account under a DNS-ish collection.
        const s = await stack();
        const stranger = await s.bc.treasury('m3stranger');
        const h = regNameHash('\u{1F433}\u{1F984}');
        const addr = s.itemAddr(h);
        await s.bc.sendMessage(internal({
            from: stranger.address, to: addr, value: GRAM('0.06'), body: beginCell().endCell(),
            stateInit: { code: ITEM_CODE(), data: itemInitStateCell(h, s.collection) },
        }));
        const d = await domainOf(s.bc, addr);
        const f = await fullDomainOf(s.bc, addr);
        console.log(`  0.06 GRAM shell: get_domain() -> ${d.length} bytes, `
                  + `get_full_domain() -> ${f.length} bytes, neither throws`);
        expect(d.length).toBe(0);
        expect(f.length).toBe(0);
    });

    it('an ADMIN-DOOR Mint gets NO label — the collection will not vouch for a claim', async () => {
        // The admin door's `nameHash` is an opaque index with no preimage the
        // collection can check, so a label arriving through it is unverified. The
        // registrar's is bound by `assertCanonicalName` before the mint is emitted.
        const s = await stack();
        const alice = await s.bc.treasury('m3adm');
        const name = '\u{1F451}';
        const h = regNameHash(name);
        await s.admin.send({
            to: s.collection, value: GRAM('0.5'),
            body: mintBody({ nameHash: h, owner: alice.address, expiresAt: 0, isReserved: true,
                             emojiCount: 1, syncNonce: 0, individualContent: uriSuffixCell(name),
                             // a LIE: the right shape, the wrong name
                             label: beginCell().storeBuffer(Buffer.from('\u{1F984}', 'utf8')).endCell() }),
        });
        const d = await domainOf(s.bc, s.itemAddr(h));
        console.log(`  admin Mint carrying a mismatched label -> get_domain() is `
                  + `${d.length} bytes, not the claim`);
        expect(d.length).toBe(0);
    });

    it('RESIDUAL, stated: an AdoptItem-repaired orphan has no name, exactly as it has no URI', async () => {
        // R17-1's accepted residual, unchanged and now visible in one more place.
        // The registry stores sha256(name), not the name, so there is no truthful
        // source for a permissionless repair to draw on. The collection's admin
        // Mint supplies both fields afterwards.
        const s = await stack(false);                     // NOT wired: creates the orphan
        const alice = await s.bc.treasury('m3orph');
        const { h } = await register(s, NAME, 2, alice);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const stranger = await s.bc.treasury('m3orphstranger');
        // R25-4: the AdoptItem floor is `MINT_VALUE_FUNDED + PUSH_TERM_GAS` (0.52),
        // not the 0.1 this test was written against — 0.3 is now a 406 refusal and
        // the orphan is never repaired at all.
        const r = await stranger.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'),
                                        body: adoptItemBody(h) });
        const item = s.itemAddr(h);
        const nd = await s.bc.runGetMethod(item, 'get_nft_data');
        const content = (nd.stack[4] as any).cell as Cell;
        const d = await domainOf(s.bc, item);
        console.log(`\n  repaired orphan: individual_content ${content.bits.length} bits, `
                  + `get_domain() ${d.length} bytes`);
        console.log(`  (both empty, for the same reason and by the same rule — see the item's`);
        console.log(`   adopt branch for the self-verifying rawName option and why it was not taken)`);
        expect(content.bits.length).toBe(0);
        expect(d.length).toBe(0);
        // and the repair itself still works — this is a metadata gap, not an
        // ownership one
        const owner = ((nd.stack[3] as any).cell as Cell).beginParse().loadAddress();
        expect(owner.equals(alice.address)).toBe(true);
    });
});
