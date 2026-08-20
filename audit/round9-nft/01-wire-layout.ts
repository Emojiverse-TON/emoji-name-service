/**
 * R9 NFT audit · 01 — WIRE LAYOUT.
 *
 * (a) Does the item's ItemStorage byte-match the collection's ItemInitState?
 *     (proved by address agreement + a direct decode of the deployed item)
 * (b) Does the collection's emitted InitOrReassign byte-match
 *     wrappers/EmojiNft.ts `initOrReassignBody`?
 *
 * Run:  npx tsx audit/round9-nft/01-wire-layout.ts
 */
import { beginCell, Cell, Address } from '@ton/core';
import { deployStack, GRAM, exitOf, ITEM_CODE } from '../../tests/_fixture';
import { uriSuffixCell, setNftCollectionBody } from '../../wrappers/EmojiRegistrarV4';
import { mintBody, initOrReassignBody, itemInitStateCell, Op , announceMinterBody } from '../../wrappers/EmojiNft';

const hex = (c: Cell) => c.bits.toString();
const J = (o: any) => JSON.stringify(o, (_k, v) => typeof v === 'bigint' ? v.toString() : v);

const s = await deployStack({ fund: '500' });
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
// R24-4: staging is only half the wiring — the collection must acknowledge.
await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });

const alice = await s.bc.treasury('alice');
const h = 0x1234n;
const content = uriSuffixCell('AB');

// --- mint through the collection, capture the outgoing InitOrReassign body ---
const r = await s.admin.send({
    to: s.collection, value: GRAM('0.5'),
    body: mintBody({
        queryId: 7n, nameHash: h, owner: alice.address, expiresAt: s.bc.now! + 1000,
        isReserved: false, emojiCount: 3, syncNonce: 5, individualContent: content,
    }),
});
console.log('collection exit:', exitOf(r, s.collection));

let real: Cell | undefined;
for (const t of r.transactions) {
    for (const m of t.outMessages.values()) {
        const b = (m.body as Cell).beginParse();
        if (b.remainingBits >= 32 && b.preloadUint(32) === Op.initOrReassign) real = m.body as Cell;
    }
}
if (!real) { console.log('NO InitOrReassign EMITTED'); process.exit(1); }

const built = initOrReassignBody({
    queryId: 7n, owner: alice.address, expiresAt: s.bc.now! + 1000,
    isReserved: false, emojiCount: 3, syncNonce: 5, authoritative: false,
    individualContent: content,
});

console.log('\n--- InitOrReassign body: COLLECTION (real) vs WRAPPER builder ---');
console.log('real   bits=%d refs=%d', real.bits.length, real.refs.length);
console.log('  ', hex(real));
console.log('built  bits=%d refs=%d', built.bits.length, built.refs.length);
console.log('  ', hex(built));
console.log('MATCH:', real.equals(built));

// Also compare against the "authoritative:true" variant, which is what the
// registrar path produces.
const r2 = await s.admin.send({ to: s.collection, value: GRAM('0.5'), body: mintBody({
    queryId: 7n, nameHash: 0x99n, owner: alice.address, expiresAt: s.bc.now! + 1000,
    isReserved: true, emojiCount: 3, syncNonce: 5, individualContent: content }) });
let real2: Cell | undefined;
for (const t of r2.transactions) for (const m of t.outMessages.values()) {
    const b = (m.body as Cell).beginParse();
    if (b.remainingBits >= 32 && b.preloadUint(32) === Op.initOrReassign) real2 = m.body as Cell;
}
console.log('\nisReserved=true real bits:', real2 && hex(real2));

// --- decode the real body by hand against BOTH candidate field orders ---
function decodeContentThenAuth(c: Cell) {
    const sl = c.beginParse();
    sl.loadUint(32); const q = sl.loadUintBig(64);
    const owner = sl.loadAddress();
    const exp = sl.loadUint(32);
    const isRes = sl.loadBit();
    const cnt = sl.loadUint(8);
    const nonce = sl.loadUint(32);
    const hasContent = sl.loadBit();
    const ct = hasContent ? sl.loadRef() : null;
    const auth = sl.loadBit();
    return { q, owner: owner.toString(), exp, isRes, cnt, nonce, hasContent, ct: !!ct, auth,
             leftoverBits: sl.remainingBits, leftoverRefs: sl.remainingRefs };
}
function decodeAuthThenContent(c: Cell) {
    const sl = c.beginParse();
    sl.loadUint(32); const q = sl.loadUintBig(64);
    const owner = sl.loadAddress();
    const exp = sl.loadUint(32);
    const isRes = sl.loadBit();
    const cnt = sl.loadUint(8);
    const nonce = sl.loadUint(32);
    const auth = sl.loadBit();
    const ct = sl.remainingRefs ? sl.loadRef() : null;
    return { q, owner: owner.toString(), exp, isRes, cnt, nonce, auth, ct: !!ct,
             leftoverBits: sl.remainingBits, leftoverRefs: sl.remainingRefs };
}
console.log('\nreal decoded as [.. content? , authoritative]:', J(decodeContentThenAuth(real)));
try { console.log('built decoded as [.. content?, authoritative]:', J(decodeContentThenAuth(built))); }
catch (e: any) { console.log('built decoded as [.. content?, authoritative]: THROWS', e.message); }
console.log('built decoded as [.. authoritative, ^content ]:', J(decodeAuthThenContent(built)));

// --- (b) drive the item with the WRAPPER-built body, impersonating the collection ---
const { internal } = await import('@ton/sandbox');
const target = s.itemAddr(0xbeefn);
// first init the item legitimately so it exists
await s.admin.send({ to: s.collection, value: GRAM('0.5'), body: mintBody({
    nameHash: 0xbeefn, owner: alice.address, expiresAt: s.bc.now! + 1000, isReserved: false,
    emojiCount: 2, syncNonce: 1, individualContent: uriSuffixCell('ZZ') }) });

const mallory = await s.bc.treasury('mallory');
const spoof = await s.bc.sendMessage(internal({
    from: s.collection, to: target, value: GRAM('0.5'),
    body: initOrReassignBody({
        owner: mallory.address, expiresAt: s.bc.now! + 2000, isReserved: false,
        emojiCount: 2, syncNonce: 9, authoritative: true, individualContent: uriSuffixCell('YY'),
    }),
}));
console.log('\n--- wrapper-built InitOrReassign sent FROM the collection address ---');
console.log('item exit:', exitOf(spoof, target));
const nd = (await s.bc.runGetMethod(target, 'get_nft_data')).stackReader;
nd.readBigNumber(); nd.readBigNumber(); nd.readAddress();
console.log('owner after:', nd.readAddressOpt()?.toString(), '(alice =', alice.address.toString(), ')');
console.log('content after:', nd.readCellOpt()?.bits.toString());

// and the same via the collection-shaped (correct) body, for contrast
const good = beginCell()
    .storeUint(Op.initOrReassign, 32).storeUint(0n, 64)
    .storeAddress(mallory.address).storeUint(s.bc.now! + 2000, 32)
    .storeBit(false).storeUint(2, 8).storeUint(9, 32)
    .storeBit(true).storeRef(uriSuffixCell('YY'))
    .storeBit(true)          // authoritative AFTER content
    .endCell();
const spoof2 = await s.bc.sendMessage(internal({
    from: s.collection, to: target, value: GRAM('0.5'), body: good }));
console.log('correct-order body -> item exit:', exitOf(spoof2, target));
const nd2 = (await s.bc.runGetMethod(target, 'get_nft_data')).stackReader;
nd2.readBigNumber(); nd2.readBigNumber(); nd2.readAddress();
console.log('owner after:', nd2.readAddressOpt()?.toString(), '(mallory =', mallory.address.toString(), ')');

// --- ItemInitState vs ItemStorage: deployed item's data cell prefix ---
const acct: any = await s.bc.getContract(s.itemAddr(0x1234n));
console.log('\nitem address from wrapper == fixture:', s.itemAddr(0x1234n).toString());
console.log('wrapper itemInitStateCell bits:', itemInitStateCell(0x1234n, s.collection).bits.toString());
