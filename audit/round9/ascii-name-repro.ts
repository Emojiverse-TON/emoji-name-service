/** R9-2. `assertCanonicalName` validates UTF-8, blocks skin tones and 38
 *  confusables, and counts units — but never checks a codepoint IS an emoji.
 *  Measure exactly what the chain will mint. */
import { Address } from '@ton/core';
import { deployStack, GRAM } from '../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../../wrappers/EmojiRegistrarV4';
import { setRecordBody, walletRecordCell, CATEGORY_WALLET } from '../../wrappers/EmojiResolverV2';
import { announceMinterBody } from '../../wrappers/EmojiNft';
import { normalizeEmojiName } from '../../wrappers/normalization';

const s = await deployStack();
const alice = await s.bc.treasury('alice');
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
// R24-4: staging is only half the wiring — the collection must acknowledge.
await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
await s.admin.send({ to: s.collection, value: GRAM('0.1'),
    body: (await import('../../wrappers/EmojiNft')).setResolverBody(s.resolver) });

let salt = 0n;
async function tryMint(name: string, units: number) {
    salt += 1n;
    const nameHash = regNameHash(name);
    const content = uriSuffixCell('x' + salt);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
    s.bc.now! += 120;
    const res = await alice.send({ to: s.registrar, value: GRAM('400'),
        body: revealBody({ nameHash, salt, emojiCount: units, numYears: 1, newOwner: alice.address,
            name, content,
            signature: signAttestationV2(nameHash, units, content, s.signer.secretKey, 4102444800, s.registrar, alice.address) }) });
    const tx = res.transactions.find((t: any) =>
        t.inMessage?.info?.dest?.toString() === s.registrar.toString() && !t.inMessage?.info?.bounced);
    const exit = tx?.description?.computePhase?.exitCode ?? -1;
    let resolves = false;
    if (exit === 0) {
        await alice.send({ to: s.resolver, value: GRAM('0.1'), body: setRecordBody({
            labelHash: nameHash, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        const r = await s.bc.runGetMethod(s.resolver, 'dnsresolve', [
            { type: 'slice', cell: (await import('@ton/core')).beginCell()
                .storeBuffer(Buffer.concat([Buffer.from(name, 'utf8'), Buffer.from([0])])).endCell() } as any,
            { type: 'int', value: CATEGORY_WALLET } as any]);
        resolves = Number((r.stack[0] as any).value) > 0;
    }
    return { exit, resolves };
}

// codepoint count is what the on-chain segmenter will produce for plain text
const cps = (x: string) => [...x].length;

const CASES: [string, string][] = [
    ['emoji',       'the literal ZONE LABEL of this project'],
    ['paypal',      'a bank'],
    ['binance',     'an exchange'],
    ['wallet',      'a TEP-81 record category name'],
    ['ton',         'the parent zone label'],
    ['аррӏе',       'CYRILLIC homograph of "apple"'],
    ['ΑΒΓ',         'Greek capitals'],
    ['а',      'single Cyrillic a'],
    ['abcdefg',     '7 ASCII, cheapest tier'],
    ['❤️❤️❤️',        'CONTROL: a real emoji name'],
];

console.log('name'.padEnd(12), 'cps'.padStart(4), 'offchain'.padStart(9), 'exit'.padStart(6), 'resolves'.padStart(9), '  note');
for (const [n, note] of CASES) {
    const off = normalizeEmojiName(n);
    // Attest the count the name really is: codepoints for the non-emoji cases
    // (which is what a segmenter with no floor produced), units for the control.
    const claim = off.ok ? off.emojiCount : cps(n);
    const r = await tryMint(off.ok ? off.canonical : n, claim);
    console.log(
        JSON.stringify(n).padEnd(12),
        String(cps(n)).padStart(4),
        (off.ok ? 'ACCEPT' : (off.reason ?? 'reject')).padStart(9),
        String(r.exit).padStart(6),
        String(r.resolves).padStart(9),
        ' ', note);
}
