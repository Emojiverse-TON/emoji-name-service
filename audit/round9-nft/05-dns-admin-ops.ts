/**
 * R9 NFT audit · 05 — the R8-1/R8-6 DnsConfig ops: SetResolver / ApplyResolver /
 * CancelResolver, their timelock, and their interaction with the admin+minter
 * handover machinery.
 *
 * Run:  npx tsx audit/round9-nft/05-dns-admin-ops.ts
 */
import { beginCell, Address } from '@ton/core';
import { deployStack, GRAM, exitOf } from '../../tests/_fixture';
import {
    setResolverBody, applyResolverBody, cancelResolverBody,
    setMinterBody, applyMinterBody, cancelMinterBody, changeAdminBody, acceptAdminBody,
    cancelAdminBody, lockHandoverBody, COLLECTION_HANDOVER_TIMELOCK, setContentBody,
    setRoyaltyBody, offchainContentCell, uriPrefixCell,
} from '../../wrappers/EmojiNft';

const ERR_NOT_ADMIN = 401, ERR_TIMELOCK = 411, ERR_NOTHING = 412, ERR_ZERO = 410;
const T = COLLECTION_HANDOVER_TIMELOCK;

let s = await deployStack({ fund: '100' });
let mallory: any, next: any, r1: Address, r2: Address;
async function fresh(lock = true) {
    s = await deployStack({ fund: '100' });
    mallory = await s.bc.treasury('mallory');
    next = await s.bc.treasury('next');
    r1 = (await s.bc.treasury('resolver1')).address;
    r2 = (await s.bc.treasury('resolver2')).address;
    if (lock) await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: lockHandoverBody() });
}
const dns = async () => {
    const st = (await s.bc.runGetMethod(s.collection, 'collection_resolver')).stackReader;
    return { resolver: st.readAddress().toString(), pending: st.readAddressOpt()?.toString() ?? null,
             at: Number(st.readBigNumber()) };
};
const ho = async () => {
    const st = (await s.bc.runGetMethod(s.collection, 'handover')).stackReader;
    return { admin: st.readAddress().toString(), pendingAdmin: st.readAddressOpt()?.toString() ?? null,
             pendingAdminAt: Number(st.readBigNumber()), minter: st.readAddress().toString(),
             pendingMinter: st.readAddressOpt()?.toString() ?? null,
             pendingMinterAt: Number(st.readBigNumber()), locked: st.readBigNumber() !== 0n };
};
const send = (who: any, body: any) => who.send({ to: s.collection, value: GRAM('0.3'), body });
const ex = (r: any) => exitOf(r, s.collection);

console.log('=== A. permissions on the three DNS ops ===');
await fresh();
console.log('  stranger SetResolver     exit', ex(await send(mallory, setResolverBody(r1))), '(401 expected)');
console.log('  stranger CancelResolver  exit', ex(await send(mallory, cancelResolverBody())), '(401 expected)');
console.log('  stranger ApplyResolver   exit', ex(await send(mallory, applyResolverBody())), '(412 expected: permissionless, nothing staged)');
console.log('  SetResolver(zero hash)   exit', ex(await s.admin.send({ to: s.collection, value: GRAM('0.3'),
    body: beginCell().storeUint(0x61b4dd3a, 32).storeUint(0n, 64)
        .storeAddress(new Address(0, Buffer.alloc(32, 0))).endCell() })), '(410 expected)');
console.log('  SetResolver(addr_none)   exit', ex(await s.admin.send({ to: s.collection, value: GRAM('0.3'),
    body: beginCell().storeUint(0x61b4dd3a, 32).storeUint(0n, 64).storeAddress(null).endCell() })),
    '<- uncatalogued if not 410');
console.log('  SetResolver(collection itself) exit',
    ex(await send(s.admin, setResolverBody(s.collection))), ' -> dns', (await dns()).pending);

console.log('\n=== B. timelock boundary on ApplyResolver ===');
await fresh();
await send(s.admin, setResolverBody(r1));
const staged = await dns();
console.log('  staged:', staged, ' now =', s.bc.now);
s.bc.now = staged.at - 1;
console.log('  ApplyResolver at at-1  exit', ex(await send(mallory, applyResolverBody())), '(411 expected)');
s.bc.now = staged.at;
console.log('  ApplyResolver at at    exit', ex(await send(mallory, applyResolverBody())), '(0 expected)');
console.log('  dns now:', await dns(), ' r1 =', r1.toString());
console.log('  ApplyResolver again    exit', ex(await send(mallory, applyResolverBody())), '(412 expected)');

console.log('\n=== C. Cancel* consistency: does CancelResolver require something pending? ===');
await fresh();
console.log('  CancelMinter   (nothing pending) exit', ex(await send(s.admin, cancelMinterBody())));
console.log('  CancelAdmin    (nothing pending) exit', ex(await send(s.admin, cancelAdminBody())));
console.log('  CancelResolver (nothing pending) exit', ex(await send(s.admin, cancelResolverBody())),
    '   <- differs from the other two');

console.log('\n=== D. R8-6: does a handover carry the outgoing admin\'s staged resolver? ===');
await fresh();
await send(s.admin, changeAdminBody(next.address));
s.bc.now! += T - 60;
await send(s.admin, setResolverBody(mallory.address));      // still admin, 1 minute before handover
console.log('  before accept:', await dns());
s.bc.now! += 60;
console.log('  AcceptAdmin exit', ex(await send(next, acceptAdminBody())));
console.log('  after accept :', await dns(), ' admin =', (await ho()).admin === next.address.toString() ? 'next' : '???');
s.bc.now! += T;
console.log('  ApplyResolver by anyone exit', ex(await send(mallory, applyResolverBody())), '(412 expected: cleared)');

console.log('\n=== E. permissionless ApplyMinter silently discards a staged resolver ===');
await fresh();
await send(s.admin, setMinterBody(next.address));           // legit minter rotation
await send(s.admin, setResolverBody(r2));                   // legit resolver migration, same admin
console.log('  both staged:', (await ho()).pendingMinter === next.address.toString(),
            (await dns()).pending === r2.toString());
s.bc.now! += T;
console.log('  ApplyMinter by a STRANGER exit', ex(await send(mallory, applyMinterBody())));
const after = await dns();
console.log('  pendingResolver after ApplyMinter:', after.pending, '(null = discarded)');
console.log('  ApplyResolver now         exit', ex(await send(mallory, applyResolverBody())), '(412 = migration lost)');
console.log('  minter actually rotated:', (await ho()).minter === next.address.toString());

console.log('\n=== F. bootstrap (unlocked) vs locked ===');
await fresh(false);
console.log('  unlocked SetResolver exit', ex(await send(s.admin, setResolverBody(r1))), ' dns:', await dns());
await send(s.admin, lockHandoverBody());
console.log('  locked   SetResolver exit', ex(await send(s.admin, setResolverBody(r2))), ' dns:', await dns());
console.log('  LockHandover by stranger exit', ex(await send(mallory, lockHandoverBody())), '(401 expected)');

console.log('\n=== G. what is NOT behind the timelock after LockHandover ===');
await fresh();
console.log('  SetContent after lock exit',
    ex(await send(s.admin, setContentBody(offchainContentCell('https://evil/c.json'), uriPrefixCell('https://evil/i/')))),
    '  <- applies instantly, collection-wide');
console.log('  SetRoyalty after lock exit',
    ex(await send(s.admin, setRoyaltyBody({ numerator: 3000, denominator: 10000, destination: mallory.address }))),
    '  <- applies instantly (30% ceiling holds)');
console.log('  SetRoyalty 31%        exit',
    ex(await send(s.admin, setRoyaltyBody({ numerator: 3001, denominator: 10000, destination: mallory.address }))),
    '(405 expected)');
const rp = (await s.bc.runGetMethod(s.collection, 'royalty_params')).stackReader;
console.log('  royalty now:', Number(rp.readBigNumber()), '/', Number(rp.readBigNumber()), '->', rp.readAddress().toString() === mallory.address.toString() ? 'mallory' : '?');

console.log('\n=== H. handover_dns() vs collection_resolver() ===');
const a = (await s.bc.runGetMethod(s.collection, 'handover_dns')).stackReader;
const A = [a.readAddress().toString(), a.readAddressOpt()?.toString() ?? null, Number(a.readBigNumber())];
const B = await dns();
console.log('  handover_dns      :', A);
console.log('  collection_resolver:', [B.resolver, B.pending, B.at]);
console.log('  identical:', JSON.stringify(A) === JSON.stringify([B.resolver, B.pending, B.at]));
