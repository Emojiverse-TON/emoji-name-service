/**
 * R9 NFT audit · 04 — item ownership / transfer / sync / expiry boundaries,
 * and the two admin doors that write expiry.
 *
 * Run:  npx tsx audit/round9-nft/04-item-lifecycle.ts
 */
import { beginCell, Cell, Address } from '@ton/core';
import { internal } from '@ton/sandbox';
import { deployStack, GRAM, GRACE, YEAR, exitOf } from '../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody, renewV2Body,
} from '../../wrappers/EmojiRegistrarV4';
import {
    mintBody, transferBody, resyncOwnerBody, updateExpiryBody, Op, announceMinterBody } from '../../wrappers/EmojiNft';

const PERMANENT = 0xffffffff;
let s = await deployStack({ fund: '3000' });
let alice: any, bob: any, carol: any;
async function fresh() {
    s = await deployStack({ fund: '3000' });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    alice = await s.bc.treasury('alice');
    bob   = await s.bc.treasury('bob');
    carol = await s.bc.treasury('carol');
    salt += 1000n;
}

let salt = 100n;
async function register(name: string, who: any, years = 1) {
    salt += 1n;
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    await who.send({ to: s.registrar, value: GRAM('0.2'), body: commitBody(commitmentHash(h, salt, who.address)) });
    s.bc.now! += 120;
    const r = await who.send({ to: s.registrar, value: GRAM('300'), body: revealBody({
        nameHash: h, salt, emojiCount: 2, numYears: years, newOwner: who.address, name, content,
        signature: signAttestationV2(h, 2, content, s.signer.secretKey, 4102444800, s.registrar, who.address) }) });
    return { h, exit: exitOf(r, s.registrar) };
}
const itemRec = async (h: bigint) => {
    const st = (await s.bc.runGetMethod(s.itemAddr(h), 'get_name_record')).stackReader;
    return { expiresAt: Number(st.readBigNumber()), isReserved: st.readBigNumber() !== 0n,
             withinGrace: st.readBigNumber() !== 0n };
};
const itemOwner = async (h: bigint) => {
    const st = (await s.bc.runGetMethod(s.itemAddr(h), 'get_nft_data')).stackReader;
    st.readBigNumber(); st.readBigNumber(); st.readAddress();
    return st.readAddressOpt()?.toString() ?? null;
};
const regExpiry = async (h: bigint) => Number((await s.bc.runGetMethod(
    s.registrar, 'expiryOf', [{ type: 'int', value: h } as any])).stackReader.readBigNumber());
const regOwner = async (h: bigint) => (await s.bc.runGetMethod(
    s.registrar, 'ownerOf', [{ type: 'int', value: h } as any])).stackReader.readAddressOpt()?.toString() ?? null;
const regAvail = async (h: bigint) => (await s.bc.runGetMethod(
    s.registrar, 'isAvailable', [{ type: 'int', value: h } as any])).stackReader.readBigNumber() !== 0n;
const regNonce = async (h: bigint) => Number((await s.bc.runGetMethod(
    s.registrar, 'syncNonceOf', [{ type: 'int', value: h } as any])).stackReader.readBigNumber());
const itemNonce = async (h: bigint) => {
    const st = (await s.bc.runGetMethod(s.itemAddr(h), 'get_tier')).stackReader;
    st.readBigNumber(); return Number(st.readBigNumber());
};

// ============================================================ A. grace edge
await fresh();
console.log('=== A. transfer / reassign / registrar availability at the grace edge ===');
{
    const a = await register('\u{1F680}\u{1F319}', alice);
    const exp = await regExpiry(a.h);
    const irec = await itemRec(a.h);
    console.log('  registrar expiry =', exp, ' item expiry =', irec.expiresAt, ' equal:', exp === irec.expiresAt);

    for (const [lbl, t] of [['exp+GRACE-1', exp + GRACE - 1], ['exp+GRACE', exp + GRACE]] as [string, number][]) {
        s.bc.now = t;
        const tr = await alice.send({ to: s.itemAddr(a.h), value: GRAM('0.5'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
        const ex = exitOf(tr, s.itemAddr(a.h));
        const avail = await regAvail(a.h);
        console.log(`  now=${lbl.padEnd(12)} AskTransfer exit=${String(ex).padStart(3)}` +
                    `  registrar isAvailable=${avail}  owner=${(await itemOwner(a.h)) === bob.address.toString() ? 'bob' : 'alice'}`);
        if (ex === 0) {   // undo by transferring back so the next probe starts clean
            await bob.send({ to: s.itemAddr(a.h), value: GRAM('0.5'),
                body: transferBody({ newOwner: alice.address, responseDestination: bob.address }) });
        }
    }
}

// ============================================================ B. renewal keeps the replica in step
console.log('\n=== B. renewal pushes the new term to the item ===');
{
    const a = await register('\u{1F9E9}\u{1F9F2}', alice);
    const before = (await itemRec(a.h)).expiresAt;
    await alice.send({ to: s.registrar, value: GRAM('200'),
        body: renewV2Body({ nameHash: a.h, numYears: 2 }) });
    console.log('  item expiry', before, '->', (await itemRec(a.h)).expiresAt,
                ' registrar', await regExpiry(a.h), ' in-step:',
                (await itemRec(a.h)).expiresAt === await regExpiry(a.h));
}

// ============================================================ C. sync nonce discipline
console.log('\n=== C. sync-nonce discipline over transfer / resync / re-registration ===');
{
    const a = await register('\u{1F9ED}\u{1F5FA}', alice);
    console.log('  after mint       item nonce', await itemNonce(a.h), ' registrar', await regNonce(a.h));
    await alice.send({ to: s.itemAddr(a.h), value: GRAM('0.5'),
        body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    console.log('  after transfer 1 item nonce', await itemNonce(a.h), ' registrar', await regNonce(a.h),
                ' registrar owner is bob:', await regOwner(a.h) === bob.address.toString());
    await bob.send({ to: s.itemAddr(a.h), value: GRAM('0.5'),
        body: transferBody({ newOwner: carol.address, responseDestination: bob.address }) });
    console.log('  after transfer 2 item nonce', await itemNonce(a.h), ' registrar', await regNonce(a.h),
                ' registrar owner is carol:', await regOwner(a.h) === carol.address.toString());
    // permissionless heal by a stranger
    const mallory = await s.bc.treasury('mallory');
    await mallory.send({ to: s.itemAddr(a.h), value: GRAM('0.5'), body: resyncOwnerBody() });
    console.log('  after stranger ResyncOwner registrar owner is carol:',
                await regOwner(a.h) === carol.address.toString());
}

// ============================================================ D. the two admin expiry doors
console.log('\n=== D. Mint vs UpdateExpiryReq: who may write PERMANENT_EXPIRY ===');
{
    const a = await register('\u{1F30D}\u{1F30E}', alice);
    // D1: admin Mint with the sentinel — R7-4 says this must be refused
    const m = await s.admin.send({ to: s.collection, value: GRAM('0.5'), body: mintBody({
        nameHash: a.h, owner: s.admin.address, expiresAt: PERMANENT, isReserved: false,
        emojiCount: 2, syncNonce: 1, individualContent: uriSuffixCell('X') }) });
    console.log('  admin Mint(0xFFFFFFFF)          -> collection exit', exitOf(m, s.collection),
                ' (408 = ERR_EXPIRY_OUT_OF_RANGE)');
    // D2: admin Mint one second past the horizon — also refused
    const over = s.bc.now! + 315360000 + GRACE + 1;
    const m2 = await s.admin.send({ to: s.collection, value: GRAM('0.5'), body: mintBody({
        nameHash: a.h, owner: s.admin.address, expiresAt: over, isReserved: false,
        emojiCount: 2, syncNonce: 1, individualContent: uriSuffixCell('X') }) });
    console.log('  admin Mint(horizon+1)           -> collection exit', exitOf(m2, s.collection));

    // D3: the SAME admin, same value, through UpdateExpiryReq
    const before = await itemRec(a.h);
    const u = await s.admin.send({ to: s.collection, value: GRAM('0.5'),
        body: updateExpiryBody({ nameHash: a.h, newExpiresAt: PERMANENT }) });
    const after = await itemRec(a.h);
    console.log('  admin UpdateExpiryReq(0xFFFFFFFF) -> collection exit', exitOf(u, s.collection),
                ' item exit', exitOf(u, s.itemAddr(a.h)));
    console.log('    item expiry', before.expiresAt, '->', after.expiresAt,
                ' registrar still', await regExpiry(a.h), ' item withinGrace', after.withinGrace);
    // D4: irreversible?
    const back = await s.admin.send({ to: s.collection, value: GRAM('0.5'),
        body: updateExpiryBody({ nameHash: a.h, newExpiresAt: s.bc.now! + YEAR }) });
    console.log('  admin UpdateExpiryReq(now+1y) to undo -> item exit', exitOf(back, s.itemAddr(a.h)),
                ' item expiry now', (await itemRec(a.h)).expiresAt, '(414 = ERR_EXPIRY_NOT_EXTEND)');
    // D5: what a lapsed-then-reregistered name looks like afterwards
    s.bc.now = (await regExpiry(a.h)) + GRACE + 10;
    console.log('  ...fast-forward past registry grace: registrar isAvailable =', await regAvail(a.h),
                ' item withinGrace =', (await itemRec(a.h)).withinGrace,
                ' alice can still transfer the NFT:');
    const tr = await alice.send({ to: s.itemAddr(a.h), value: GRAM('0.5'),
        body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    console.log('      AskTransfer exit', exitOf(tr, s.itemAddr(a.h)),
                ' new item owner is bob:', await itemOwner(a.h) === bob.address.toString(),
                ' registrar owner still alice:', await regOwner(a.h) === alice.address.toString());
}

// ============================================================ E. never-expires sentinel
console.log('\n=== E. expiresAt == 0 (never-expires) handling ===');
{
    const h = 0xfeed01n;
    const seed = await s.admin.send({ to: s.collection, value: GRAM('0.5'), body: mintBody({
        nameHash: h, owner: s.admin.address, expiresAt: 0, isReserved: true, emojiCount: 1,
        syncNonce: 0, individualContent: uriSuffixCell('reserved') }) });
    console.log('  seed reserved single exit', exitOf(seed, s.collection), await itemRec(h));
    const u = await s.admin.send({ to: s.collection, value: GRAM('0.5'),
        body: updateExpiryBody({ nameHash: h, newExpiresAt: s.bc.now! + YEAR }) });
    console.log('  UpdateExpiry on a never-expires item -> item exit', exitOf(u, s.itemAddr(h)),
                '(414 expected)', await itemRec(h));
    // release: clear isReserved via a non-reserved reassign
    const rel = await s.admin.send({ to: s.collection, value: GRAM('0.5'), body: mintBody({
        nameHash: h, owner: alice.address, expiresAt: s.bc.now! + YEAR, isReserved: false,
        emojiCount: 1, syncNonce: 1, individualContent: uriSuffixCell('R') }) });
    console.log('  release (isReserved=false) exit', exitOf(rel, s.itemAddr(h)), await itemRec(h));
    // and can the admin put the flag BACK on? (R8-11 says monotonic-off)
    const back = await s.admin.send({ to: s.collection, value: GRAM('0.5'), body: mintBody({
        nameHash: h, owner: s.admin.address, expiresAt: s.bc.now! + YEAR, isReserved: true,
        emojiCount: 1, syncNonce: 2, individualContent: uriSuffixCell('R2') }) });
    console.log('  re-reserve attempt -> item exit', exitOf(back, s.itemAddr(h)),
                ' isReserved now', (await itemRec(h)).isReserved, '(411 = ERR_STILL_VALID expected)');
}

// ============================================================ F. transfer target sanity
console.log('\n=== F. AskTransfer target sanity ===');
{
    const a = await register('\u{1F525}\u{1F4A7}', alice);
    // self-transfer
    const self = await alice.send({ to: s.itemAddr(a.h), value: GRAM('0.5'),
        body: transferBody({ newOwner: alice.address, responseDestination: alice.address }) });
    console.log('  transfer to SELF        exit', exitOf(self, s.itemAddr(a.h)));
    // addr_none as newOwner
    const none = beginCell().storeUint(Op.transfer, 32).storeUint(0n, 64)
        .storeAddress(null)              // newOwner = addr_none
        .storeAddress(alice.address)
        .storeBit(false).storeCoins(0n).storeBit(false).endCell();
    const rn = await alice.send({ to: s.itemAddr(a.h), value: GRAM('0.5'), body: none });
    console.log('  transfer to addr_none   exit', exitOf(rn, s.itemAddr(a.h)),
                ' owner still alice:', await itemOwner(a.h) === alice.address.toString());
    // masterchain destination
    const mc = new Address(-1, alice.address.hash);
    const rm = await alice.send({ to: s.itemAddr(a.h), value: GRAM('0.5'),
        body: transferBody({ newOwner: mc, responseDestination: alice.address }) });
    console.log('  transfer to masterchain exit', exitOf(rm, s.itemAddr(a.h)),
                ' owner now', await itemOwner(a.h));
}

// ============================================================ G. value floor / rent
console.log('\n=== G. transfer at the exact value floor, and the item rent floor ===');
{
    const a = await register('\u{1F383}\u{1F384}', alice);
    const bal = async () => (await s.bc.getContract(s.itemAddr(a.h))).balance;
    console.log('  item balance before  ', bal.name, (await bal()).toString());
    const FLOOR = 160000000n + 50000000n;    // NOTIFY_VALUE + MIN_TRANSFER_GAS
    const lo = await alice.send({ to: s.itemAddr(a.h), value: FLOOR - 1n,
        body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    console.log('  value = floor-1  exit', exitOf(lo, s.itemAddr(a.h)), '(412 expected)');
    const okr = await alice.send({ to: s.itemAddr(a.h), value: FLOOR,
        body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
    console.log('  value = floor    exit', exitOf(okr, s.itemAddr(a.h)),
                ' owner is bob:', await itemOwner(a.h) === bob.address.toString());
    console.log('  item balance after   ', (await bal()).toString(), ' rent floor 50000000');
    console.log('  registrar owner is bob:', await regOwner(a.h) === bob.address.toString());
}
