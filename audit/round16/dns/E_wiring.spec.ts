// R16/DNS · E — the wiring the launch config actually ships, and the client gate.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell, beginCell } from '@ton/core';
import { SandboxContract, TreasuryContract, createShardAccount, internal } from '@ton/sandbox';
import { createHash } from 'node:crypto';
import { deployStack, GRAM, Stack } from '../../../tests/_fixture';
import { setNftCollectionBody } from '../../../wrappers/EmojiRegistrarV4';
import { itemSetRecordBody, setResolverBody , announceMinterBody } from '../../../wrappers/EmojiNft';
import { walletRecordCell, CATEGORY_WALLET } from '../../../wrappers/EmojiResolverV2';
import { resolve, formatTrace } from '../../../wrappers/tonDnsClient';
import { matchEmojiZone, EMOJI_ZONE, PARENTS } from '../../../integration/emojiZone';
import {
    MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_FOUNDATION_ITEM, cells,
} from '../../../tests/fixtures/mainnetDns';
import { resolveAt, subOf, readRecord, register, zoneQuery } from './_dnsfix';

const sha256 = (s: string) => BigInt('0x' + createHash('sha256').update(s, 'utf8').digest('hex'));
const CAT_NEXT_RESOLVER = sha256('dns_next_resolver');
const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
const ITEM_OWNER = () => Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9');
const NAME = '🚀🌙';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

const delegateBody = (to: Address) => beginCell()
    .storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
    .storeUint(CAT_NEXT_RESOLVER, 256)
    .storeRef(beginCell().storeUint(0xba93, 16).storeAddress(to).endCell())
    .endCell();

async function ask(at: Address, bytes: Buffer, category: bigint) {
    const r = await s.bc.runGetMethod(at, 'dnsresolve',
        [{ type: 'slice', cell: beginCell().storeBuffer(bytes).endCell() } as any,
         { type: 'int', value: category } as any]);
    if (r.exitCode !== 0) throw new Error(`exit_code ${r.exitCode}`);
    const e: any = r.stack[1];
    return { bits: Number((r.stack[0] as any).value), data: (e?.type === 'cell' ? e.cell : null) as Cell | null };
}
const client = async (address: string, _m: string, args: { subdomain: Buffer; category: bigint }) =>
    ask(Address.parse(address), args.subdomain, args.category);

beforeEach(async () => {
    // THE LAUNCH CONFIG: no AddResolver (docs/LAUNCH_READINESS.md: "AddResolver —
    // NEVER"; preflight D-1 is a FAIL-severity check that resolverCount() is 0).
    s = await deployStack({ fund: '100' });
    alice = await s.bc.treasury('alice');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    for (const a of MAINNET_DNS_ACCOUNTS) {
        const { code, data } = cells(a);
        await s.bc.setShardAccount(a.address, createShardAccount({
            address: a.address, code, data, balance: GRAM('100'), workchain: a.address.workChain,
        }));
    }
});

// NOTE: this reproduces, but it is NOT a finding — tests/R12ExtensionPaths.spec.ts
// already pins both halves ("THE OLD INSTRUCTION IS NOW FATAL"). Kept as the
// confirmation that the R12 wiring claim holds under the LAUNCH config
// (resolverCount() == 0), which that suite does not assert, and as the evidence
// that `collection_resolver()`'s own docstring — "which record contract this zone
// currently delegates to" — has been false since R12.
describe('E1 · pointing a .ton parent at collection_resolver() kills the zone', () => {
    it('the legacy resolver answers 0 for every name under the shipped config', async () => {
        const rc = (await s.bc.runGetMethod(s.registrar, 'resolverCount', [])).stackReader.readNumber();
        expect(rc, 'the launch config registers no resolver').toBe(0);

        const { item } = await register(s, alice, NAME, 2);
        // records go where R12 says they go: the name's own item
        await alice.send({
            to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }),
        });

        // production points this at the deployed resolver (deploy order step 3,
        // "then wire"); handover is unlocked at bootstrap so it applies instantly.
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: setResolverBody(s.resolver) });
        // collection_resolver() still publishes an address and its docstring still
        // calls it "which record contract this zone currently delegates to"
        const published = (await s.bc.runGetMethod(s.collection, 'collection_resolver', []))
            .stackReader.readAddress();
        expect(published.toString()).toBe(s.resolver.toString());

        const viaResolver = await resolveAt(s, published, subOf(zoneQuery(NAME)), CATEGORY_WALLET);
        const viaCollection = await resolveAt(s, s.collection, subOf(zoneQuery(NAME)), CATEGORY_WALLET);
        console.log(`[E1] resolverCount=${rc}. collection_resolver() = ${published.toString().slice(0, 12)}..\n` +
            `     ask THAT address for ${NAME}     -> bits=${viaResolver.bits} (0 = LOOKUP FAILED)\n` +
            `     ask the collection for ${NAME}  -> bits=${viaCollection.bits} ` +
            `tag=0x${readRecord(viaCollection.cell).tag.toString(16)}`);
        expect(viaResolver.bits, 'the published resolver knows nothing about the name').toBe(0);
        expect(viaCollection.bits).toBeGreaterThan(0);

        // and end to end from the mainnet root, with the parent pointed there
        await s.bc.sendMessage(internal({
            from: ITEM_OWNER(), to: MAINNET_FOUNDATION_ITEM.address,
            value: GRAM('0.05'), body: delegateBody(published),
        }));
        const dark = await resolve(client, MAINNET_ROOT.address.toString(), `${NAME}.foundation.ton`);
        console.log('[E1] parent -> collection_resolver():\n' + formatTrace(dark));
        expect(dark.ok).toBe(false);

        // the same message aimed at the collection works
        await s.bc.sendMessage(internal({
            from: ITEM_OWNER(), to: MAINNET_FOUNDATION_ITEM.address,
            value: GRAM('0.05'), body: delegateBody(s.collection),
        }));
        const good = await resolve(client, MAINNET_ROOT.address.toString(), `${NAME}.foundation.ton`);
        console.log(`[E1] parent -> collection: ok=${good.ok} -> ${good.address}`);
        expect(good.ok, good.reason).toBe(true);
        expect(good.address!.toString()).toBe(alice.address.toString());
    });
});

describe('E2 · matchEmojiZone, the client-side gate', () => {
    // R26-I1 — INVERTED IN PLACE. This test recorded a real defect and is now
    // the pin that it stays fixed.
    //
    // `matchEmojiZone`'s local was NAMED `lower` and was only `.trim()`ed, so
    // `🚀🌙.EMJ` returned undefined while `emojiNames.parseEmojiName` — the other
    // parser in the SAME KIT — resolved it via `asciiLower`. TEP-81: "TON apps
    // and services convert all domains to lowercase before performing a TON DNS
    // lookup in order to obtain case-insensitivity." iOS auto-capitalises and
    // address-bar / QR paths upper-case, so this was an ordinary user path where
    // one file in the kit answered and the other did not — the exact class
    // R25-10 was about, in the same two files.
    //
    // The fold is ASCII-only and length-preserving on purpose: `toLowerCase()`
    // over the whole string can alter the emoji label, which `emojiNames.ts`
    // already documents, and `base` is still sliced from the ORIGINAL trimmed
    // input so it echoes back what the user typed.
    it('is case-INSENSITIVE on the suffix, and does not case-fold the label', () => {
        const rows: string[] = [];
        const cases = [
            `${NAME}.emoji`, `${NAME}.EMOJI`, `${NAME}.Emoji`,
            `${NAME}.emj`, `${NAME}.EMJ`,
            `${NAME}.emojiverse.ton`, `${NAME}.emojiverse.TON`, `${NAME}.EmojiVerse.ton`,
            `${NAME}.emoji.`, ` ${NAME}.emoji `,
        ];
        for (const c of cases) rows.push(`  ${JSON.stringify(c).padEnd(34)} -> ` +
            `${JSON.stringify(matchEmojiZone(c) ?? null)}`);
        console.log('[E2]\n' + rows.join('\n'));
        expect(matchEmojiZone(`${NAME}.emoji`)).toBeDefined();
        // DNS labels are case-insensitive; every .ton client lowercases first.
        // These four were the FALSE REJECTS — "a name that silently will not
        // resolve" — and every one of them now resolves to the canonical
        // lowercase suffix.
        expect(matchEmojiZone(`${NAME}.EMOJI`)?.suffix,
            'an uppercase suffix must resolve to the canonical lowercase one').toBe('emoji');
        expect(matchEmojiZone(`${NAME}.Emoji`)?.suffix).toBe('emoji');
        expect(matchEmojiZone(`${NAME}.emojiverse.TON`)?.suffix).toBe('emojiverse.ton');
        expect(matchEmojiZone(`${NAME}.EmojiVerse.ton`)?.suffix).toBe('emojiverse.ton');
        // R23-EMJ. `.emj` is a co-equal alias of `.emoji` — same NFT, same
        // owner, same records — so the gate must treat the two identically,
        // which now means identically CORRECT rather than identically broken.
        expect(matchEmojiZone(`${NAME}.emj`)).toBeDefined();
        expect(matchEmojiZone(`${NAME}.EMJ`)?.suffix,
            'the alias gets the same fix, for the same reason').toBe('emj');
        // The LABEL is never case-folded — only the ASCII suffix is. Same base
        // out of every casing.
        for (const v of ['emj', 'EMJ', 'Emj']) {
            expect(matchEmojiZone(`${NAME}.${v}`)?.base).toBe(NAME);
        }
        // This pinned `suffixes[0] === 'emoji'`, which was true only while there
        // was one alias. The list is ordered SHORTEST-FIRST (MyTonWallet's
        // `getDnsDomainZone` iterates it in reverse so the longest suffix wins a
        // tie), so `[0]` is now the shortest alias. Pin the ORDER, which is the
        // property that actually matters, rather than one element of it.
        expect(EMOJI_ZONE.suffixes).toEqual(['emj', 'emoji', 'emojiverse.ton']);
        expect([...EMOJI_ZONE.suffixes].sort((a, b) => a.length - b.length))
            .toEqual(EMOJI_ZONE.suffixes);
        expect(PARENTS.length).toBe(2);
    });
});
