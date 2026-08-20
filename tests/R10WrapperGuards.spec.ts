// R10WrapperGuards.spec.ts — the wrapper layer's OWN guards and parsers, driven
// against the real contracts.
//
// R10WireFormat.spec.ts proves the BYTES match. This file proves the two things
// byte-shape cannot show:
//
//   1. Where the wrapper's deploy-time validator disagrees with the contract's
//      runtime validator on the SAME value. `assertDeployableCollection` exists
//      solely so a genesis state the setter would refuse cannot be deployed
//      ("the constructor must not accept what the setter refuses" — R7-15). Every
//      rule the setter has gained since then has to be mirrored, or the guard is
//      a partial one that reads as complete.
//   2. Whether the wrapper's PARSERS survive attacker-chosen input. A record cell
//      is written by whoever owns the name; R8-9 hardened tonDnsClient's reader
//      against exactly that and did not touch its sibling in EmojiResolverV2.ts.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell, contractAddress } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import {
    deployStack, GRAM, YEAR, exitOf, exitOrRefusal, Stack, COL_CODE, ITEM_CODE,
    regNameHash, uriSuffixCell, sigUntil } from './_fixture';
import {
    commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody, attestationHashV2, signerRotationHash,
    encodeUriSuffix, decodeUriSuffix, ATTESTATION_DOMAIN, ROTATION_DOMAIN, ATT_PURPOSE,
    uriSuffixBytes, URI_BYTES_PER_CELL, URI_MAX_CELLS,
} from '../wrappers/EmojiRegistrarV4';
import {
    collectionStorageCell, offchainContentCell, uriPrefixCell, setContentBody,
    itemAddress, CollectionConfig, announceMinterBody } from '../wrappers/EmojiNft';
import {
    setRecordBody, walletRecordCell, parseWalletRecord, verifyPrimaryName,
    CATEGORY_WALLET,
} from '../wrappers/EmojiResolverV2';

const ERR_BAD_CONTENT = 409;
// R13-2: the ed25519 guard in Reveal refunds instead of throwing; the code is unchanged.
const ERR_BAD_SIGNATURE = 402;

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

async function stack() {
    s = await deployStack({ fund: '400' });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    alice = await s.bc.treasury('alice-r10');
}

async function buy(who: SandboxContract<TreasuryContract>, name: string, salt: bigint) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    await who.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, who.address)) });
    s.bc.now! += 120;
    await who.send({
        to: s.registrar, value: GRAM('60'),
        body: revealBody({
            nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: who.address, name,
            content, signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, who.address),
        }),
    });
    return h;
}

const baseCfg = (commonContent: Cell): CollectionConfig => ({
    admin: new Address(0, Buffer.alloc(32, 1)),
    minter: new Address(0, Buffer.alloc(32, 2)),
    itemCode: ITEM_CODE(),
    collectionContent: offchainContentCell('https://x.example/c.json'),
    commonContent,
    royalty: { numerator: 5, denominator: 100, destination: new Address(0, Buffer.alloc(32, 3)) },
});

// ---------------------------------------------------------------------------
// 1. assertDeployableCollection vs the collection's own SetContent
// ---------------------------------------------------------------------------

describe('R10-9 collectionStorageCell guard vs SetContent guard', () => {
    beforeAll(stack);

    /** exit code the LIVE contract gives for this commonContent via SetContent */
    async function setContentExit(commonContent: Cell): Promise<number | undefined> {
        const r = await s.admin.send({
            to: s.collection, value: GRAM('0.3'),
            body: setContentBody(offchainContentCell('https://x.example/c.json'), commonContent),
        });
        return exitOf(r, s.collection);
    }

    /** does the WRAPPER refuse to build a genesis state with this commonContent? */
    function builderRefuses(commonContent: Cell): boolean {
        try { collectionStorageCell(baseCfg(commonContent)); return false; } catch { return true; }
    }

    const probes: { label: string; cell: Cell }[] = [
        { label: 'no trailing slash', cell: uriPrefixCell('https://api.emojiverse.xyz/item') },
        { label: 'empty', cell: beginCell().endCell() },
        { label: 'not byte-aligned', cell: beginCell().storeBuffer(Buffer.from('https://x/i/')).storeUint(0, 3).endCell() },
        { label: 'carries a ref', cell: beginCell().storeBuffer(Buffer.from('https://x/i/')).storeRef(beginCell().endCell()).endCell() },
        { label: 'over 900 bits', cell: beginCell().storeBuffer(Buffer.alloc(120, 0x61)).endCell() },
        { label: 'good', cell: uriPrefixCell('https://api.emojiverse.xyz/item/') },
    ];

    it('every commonContent the setter refuses is also refused by the builder', async () => {
        const rows: string[] = [];
        for (const p of probes) {
            const chainExit = await setContentExit(p.cell);
            const chainRefuses = chainExit === ERR_BAD_CONTENT;
            const wrapperRefuses = builderRefuses(p.cell);
            rows.push(`${p.label.padEnd(20)} chain=${chainRefuses ? 'REFUSE' : `accept(${chainExit})`}`
                + `  builder=${wrapperRefuses ? 'REFUSE' : 'accept'}`);
            if (chainRefuses && !wrapperRefuses) {
                rows.push(`   ^^ ASYMMETRY: deployable genesis state the setter would reject`);
            }
        }
        console.log('\n' + rows.join('\n'));
        // The contract-side rule set, as of R9-4:
        //   refs == 0, 8 <= bits <= 900, bits % 8 == 0, last byte == '/'
        // The builder checks only the first two.
        for (const p of probes) {
            const chainRefuses = (await setContentExit(p.cell)) === ERR_BAD_CONTENT;
            expect(builderRefuses(p.cell),
                `commonContent "${p.label}": chain refuses=${chainRefuses}, builder refuses`)
                .toBe(chainRefuses);
        }
    });

    it('WHY the guard matters: a slash-less genesis breaks the URI for EVERY item', async () => {
        // Build the storage cell WITHOUT the wrapper's validator, i.e. exactly the
        // bytes `collectionStorageCell` emitted before R10-1, and deploy them.
        // This is what the missing rule let an operator ship.
        const bad = baseCfg(uriPrefixCell('https://api.emojiverse.xyz/item'));
        const dns = beginCell().storeAddress(bad.admin).storeAddress(null).storeUint(0, 32).endCell();
        const ops = beginCell()
            .storeUint(bad.royalty.numerator, 16).storeUint(bad.royalty.denominator, 16)
            .storeAddress(bad.royalty.destination).storeRef(dns).storeMaybeRef(null)
            .storeBit(false).storeAddress(null).storeUint(0, 32)
            .storeAddress(null).storeUint(0, 32).endCell();
        const data = beginCell()
            .storeUint(0n, 64).storeAddress(bad.admin).storeAddress(bad.minter)
            .storeRef(bad.itemCode).storeRef(bad.collectionContent)
            .storeRef(bad.commonContent).storeRef(ops).endCell();
        const addr = contractAddress(0, { code: COL_CODE(), data });
        await s.bc.sendMessage(internal({
            from: s.admin.address, to: addr, value: GRAM('5'),
            body: beginCell().endCell(), stateInit: { code: COL_CODE(), data },
        }));
        const r = await s.bc.runGetMethod(addr, 'get_nft_content', [
            { type: 'int', value: 0n } as any,
            { type: 'cell', cell: uriSuffixCell('\u{1F680}\u{1F319}') } as any]);
        const composed = r.stackReader.readCell();
        const p = composed.beginParse();
        expect(p.loadUint(8)).toBe(0x01);
        const prefix = p.loadBuffer(p.remainingBits / 8).toString('utf8');
        const suffix = p.loadRef().beginParse();
        const uri = prefix + suffix.loadBuffer(suffix.remainingBits / 8).toString('utf8');
        console.log('composed URI:', uri);
        // R20-6: the suffix is percent-encoded ASCII on chain now, so the
        // composed URI carries `%F0%9F...`. The point of THIS test is the
        // missing `/` separator, and it is just as visible.
        expect(uri).toBe('https://api.emojiverse.xyz/item%F0%9F%9A%80%F0%9F%8C%99');   // no separator
        expect(uri.includes('/item%')).toBe(true);       // the item route is unreachable
    });
});

// ---------------------------------------------------------------------------
// 2. parseWalletRecord on attacker-chosen records
// ---------------------------------------------------------------------------

describe('R10-10 parseWalletRecord vs a poisoned record', () => {
    beforeAll(stack);

    it('a name owner can store a record that makes parseWalletRecord throw', async () => {
        const h = await buy(alice, '\u{1F680}\u{1F319}', 555n);
        // the tag a client keys off, and then nothing — 16 bits, no address.
        const poisoned = beginCell().storeUint(0x9fd3, 16).endCell();
        const w = await alice.send({
            to: s.resolver, value: GRAM('0.3'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: poisoned }),
        });
        expect(exitOf(w, s.resolver)).toBe(0);   // the resolver accepts it

        const got = await s.bc.runGetMethod(s.resolver, 'dnsresolve', [
            { type: 'slice', cell: beginCell()
                .storeBuffer(Buffer.from('\u{1F680}\u{1F319}', 'utf-8')).storeUint(0, 8).endCell() } as any,
            { type: 'int', value: CATEGORY_WALLET } as any]);
        got.stackReader.readBigNumber();
        const record = got.stackReader.readCellOpt()!;
        expect(record.equals(poisoned)).toBe(true);

        // verifyPrimaryName is safe — it wraps the call in try/catch.
        expect(verifyPrimaryName(record, alice.address)).toBe(false);
        // parseWalletRecord, the exported primitive, is NOT.
        expect(() => parseWalletRecord(record)).toThrow();
    });

    it('the same hostile shapes tonDnsClient was hardened against (R8-9)', () => {
        const shapes: [string, Cell][] = [
            ['empty cell', beginCell().endCell()],
            ['tag only', beginCell().storeUint(0x9fd3, 16).endCell()],
            ['tag + 1 bit', beginCell().storeUint(0x9fd3, 16).storeUint(0, 1).endCell()],
            ['tag + truncated addr', beginCell().storeUint(0x9fd3, 16).storeUint(0b10, 2).storeUint(0, 100).endCell()],
            ['tag + addr_none', beginCell().storeUint(0x9fd3, 16).storeUint(0, 2).endCell()],
        ];
        for (const [label, c] of shapes) {
            expect(verifyPrimaryName(c, new Address(0, Buffer.alloc(32, 9))), `${label}: verifyPrimaryName`)
                .toBe(false);
            expect(() => parseWalletRecord(c), `${label}: parseWalletRecord`).toThrow();
        }
        // the well-formed one still round-trips
        const good = new Address(0, Buffer.alloc(32, 7));
        expect(parseWalletRecord(walletRecordCell(good)).equals(good)).toBe(true);
        expect(verifyPrimaryName(walletRecordCell(good), good)).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// 3. Clean-bill checks: item addressing, attestation preimage, URI codec
// ---------------------------------------------------------------------------

describe('R10-11 itemInitStateCell hashes to the address the COLLECTION computes', () => {
    beforeAll(stack);

    it('wrapper itemAddress() == get_nft_address_by_index() for many indices', async () => {
        const idxs = [0n, 1n, (1n << 255n), (1n << 256n) - 1n,
                      regNameHash('\u{1F680}\u{1F319}'), regNameHash('\u{1F984}\u{1F409}')];
        for (const i of idxs) {
            const onchain = (await s.bc.runGetMethod(s.collection, 'get_nft_address_by_index',
                [{ type: 'int', value: i } as any])).stackReader.readAddress();
            expect(itemAddress(ITEM_CODE(), i, s.collection).toString(),
                `index ${i}`).toBe(onchain.toString());
        }
    });

    it('a really minted item lives at the wrapper-predicted address and parses its storage', async () => {
        const h = await buy(alice, '\u{1F984}\u{1F409}', 777n);
        const predicted = itemAddress(ITEM_CODE(), h, s.collection);
        const d = await s.bc.runGetMethod(predicted, 'get_nft_data');
        expect(d.stackReader.readBoolean()).toBe(true);              // init
        expect(d.stackReader.readBigNumber()).toBe(h);              // index
        expect(d.stackReader.readAddress().toString()).toBe(s.collection.toString());
        expect(d.stackReader.readAddress().toString()).toBe(alice.address.toString());
    });
});

describe('R10-12 attestation + rotation preimages are field-bound on both sides', () => {
    beforeAll(stack);

    const H = regNameHash('\u{1F980}\u{1F419}');
    const C = uriSuffixCell('\u{1F980}\u{1F419}');

    it('the wrapper preimage is exactly the documented cell shape', () => {
        const reg = s.registrar;
        // R14-1: the DOMAIN cell gained an 8-bit PURPOSE, naming which of the four
        // issuance paths the signature opens. Before it, Reveal / StartAuction /
        // AdminMint / AdminImport verified the identical preimage, so one
        // signature was valid at all four — and an AdminImport attestation, which
        // is generated in bulk for a whole migration and handed to a script, was
        // spendable in a public Reveal.
        // R24-1: the DOMAIN cell then gained a 267-bit `boundSender` at its END,
        // naming who may SPEND the signature — the payer, not the recipient. The
        // domain cell goes 563 -> 830 bits of 1023 and the outer cell is
        // unchanged at 592 + 1 ref, so no message body moved. ATTESTATION_DOMAIN
        // is bumped 0x454E5301 -> 0x454E5303 in the same round, which is what
        // makes every pre-R24 signature dead rather than merely mis-scoped.
        const domain = beginCell().storeUint(ATTESTATION_DOMAIN, 32).storeAddress(reg)
            .storeUint(0n, 256).storeUint(ATT_PURPOSE.reveal, 8)
            .storeAddress(alice.address).endCell();
        expect(domain.bits.length, 'R24-1: the domain cell is 830 bits').toBe(830);
        const expected = beginCell()
            .storeUint(H, 256).storeUint(3, 16)
            .storeUint(BigInt('0x' + C.hash().toString('hex')), 256)
            .storeUint(4102444800, 64).storeRef(domain).endCell();
        expect(expected.bits.length, 'R24-1: the outer preimage cell is unchanged at 592 bits').toBe(592);
        expect(expected.refs.length).toBe(1);
        expect(attestationHashV2(H, 3, C, 4102444800, reg, alice.address, 0n)
            .equals(expected.hash())).toBe(true);
        // ...and the same call with a different purpose is a DIFFERENT preimage.
        expect(attestationHashV2(H, 3, C, 4102444800, reg, alice.address, 0n, ATT_PURPOSE.adminImport)
            .equals(expected.hash())).toBe(false);
        // R24-1: ...and so is the same call bound to a different SPENDER. This is
        // the whole finding — the preimage used to be identical for every payer.
        expect(attestationHashV2(H, 3, C, 4102444800, reg, new Address(0, Buffer.alloc(32, 0xee)), 0n)
            .equals(expected.hash())).toBe(false);

        const k = Buffer.alloc(32, 0x5a);
        expect(signerRotationHash(k, reg).equals(
            beginCell().storeUint(ROTATION_DOMAIN, 32).storeAddress(reg)
                .storeUint(BigInt('0x' + k.toString('hex')), 256).endCell().hash())).toBe(true);
    });

    it('every field is load-bearing: perturbing any one makes the chain reject', async () => {
        const other = new Address(0, Buffer.alloc(32, 0xee));
        // R14B1-16: every signature here names the SAME window explicitly, and the
        // body below echoes it, so the only thing that varies between rows is the
        // field being perturbed. The 'wrong sigValidUntil' row moves it by one
        // second rather than to the year 2100, because MAX_SIG_WINDOW would now
        // refuse the latter with 425 and the row is about 402.
        const until = sigUntil(s.bc);
        // R24-1 adds a SEVENTH field to this table — `boundSender`. Every row
        // below now binds `alice`, who is the wallet that sends the reveal, and
        // the new last row binds someone else while alice spends it. That row is
        // the R24-1 finding itself: before the binding existed the preimage was
        // identical for every payer, so a signature harvested from any of the ~15
        // refund paths that publish it was spendable by whoever saw it first.
        const perturbations: [string, Buffer][] = [
            ['wrong nameHash', signAttestationV2(H + 1n, 2, C, s.signer.secretKey, until, s.registrar, alice.address)],
            ['wrong emojiCount', signAttestationV2(H, 3, C, s.signer.secretKey, until, s.registrar, alice.address)],
            ['wrong content', signAttestationV2(H, 2, uriSuffixCell('z'), s.signer.secretKey, until, s.registrar, alice.address)],
            ['wrong sigValidUntil', signAttestationV2(H, 2, C, s.signer.secretKey, until + 1, s.registrar, alice.address)],
            ['wrong registrar', signAttestationV2(H, 2, C, s.signer.secretKey, until, other, alice.address)],
            ['wrong policyHash', signAttestationV2(H, 2, C, s.signer.secretKey, until, s.registrar, alice.address, 1n)],
            ['wrong boundSender', signAttestationV2(H, 2, C, s.signer.secretKey, until, s.registrar, other)],
        ];
        const name = '\u{1F980}\u{1F419}';
        let salt = 900n;
        for (const [label, sig] of perturbations) {
            salt += 1n;
            await alice.send({ to: s.registrar, value: GRAM('0.1'),
                body: commitBody(commitmentHash(H, salt, alice.address)) });
            s.bc.now! += 120;
            const r = await alice.send({ to: s.registrar, value: GRAM('60'),
                body: revealBody({ nameHash: H, salt, emojiCount: 2, numYears: 1,
                    sigValidUntil: until,
                    newOwner: alice.address, name, content: C, signature: sig }) });
            // R13-2: the ed25519 guard REFUNDS now instead of throwing, so the
            // compute exit is 0 and 402 rides in the RejectedRefund body.
            // `exitOrRefusal` reads whichever channel the contract used — and
            // since it can name the code, this pins ERR_BAD_SIGNATURE exactly
            // rather than the old "something non-zero happened".
            expect(exitOrRefusal(r, s.registrar), `${label} must be rejected with ERR_BAD_SIGNATURE`)
                .toBe(ERR_BAD_SIGNATURE);
        }
        // …and the correct one is accepted, so the rejections above are not
        // "everything fails" noise.
        salt += 1n;
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(H, salt, alice.address)) });
        s.bc.now! += 120;
        const ok = await alice.send({ to: s.registrar, value: GRAM('60'),
            body: revealBody({ nameHash: H, salt, emojiCount: 2, numYears: 1,
                newOwner: alice.address, name,
                content: C, signature: signAttestationV2(H, 2, C, s.signer.secretKey, sigUntil(), s.registrar, alice.address) }) });
        expect(exitOf(ok, s.registrar)).toBe(0);
    });
});

describe('R10-13 URI codec round-trip and injectivity', () => {
    it('encode/decode round-trips every registrable name shape', () => {
        const names = ['\u{1F680}\u{1F319}', '#️⃣', '\u{1F680}#️⃣',
                       '*️⃣', '1️⃣', '\u{1F1FA}\u{1F1F8}',
                       '#️⃣'.repeat(7)];
        for (const n of names) {
            const enc = encodeUriSuffix(n).toString('utf-8');
            expect(decodeUriSuffix(enc), n).toBe(n);
            expect(enc.includes('#')).toBe(false);
            expect(enc.includes('?')).toBe(false);
            // R20-6: one cell is no longer the bound — the suffix is a bounded
            // TEP-64 snake chain, and `#️⃣`x7 is 147 encoded bytes.
            expect(encodeUriSuffix(n).length).toBeLessThanOrEqual(URI_BYTES_PER_CELL * URI_MAX_CELLS);
            expect(uriSuffixBytes(uriSuffixCell(n)).equals(encodeUriSuffix(n))).toBe(true);
        }
    });

    it('`%` is NOT escaped, so the codec is not injective over signer-supplied content', () => {
        // a name can never contain `%` (after R9-2 the only ASCII is 0-9 # *), but
        // `content` is signer-supplied and need only satisfy assertUriSuffix,
        // which permits `%`. Two different suffixes then decode to the same string.
        expect(encodeUriSuffix('#').toString()).toBe('%23');
        expect(encodeUriSuffix('%23').toString()).toBe('%23');       // unchanged
        expect(decodeUriSuffix('%23')).toBe('#');
        expect(decodeUriSuffix(encodeUriSuffix('%23').toString())).toBe('#');   // != '%23'
    });
});
