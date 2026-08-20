// R13 — CROSS-CONTRACT / WHOLE-SYSTEM BLACKHAT.
//
// Prior rounds hammered each contract in isolation. This suite only attacks the
// SEAMS between them:
//
//   §A  opcode + body-shape collision matrix across all four contracts
//   §B  value/gas across the two multi-hop chains, at MAINNET gas (400 ng/gas)
//   §C  the item's replica of the TERM: what breaks when UpdateExpiry does not
//       land, and who — if anyone — can repair it
//   §D  bounce matrix: every bounceable send site, what rolls back
//   §E  read-surface divergence between the four contracts for one name
//
// Everything asserts on MEASURED numbers (exit codes, balances, resolved bits),
// never on reading the source.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, Dictionary, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import {
    deployStack, GRAM, YEAR, GRACE, exitOf, exitOrRefusal, rejectionReason, Stack,
    ITEM_CODE, COL_CODE, REG_CODE, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, renewV2Body,
    signAttestationV2, setNftCollectionBody, adminMintBody, makePermanentBody,
    addResolverBody, removeResolverBody, adoptItemBody, ADOPT_ITEM_MIN_VALUE,
    ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import {
    itemSetRecordBody, transferBody, itemAddress, resyncOwnerBody, updateExpiryBody,
    itemUpdateExpiryBody, initOrReassignBody, mintBody, getStaticDataBody,
    getRoyaltyParamsBody, setMinterBody, changeAdminBody, applyMinterBody,
    setResolverBody, lockHandoverBody, announceMinterBody } from '../wrappers/EmojiNft';
import {
    walletRecordCell, CATEGORY_WALLET, setRecordBody, syncNameOwnerBody,
    updateNameExpiryBody, deleteNameBody,
} from '../wrappers/EmojiResolverV2';

const DNS_NEXT_RESOLVER = 0xba93;
const PERMANENT = 0xffffffff;
// R13X-6: the registrar refunds a body it cannot interpret instead of keeping it.
const ERR_UNKNOWN_OP = 465;
const Z = Buffer.from([0]);
const enc = (n: string) => Buffer.from(n, 'utf8');
const modelA = (n: string) => Buffer.concat([Z, enc(n), Z]);

// R23 — the pessimistic row, by name. Cross-contract hops are where forward
// fees compound (registrar -> collection -> item), so this file sizes them on
// the 6x row rather than the live one. See tests/_chainfees.ts.
import { legacyFees } from './_chainfees';

// ---------------------------------------------------------------------------
const g = (n: bigint) => (Number(n) / 1e9).toFixed(9);

async function balOf(s: Stack, a: Address) { return (await s.bc.getContract(a)).balance; }

/** raw storage-data hash of an account, or null when not active */
async function dataHash(s: Stack, a: Address): Promise<string | null> {
    const c = await s.bc.getContract(a);
    const st: any = c.accountState;
    if (!st || st.type !== 'active') return st?.type ?? null;
    return (st.state?.data as Cell | undefined)?.hash().toString('hex') ?? 'nodata';
}

/** every tx in the result addressed to `a`, with its exit code + gas */
function txsTo(res: any, a: Address) {
    const out: { exit: number; gas: number; inValue: bigint; actionOk: boolean; outs: number }[] = [];
    for (const t of res.transactions) {
        if (t.address.toString(16).padStart(64, '0') !== a.hash.toString('hex')) continue;
        const c: any = (t.description as any).computePhase;
        const ap: any = (t.description as any).actionPhase;
        out.push({
            exit: c?.exitCode ?? (c?.type === 'skipped' ? -999 : 0),
            gas: Number(c?.gasUsed ?? 0),
            inValue: (t.inMessage?.info as any)?.value?.coins ?? 0n,
            actionOk: ap ? ap.success !== false : true,
            outs: t.outMessages.size,
        });
    }
    return out;
}

function anyBounced(res: any): { from: string; to: string; op: number }[] {
    const out: { from: string; to: string; op: number }[] = [];
    for (const t of res.transactions) {
        for (const m of t.outMessages.values()) {
            const info: any = m.info;
            if (info?.bounced) {
                const sl = (m.body as Cell).beginParse();
                let op = -1;
                if (sl.remainingBits >= 64) { sl.loadUint(32); op = sl.loadUint(32); }
                out.push({
                    from: info.src?.toString() ?? '?', to: info.dest?.toString() ?? '?', op,
                });
            }
        }
    }
    return out;
}

async function resolveAt(s: Stack, addr: Address, sub: Buffer, cat: bigint) {
    try {
        const r = await s.bc.runGetMethod(addr, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(sub).endCell() } as any,
            { type: 'int', value: cat } as any,
        ]);
        return { bits: r.stackReader.readNumber(), cell: r.stackReader.readCellOpt(), exit: r.exitCode };
    } catch (e: any) {
        return { bits: -1, cell: null as Cell | null, exit: e?.exitCode ?? -1 };
    }
}
function nextResolverOf(c: Cell | null): Address | null {
    if (!c) return null;
    const sl = c.beginParse();
    if (sl.remainingBits < 16) return null;
    if (sl.loadUint(16) !== DNS_NEXT_RESOLVER) return null;
    return sl.loadAddress();
}

async function itemView(s: Stack, item: Address) {
    const acct = await s.bc.getContract(item);
    if (acct.accountState?.type !== 'active')
        return { deployed: false, owner: null as Address | null, expiresAt: 0, reserved: false,
                 withinGrace: false, tier: 0, nonce: 0, recordCount: 0 };
    const nd = (await s.bc.runGetMethod(item, 'get_nft_data', [])).stackReader;
    nd.readNumber(); nd.readBigNumber(); nd.readAddress();
    const owner = nd.readAddressOpt();
    const nr = (await s.bc.runGetMethod(item, 'get_name_record', [])).stackReader;
    const expiresAt = nr.readNumber(); const reserved = nr.readBoolean(); const withinGrace = nr.readBoolean();
    const t = (await s.bc.runGetMethod(item, 'get_tier', [])).stackReader;
    const tier = t.readNumber(); const nonce = t.readNumber();
    const rc = (await s.bc.runGetMethod(item, 'get_records', [])).stackReader;
    const recordCount = rc.readNumber();
    return { deployed: true, owner, expiresAt, reserved, withinGrace, tier, nonce, recordCount };
}

async function regView(s: Stack, nameHash: bigint) {
    const num = async (m: string) =>
        (await s.bc.runGetMethod(s.registrar, m, [{ type: 'int', value: nameHash } as any]))
            .stackReader.readNumber();
    const isReg = (await s.bc.runGetMethod(s.registrar, 'isRegistered',
        [{ type: 'int', value: nameHash } as any])).stackReader.readBoolean();
    if (!isReg) return { isRegistered: false, owner: null as Address | null, expiresAt: 0,
                         permanent: false, available: true, nonce: 0 };
    const owner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
        [{ type: 'int', value: nameHash } as any])).stackReader.readAddress();
    return {
        isRegistered: true, owner,
        expiresAt: await num('expiryOf'),
        permanent: (await s.bc.runGetMethod(s.registrar, 'isPermanent',
            [{ type: 'int', value: nameHash } as any])).stackReader.readBoolean(),
        available: (await s.bc.runGetMethod(s.registrar, 'isAvailable',
            [{ type: 'int', value: nameHash } as any])).stackReader.readBoolean(),
        nonce: await num('syncNonceOf'),
    };
}

// ---------------------------------------------------------------------------
let saltCounter = 900n;
async function register(s: Stack, buyer: SandboxContract<TreasuryContract>,
                        name: string, count: number, years = 1) {
    const nameHash = regNameHash(name);
    const salt = saltCounter++;
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    s.bc.now! += 120;
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
        [{ type: 'int', value: BigInt(count) } as any, { type: 'int', value: BigInt(years) } as any]))
        .stackReader.readBigNumber();
    const res = await buyer.send({ to: s.registrar, value: price + GRAM('1'),
        body: revealBody({ nameHash, salt, emojiCount: count, numYears: years, newOwner: buyer.address,
            name, content,
            signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
    return { res, nameHash, item: s.itemAddr(nameHash), exit: exitOrRefusal(res, s.registrar) };
}

async function freshStack(opts: any = {}) {
    const s = await deployStack({ fund: '400', ...opts });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    return s;
}

const N2 = '🚀🌙';
const N2b = '🐙🌍';
const N1 = '🦄';

// ===========================================================================
// §A — OPCODE / BODY-SHAPE COLLISION MATRIX
// ===========================================================================
describe('R13X-A · opcode + body-shape collision matrix across all four contracts', () => {
    it('A1 · every opcode in the system, sent to every contract, from every plausible sender', async () => {
        const s = await freshStack();
        const alice = await s.bc.treasury('xa');
        const { nameHash, item } = await register(s, alice, N2, 2);
        expect((await itemView(s, item)).owner!.toString()).toBe(alice.address.toString());

        // A canonical, well-formed body for EVERY message struct in the system.
        const content = uriSuffixCell(N2);
        const rec = walletRecordCell(alice.address);
        const bodies: { label: string; op: number; body: Cell; home: string }[] = [
            // registrar
            { label: 'reg.Commit',        op: 0x10, home: 'registrar',
              body: commitBody(commitmentHash(nameHash, 1n, alice.address)) },
            { label: 'reg.RenewName',     op: 0x02, home: 'registrar',
              body: renewV2Body({ nameHash, numYears: 1 }) },
            { label: 'reg.MakePermanent', op: 0x4b, home: 'registrar',
              body: makePermanentBody(nameHash) },
            { label: 'reg.SetNftCollection', op: 0x0a, home: 'registrar',
              body: setNftCollectionBody(s.collection) },
            { label: 'reg.AddResolver',   op: 0x0b, home: 'registrar',
              body: addResolverBody(s.resolver) },
            // collection
            { label: 'col.Mint',          op: 0x1f04537a, home: 'collection',
              body: mintBody({ nameHash, owner: alice.address, expiresAt: 1900000000,
                               isReserved: false, emojiCount: 2, syncNonce: 1, individualContent: content }) },
            { label: 'col.UpdateExpiryReq', op: 0x3c81aa02, home: 'collection',
              body: updateExpiryBody({ nameHash, newExpiresAt: 1900000000 }) },
            { label: 'col.AskRoyaltyParams', op: 0x693d3950, home: 'collection',
              body: getRoyaltyParamsBody() },
            { label: 'col.SetMinter',     op: 0x61b4dd35, home: 'collection',
              body: setMinterBody(alice.address) },
            { label: 'col.ChangeAdmin',   op: 0x94e81068, home: 'collection+resolver',
              body: changeAdminBody(alice.address) },
            // item
            { label: 'item.AskTransfer',  op: 0x5fcc3d14, home: 'item',
              body: transferBody({ newOwner: alice.address, forwardTonAmount: 0n }) },
            { label: 'item.AskStaticData', op: 0x2fcb26a2, home: 'item',
              body: getStaticDataBody() },
            { label: 'item.InitOrReassign', op: 0x2b71c34f, home: 'item',
              body: initOrReassignBody({ owner: alice.address, expiresAt: 1900000000,
                                         individualContent: content, authoritative: true }) },
            { label: 'item.UpdateExpiry', op: 0x3c81aa02, home: 'item',
              body: itemUpdateExpiryBody({ newExpiresAt: 1900000000, authoritative: true }) },
            { label: 'item.ResyncOwner',  op: 0x7e5a9c01, home: 'item',
              body: resyncOwnerBody() },
            { label: 'item.SetRecord',    op: 0x7e5a9c02, home: 'item',
              body: itemSetRecordBody({ category: CATEGORY_WALLET, record: rec }) },
            // resolver
            { label: 'res.SyncNameOwner', op: 0xb2033a58, home: 'resolver',
              body: syncNameOwnerBody({ labelHash: nameHash, newOwner: alice.address, expiresAt: 1900000000 }) },
            { label: 'res.UpdateNameExpiry', op: 0x9f81b3d2, home: 'resolver',
              body: updateNameExpiryBody({ labelHash: nameHash, newExpiresAt: 1900000000 }) },
            { label: 'res.DeleteName',    op: 0xc3144b69, home: 'resolver',
              body: deleteNameBody(nameHash) },
            { label: 'res.SetRecord',     op: 0xd4255c7a, home: 'resolver',
              body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET, record: rec }) },
            // pathological
            { label: 'raw.textComment',   op: 0x00000000, home: 'none',
              body: beginCell().storeUint(0, 32).storeStringTail('hello').endCell() },
            { label: 'raw.emptyOp',       op: 0x00000000, home: 'none',
              body: beginCell().storeUint(0, 32).endCell() },
        ];

        const targets: { name: string; addr: Address }[] = [
            { name: 'registrar', addr: s.registrar },
            { name: 'collection', addr: s.collection },
            { name: 'item', addr: item },
            { name: 'resolver', addr: s.resolver },
        ];

        // Senders that actually carry authority somewhere in the system.
        const senders: { name: string; send: (to: Address, v: bigint, b: Cell) => Promise<any> }[] = [
            { name: 'admin', send: (to, v, b) => s.admin.send({ to, value: v, body: b, bounce: false }) },
            { name: 'owner(alice)', send: (to, v, b) => alice.send({ to, value: v, body: b, bounce: false }) },
        ];

        const accepted: string[] = [];
        const rows: string[] = [];
        for (const t of targets) {
            for (const b of bodies) {
                for (const snd of senders) {
                    const before = await dataHash(s, t.addr);
                    const balBefore = await balOf(s, t.addr);
                    let res: any;
                    try { res = await snd.send(t.addr, GRAM('1'), b.body); }
                    catch (e: any) { rows.push(`${t.name}<-${b.label}[${snd.name}] THREW-HOST`); continue; }
                    const after = await dataHash(s, t.addr);
                    const balAfter = await balOf(s, t.addr);
                    const tx = txsTo(res, t.addr)[0];
                    const changed = before !== after;
                    const exit = tx?.exit ?? -1;
                    const kept = balAfter - balBefore;
                    const line = `${t.name.padEnd(10)} <- ${b.label.padEnd(22)} [${snd.name.padEnd(12)}] `
                               + `exit=${String(exit).padStart(5)} stateChanged=${changed ? 'YES' : 'no '} `
                               + `dBal=${g(kept)}`;
                    rows.push(line);
                    // "accepted with a different meaning" = a FOREIGN op that the
                    // target ran to completion AND that mutated its state.
                    if (exit === 0 && changed && !b.home.includes(t.name)) accepted.push(line);
                }
            }
        }
        console.log('\n[A1] full cross-send matrix (only rows with exit==0 shown):');
        for (const r of rows) if (r.includes('exit=    0')) console.log('   ' + r);
        console.log('\n[A1] FOREIGN op accepted AND mutated state:');
        if (accepted.length === 0) console.log('   (none)');
        for (const a of accepted) console.log('   !! ' + a);

        // The one legitimate cross-home acceptance is ChangeAdmin, which the
        // collection and the resolver deliberately SHARE (same shape, same
        // meaning, both admin-gated).
        for (const a of accepted) {
            expect(a, `unexpected cross-contract acceptance:\n${a}`).toMatch(/ChangeAdmin/);
        }
    }, 300000);

    it('A2 · 0x3c81aa02 is three different shapes; measure what each contract does with each', async () => {
        const s = await freshStack();
        const alice = await s.bc.treasury('xb');
        const { nameHash, item } = await register(s, alice, N2, 2);
        const iv0 = await itemView(s, item);

        // (a) the COLLECTION shape (384 bits, carries nameHash) aimed at the ITEM.
        //     Only the collection may send to the item, so route it THROUGH the
        //     collection admin's UpdateExpiryReq — which is the only way a wrongly
        //     shaped body could ever reach the item in production.
        const colShapeAtItem = await s.admin.send({ to: item, value: GRAM('0.3'),
            body: updateExpiryBody({ nameHash, newExpiresAt: iv0.expiresAt + YEAR }) });
        console.log(`[A2a] item <- COLLECTION-shaped UpdateExpiry (384b) from admin: exit=${exitOf(colShapeAtItem, item)}`);
        expect(exitOf(colShapeAtItem, item)).toBe(402);      // ERR_NOT_COLLECTION

        // (b) the ITEM shape (129 bits) aimed at the COLLECTION, from the ADMIN
        //     (an allowed sender) — is it underflow, or is it silently misread?
        const before = await dataHash(s, s.collection);
        const itemShapeAtCol = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: itemUpdateExpiryBody({ newExpiresAt: 1900000000, authoritative: true }) });
        const after = await dataHash(s, s.collection);
        const e = exitOf(itemShapeAtCol, s.collection);
        console.log(`[A2b] collection <- ITEM-shaped UpdateExpiry (129b) from ADMIN: exit=${e} `
                  + `stateChanged=${before !== after} outMsgs=${txsTo(itemShapeAtCol, s.collection)[0]?.outs}`);
        // it must NOT be accepted as a valid routing message
        expect(before).toBe(after);

        // (c) the registrar has no incoming 0x3c81aa02 at all — what does it do?
        const rb = await dataHash(s, s.registrar);
        const rbal = await balOf(s, s.registrar);
        const atReg = await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: updateExpiryBody({ nameHash, newExpiresAt: 1900000000 }), bounce: false });
        const ra = await dataHash(s, s.registrar);
        console.log(`[A2c] registrar <- 0x3c81aa02: exit=${exitOf(atReg, s.registrar)} `
                  + `stateChanged=${rb !== ra} dBal=${g((await balOf(s, s.registrar)) - rbal)}`);

        // (d) the COLLECTION shape with 256 EXTRA trailing bits — does the
        //     collection reject trailing junk on a routing message?
        // R23-5. THE OBSERVABLE HAD TO MOVE. This body used to stop after
        // `newExpiresAt`, so the struct's `syncNonce` (R16-2) was silently read out
        // of the top 32 bits of the 0xdeadbeef word — i.e. 0 — while the item was
        // issued at nonce 1. The term write was unconditional then, so it landed
        // anyway and the extension was a valid proof that the routing had happened.
        // The term write is now gated on `msg.syncNonce == storage.syncNonce`, so
        // that body proves nothing about routing any more: it would leave the term
        // untouched whether the trailing bits were ignored or not.
        //
        // So the nonce is now written EXPLICITLY, and the 256 junk bits sit AFTER
        // the whole struct where "trailing" actually means trailing — which is a
        // sharper version of the question this test asks. The nonce-mismatch case
        // gets its own pin below.
        const ivBefore = await itemView(s, item);
        const junkFor = (nonce: number) => beginCell()
            .storeUint(0x3c81aa02, 32).storeUint(0, 64)
            .storeUint(nameHash, 256).storeUint(ivBefore.expiresAt + YEAR, 32)
            .storeUint(nonce, 32)                       // R16-2: part of the STRUCT
            .storeUint(0xdeadbeefn, 256)                // ...and this is the junk
            .endCell();
        const junk = junkFor(ivBefore.nonce);
        // R17-8 / R18-C1: the ADMIN arm on UpdateExpiryReq is gone (402), so the
        // admin send this used to make never reaches the routing code and the
        // trailing-bits question goes unasked. Pin the refusal, then ask the
        // question through the MINTER, which is the only sender left.
        const trailingAdmin = await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: junk });
        expect(exitOf(trailingAdmin, s.collection), 'R17-8: admin arm gone').toBe(402);
        expect((await itemView(s, item)).expiresAt).toBe(ivBefore.expiresAt);
        const trailing = await s.bc.sendMessage(internal({
            from: s.registrar, to: s.collection, value: GRAM('0.3'), bounce: true, body: junk }));
        const ivAfter = await itemView(s, item);
        console.log(`[A2d] collection <- UpdateExpiryReq + 256 trailing junk bits (from minter): `
                  + `col exit=${exitOf(trailing, s.collection)} item exit=${exitOf(trailing, item)} `
                  + `item.expiresAt ${ivBefore.expiresAt} -> ${ivAfter.expiresAt}`);
        // Documented behaviour of Tolk `lazy`: trailing bits are ignored. Pin it.
        expect(exitOf(trailing, s.collection)).toBe(0);
        expect(ivAfter.expiresAt).toBe(ivBefore.expiresAt + YEAR);

        // R23-5 pin, on the same wire: the identical routing message naming a
        // DIFFERENT issuance is accepted and relayed all the way to the item, and
        // the item writes nothing. A term is a fact about ONE issuance, and an
        // extension aimed at another used to re-arm a stale item that still held
        // the previous owner.
        const ivMid = await itemView(s, item);
        const wrongNonce = await s.bc.sendMessage(internal({
            from: s.registrar, to: s.collection, value: GRAM('0.3'), bounce: true,
            body: junkFor(ivMid.nonce + 1) }));
        console.log(`[A2e] same message, nonce ${ivMid.nonce + 1} != item nonce ${ivMid.nonce}: `
                  + `col exit=${exitOf(wrongNonce, s.collection)} item exit=${exitOf(wrongNonce, item)} `
                  + `item.expiresAt ${ivMid.expiresAt} -> ${(await itemView(s, item)).expiresAt}`);
        expect(exitOf(wrongNonce, s.collection)).toBe(0);
        expect(exitOf(wrongNonce, item), 'accepted — a nonce skew is not the sender\'s error').toBe(0);
        expect((await itemView(s, item)).expiresAt, 'R23-5: but the term is untouched')
            .toBe(ivMid.expiresAt);
    }, 200000);

    it('A3 · unknown-opcode policy across the four contracts (money retention)', async () => {
        // THIS TEST ORIGINALLY REPRODUCED THE FINDING that became R13X-6. Measured
        // at 1 GRAM per message, across unknown-op AND text-comment bodies,
        // bounceable and not: the registrar kept 0.999616599 EVERY TIME, because
        // its `else => return` treated any body it could not interpret as a
        // top-up. The other three throw 0xffff, so a bounceable sender gets the
        // whole value back from them.
        //
        // R13X-6 splits the two cases the old arm conflated:
        //   op == 0        the wallet text-comment convention — still a top-up
        //   anything else  refundAndStop(ERR_UNKNOWN_OP = 465), value goes home
        // A refund rather than a throw, because a throw only returns value when
        // the sender set the bounce flag and real wallets strip it — the entire
        // lesson of R8-12 — so `bounce=false` must get its money back too, which
        // is the one thing the other three contracts still cannot do.
        const s = await freshStack();
        const alice = await s.bc.treasury('xc');
        const { item } = await register(s, alice, N2, 2);
        const junkOp = beginCell().storeUint(0x0badf00d, 32).storeUint(0, 64).endCell();
        const comment = beginCell().storeUint(0, 32).storeStringTail('top up pls').endCell();

        for (const [nm, addr] of [['registrar', s.registrar], ['collection', s.collection],
                                  ['item', item], ['resolver', s.resolver]] as [string, Address][]) {
            for (const [bn, body] of [['unknownOp', junkOp], ['textComment', comment]] as [string, Cell][]) {
                for (const bounce of [true, false]) {
                    const b0 = await balOf(s, addr);
                    const r = await alice.send({ to: addr, value: GRAM('1'), body, bounce });
                    const b1 = await balOf(s, addr);
                    const kept = b1 - b0;
                    console.log(`[A3] ${nm.padEnd(10)} <- ${bn.padEnd(12)} bounce=${bounce ? 'Y' : 'N'} `
                              + `exit=${String(exitOf(r, addr)).padStart(6)} `
                              + `code=${String(exitOrRefusal(r, addr)).padStart(6)} kept=${g(kept)}`);
                    if (nm === 'registrar' && bn === 'textComment') {
                        // op 0 is the wallet comment convention: still a top-up, by
                        // design, and the ONLY body this arm keeps.
                        expect(exitOf(r, addr)).toBe(0);
                        expect(kept).toBeGreaterThan(GRAM('0.99'));
                    } else if (nm === 'registrar') {
                        // R13X-6: refused with 465 and refunded, bounce flag or not.
                        // Compute exit stays 0 — the refusal is the RejectedRefund.
                        expect(exitOf(r, addr)).toBe(0);
                        expect(exitOrRefusal(r, addr), 'R13X-6: ERR_UNKNOWN_OP').toBe(ERR_UNKNOWN_OP);
                        expect(kept, 'R13X-6: the registrar must not keep a body it cannot read')
                            .toBeLessThan(GRAM('0.01'));
                    } else if (nm === 'collection' || nm === 'item') {
                        // R17-34 / R18. R13X-6 converted only the REGISTRAR, and
                        // the ITEM is the contract a HOLDER'S OWN WALLET talks to
                        // — exactly the population R8-12 was written for. Both now
                        // take the registrar's arm: op 0 is still a top-up, and
                        // anything else refunds with ERR_UNKNOWN_OP whatever the
                        // sender's bounce flag says.
                        //
                        // Kept, inverted: the claim being pinned is unchanged
                        // ("money must not be confiscated by a body the contract
                        // cannot read"), and R23-3 now makes it hold for FOUR of
                        // four — see the resolver arm below.
                        if (bn === 'textComment') {
                            expect(exitOf(r, addr)).toBe(0);
                            expect(kept, 'op 0 is the wallet comment convention: a top-up')
                                .toBeGreaterThan(GRAM('0.99'));
                        } else {
                            expect(exitOf(r, addr)).toBe(0);
                            expect(exitOrRefusal(r, addr), 'R17-34: ERR_UNKNOWN_OP').toBe(ERR_UNKNOWN_OP);
                            expect(kept, 'R17-34: the value must go home, bounce flag or not')
                                .toBeLessThan(GRAM('0.01'));
                        }
                    } else {
                        // R23-3 FINISHED THE SWEEP, and this row inverted with it.
                        // It used to read "the RESOLVER was not in this round's
                        // scope and still throws" and pinned exit 0xffff with the
                        // split outcome that follows from a throw: refunded when
                        // the sender set the bounce flag, KEPT (>0.99 of 1 GRAM)
                        // when they did not. That was the last live `throw 0xffff`
                        // in all four contracts, and both halves of it were wrong
                        // for the same reasons the other three were fixed for —
                        // real wallets strip the bounce flag (OpenMask verified
                        // live), and op 0 is the wallet TEXT-COMMENT convention
                        // every "send with a comment" produces, so an operator
                        // topping up this contract's rent the normal way lost the
                        // whole amount with no diagnostic.
                        //
                        // The resolver now answers exactly as the other three do,
                        // so this arm asserts exactly what theirs does.
                        if (bn === 'textComment') {
                            expect(exitOf(r, addr)).toBe(0);
                            expect(kept, 'R23-3: op 0 is a top-up here too')
                                .toBeGreaterThan(GRAM('0.99'));
                        } else {
                            expect(exitOf(r, addr), 'R23-3: no throw left').toBe(0);
                            expect(exitOrRefusal(r, addr), 'R23-3: ERR_UNKNOWN_OP').toBe(ERR_UNKNOWN_OP);
                            expect(kept, 'R23-3: the value goes home, bounce flag or not')
                                .toBeLessThan(GRAM('0.01'));
                        }
                    }
                }
            }
        }
    }, 200000);
});

// ===========================================================================
// §B — MULTI-HOP VALUE / GAS AT MAINNET PRICES
// ===========================================================================
describe('R13X-B · value across the multi-hop chains at MAINNET gas (400 ng/gas)', () => {
    it('B1 · registrar -> collection -> item MINT: per-hop ledger, and the item\'s birth balance', async () => {
        for (const mainnet of [false, true]) {
            const s = await freshStack();
            const alice = await s.bc.treasury('xd');
            if (mainnet) legacyFees(s.bc);
            const nameHash = regNameHash(N2);
            const item = s.itemAddr(nameHash);
            const { res } = await register(s, alice, N2, 2);
            const colTx = txsTo(res, s.collection).slice(-1)[0];
            const itTx = txsTo(res, item).slice(-1)[0];
            const itBal = await balOf(s, item);
            console.log(`\n[B1 ${mainnet ? 'MAINNET' : 'sandbox'}] MINT chain`);
            console.log(`   collection: in=${g(colTx.inValue)} gas=${colTx.gas} exit=${colTx.exit} actionOk=${colTx.actionOk}`);
            console.log(`   item      : in=${g(itTx.inValue)} gas=${itTx.gas} exit=${itTx.exit}`);
            console.log(`   item balance after mint = ${g(itBal)}   (ITEM_MIN_STORAGE = 0.05)`);
            expect(colTx.exit).toBe(0);
            expect(itTx.exit).toBe(0);
            expect(itBal, `${mainnet ? 'MAINNET' : 'sandbox'}: item born below its own rent floor`)
                .toBeGreaterThanOrEqual(GRAM('0.05'));
        }
    }, 300000);

    it('B2 · registrar -> collection -> item RENEW (EXPIRY_VALUE=0.05): does it survive mainnet gas?', async () => {
        for (const mainnet of [false, true]) {
            const s = await freshStack();
            const alice = await s.bc.treasury('xe');
            const { nameHash, item } = await register(s, alice, N2, 2);
            if (mainnet) legacyFees(s.bc);
            const before = await itemView(s, item);
            const price = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
                [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any]))
                .stackReader.readBigNumber();
            const r = await alice.send({ to: s.registrar, value: price + GRAM('0.5'),
                body: renewV2Body({ nameHash, numYears: 1 }) });
            const colTx = txsTo(r, s.collection).slice(-1)[0];
            const itTx = txsTo(r, item).slice(-1)[0];
            const after = await itemView(s, item);
            console.log(`\n[B2 ${mainnet ? 'MAINNET' : 'sandbox'}] RENEW chain  reg exit=${exitOrRefusal(r, s.registrar)}`);
            console.log(`   collection: in=${g(colTx?.inValue ?? 0n)} gas=${colTx?.gas} exit=${colTx?.exit} actionOk=${colTx?.actionOk}`);
            console.log(`   item      : in=${g(itTx?.inValue ?? 0n)} gas=${itTx?.gas} exit=${itTx?.exit}`);
            console.log(`   item.expiresAt ${before.expiresAt} -> ${after.expiresAt} (registrar ${(await regView(s, nameHash)).expiresAt})`);
            expect(itTx?.exit).toBe(0);
            expect(after.expiresAt).toBe((await regView(s, nameHash)).expiresAt);
        }
    }, 300000);

    it('B3 · item -> collection -> registrar SYNC on a transfer, at the item\'s asserted MINIMUM value', async () => {
        for (const mainnet of [false, true]) {
            const s = await freshStack();
            const alice = await s.bc.treasury('xf');
            const bob = await s.bc.treasury('xg');
            const { nameHash, item } = await register(s, alice, N2, 2);
            if (mainnet) legacyFees(s.bc);
            // NOTIFY_VALUE(0.16) + MIN_TRANSFER_GAS(0.05), i.e. the exact floor.
            const r = await alice.send({ to: item, value: GRAM('0.21'),
                body: transferBody({ newOwner: bob.address, forwardTonAmount: 0n,
                                     responseDestination: alice.address }) });
            const itTx = txsTo(r, item).slice(-1)[0];
            const colTx = txsTo(r, s.collection).slice(-1)[0];
            const regTx = txsTo(r, s.registrar).slice(-1)[0];
            const rv = await regView(s, nameHash);
            const iv = await itemView(s, item);
            console.log(`\n[B3 ${mainnet ? 'MAINNET' : 'sandbox'}] TRANSFER chain at the 0.21 floor`);
            console.log(`   item      : in=${g(itTx?.inValue ?? 0n)} gas=${itTx?.gas} exit=${itTx?.exit} bal=${g(await balOf(s, item))}`);
            console.log(`   collection: in=${g(colTx?.inValue ?? 0n)} gas=${colTx?.gas} exit=${colTx?.exit}`);
            console.log(`   registrar : in=${g(regTx?.inValue ?? 0n)} gas=${regTx?.gas} exit=${regTx?.exit}`);
            console.log(`   owner reg=${rv.owner?.toString().slice(0, 10)} item=${iv.owner?.toString().slice(0, 10)} `
                      + `bob=${bob.address.toString().slice(0, 10)}`);
            expect(itTx?.exit).toBe(0);
            expect(colTx?.exit, 'collection refused the SyncOwner relay').toBe(0);
            expect(regTx?.exit, 'registrar refused the OwnerSynced relay').toBe(0);
            expect(rv.owner!.toString(), 'registry did not follow the NFT').toBe(bob.address.toString());
            expect(await balOf(s, item)).toBeGreaterThanOrEqual(GRAM('0.049'));
        }
    }, 300000);

    it('B4 · the same transfer chain with the MAXIMUM resolver fan-out (3) at mainnet gas', async () => {
        const s = await freshStack();
        const alice = await s.bc.treasury('xh');
        const bob = await s.bc.treasury('xi');
        // three resolvers: the real one plus two more addresses (uninit is fine —
        // we are measuring whether the VALUE reaches them, not what they do)
        const r2 = await s.bc.treasury('res2');
        const r3 = await s.bc.treasury('res3');
        for (const a of [s.resolver, r2.address, r3.address])
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(a) });
        expect((await s.bc.runGetMethod(s.registrar, 'resolverCount', [])).stackReader.readNumber()).toBe(3);
        const { nameHash, item } = await register(s, alice, N2, 2);
        legacyFees(s.bc);
        const r = await alice.send({ to: item, value: GRAM('0.21'),
            body: transferBody({ newOwner: bob.address, forwardTonAmount: 0n }) });
        const regTx = txsTo(r, s.registrar).slice(-1)[0];
        // how many SyncNameOwner messages actually left the registrar?
        let fanned = 0;
        for (const t of r.transactions) {
            if (t.address.toString(16).padStart(64, '0') !== s.registrar.hash.toString('hex')) continue;
            for (const m of t.outMessages.values()) {
                const sl = (m.body as Cell).beginParse();
                if (sl.remainingBits >= 32 && sl.preloadUint(32) === 0xb2033a58) fanned++;
            }
        }
        console.log(`\n[B4] MAINNET transfer with 3 resolvers: registrar in=${g(regTx?.inValue ?? 0n)} `
                  + `gas=${regTx?.gas} exit=${regTx?.exit} actionOk=${regTx?.actionOk} fanned=${fanned}/3`);
        expect((await regView(s, nameHash)).owner!.toString()).toBe(bob.address.toString());
        expect(fanned, 'resolver fan-out was silently truncated').toBe(3);
    }, 300000);
});

// ===========================================================================
// §C — THE TERM REPLICA: WHAT BREAKS WHEN UpdateExpiry DOES NOT LAND
// ===========================================================================
describe('R13X-C · the item\'s replica of the term, and who can repair it', () => {
    /** Rotate the collection's minter away from the registrar. handoverLocked is
     *  false at deploy, so SetMinter applies immediately — exactly the documented
     *  v5 migration ("re-points the COLLECTION's minter, not cfg.nftCollection"). */
    async function rotateMinter(s: Stack, to: Address) {
        const r = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(to) });
        expect(exitOf(r, s.collection)).toBe(0);
        const h = (await s.bc.runGetMethod(s.collection, 'minter', [])).stackReader.readAddress();
        expect(h.toString()).toBe(to.toString());
    }

    it('C1 · after a minter rotation the registrar keeps SELLING and RENEWING, and every NFT write is silently dropped', async () => {
        const s = await freshStack();
        const alice = await s.bc.treasury('xj');
        const v5 = await s.bc.treasury('registrar-v5');
        const { nameHash, item } = await register(s, alice, N2, 2);
        const iv0 = await itemView(s, item);
        const rv0 = await regView(s, nameHash);
        expect(iv0.expiresAt).toBe(rv0.expiresAt);

        await rotateMinter(s, v5.address);

        // --- (a) a RENEWAL is still accepted and paid for
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any]))
            .stackReader.readBigNumber();
        const balBefore = await alice.getBalance();
        const r = await alice.send({ to: s.registrar, value: price + GRAM('0.5'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        const paidNet = balBefore - (await alice.getBalance());
        const colTx = txsTo(r, s.collection).slice(-1)[0];
        const rv1 = await regView(s, nameHash);
        const iv1 = await itemView(s, item);
        console.log(`\n[C1a] renewal AFTER minter rotation: registrar exit=${exitOrRefusal(r, s.registrar)} `
                  + `paid=${g(paidNet)} collection exit=${colTx?.exit} bounced=${JSON.stringify(anyBounced(r))}`);
        console.log(`      registrar.expiresAt ${rv0.expiresAt} -> ${rv1.expiresAt}`);
        console.log(`      item.expiresAt      ${iv0.expiresAt} -> ${iv1.expiresAt}`);
        expect(exitOrRefusal(r, s.registrar)).toBe(0);          // money taken
        expect(rv1.expiresAt).toBe(rv0.expiresAt + YEAR);        // registry extended
        expect(colTx?.exit).toBe(402);                           // ERR_NOT_MINTER at the collection
        expect(iv1.expiresAt).toBe(iv0.expiresAt);               // item NOT extended
        expect(paidNet).toBeGreaterThan(price);                  // the holder really paid

        // --- (b) a REGISTRATION of a brand-new name mints nothing at all
        const bob = await s.bc.treasury('xk');
        const reg2 = await register(s, bob, N2b, 2);
        const iv2 = await itemView(s, reg2.item);
        const rv2 = await regView(s, reg2.nameHash);
        console.log(`[C1b] fresh registration after rotation: reg exit=${reg2.exit} `
                  + `registrar.isRegistered=${rv2.isRegistered} item.deployed=${iv2.deployed}`);
        expect(reg2.exit).toBe(0);
        expect(rv2.isRegistered).toBe(true);
        expect(iv2.deployed, 'the NFT for a paid registration was never created').toBe(false);

        // and the DNS chain therefore dead-ends on an account that cannot answer
        const hop1 = await resolveAt(s, s.collection, modelA(N2b), CATEGORY_WALLET);
        const next = nextResolverOf(hop1.cell)!;
        const hop2 = await resolveAt(s, next, Z, CATEGORY_WALLET);
        console.log(`[C1b] router -> ${next.toString().slice(0, 12)}… ; item dnsresolve bits=${hop2.bits} exit=${hop2.exit}`);
        expect(next.toString()).toBe(reg2.item.toString());
        expect(hop2.bits, 'a paid, registered name resolves').toBeLessThanOrEqual(0);
    }, 300000);

    it('C2 · the divergence is PERMANENT: the item lapses while the registrar says LIVE, and nothing permissionless repairs it', async () => {
        const s = await freshStack();
        const alice = await s.bc.treasury('xl');
        const bob = await s.bc.treasury('xm');
        const v5 = await s.bc.treasury('registrar-v5b');
        const { nameHash, item } = await register(s, alice, N2, 2);
        // alice sets a wallet record so we can watch what happens to it
        await alice.send({ to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        expect((await itemView(s, item)).recordCount).toBe(1);

        await rotateMinter(s, v5.address);
        // alice renews TWICE — she is a paying, current holder for 3 years
        for (let i = 0; i < 2; i++) {
            const price = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
                [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any]))
                .stackReader.readBigNumber();
            await alice.send({ to: s.registrar, value: price + GRAM('0.5'),
                body: renewV2Body({ nameHash, numYears: 1 }) });
        }
        const rv = await regView(s, nameHash);
        const iv = await itemView(s, item);
        console.log(`\n[C2] after 2 paid renewals: registrar.expiresAt=${rv.expiresAt} item.expiresAt=${iv.expiresAt} `
                  + `(delta ${rv.expiresAt - iv.expiresAt}s)`);
        expect(rv.expiresAt - iv.expiresAt).toBe(2 * YEAR);

        // walk past the ITEM's stale grace boundary but stay well inside the
        // registrar's term
        s.bc.now = iv.expiresAt + GRACE + 10;
        const rv2 = await regView(s, nameHash);
        const iv2 = await itemView(s, item);
        const hop = await resolveAt(s, item, Z, CATEGORY_WALLET);
        console.log(`[C2] now=${s.bc.now}  registrar: live=${!rv2.available} expiresAt=${rv2.expiresAt}`);
        console.log(`     item     : withinGrace=${iv2.withinGrace} dnsresolve bits=${hop.bits}`);
        expect(rv2.available, 'registrar still holds the name for alice').toBe(false);
        expect(iv2.withinGrace).toBe(false);
        expect(hop.bits, 'a fully paid-up name has stopped resolving').toBe(0);

        // every user-facing op on the item is now refused
        const tr = await alice.send({ to: item, value: GRAM('0.3'),
            body: transferBody({ newOwner: bob.address, forwardTonAmount: 0n }) });
        const sr = await alice.send({ to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(bob.address) }) });
        console.log(`     AskTransfer exit=${exitOf(tr, item)}  SetRecord exit=${exitOf(sr, item)}`);
        expect(exitOf(tr, item)).toBe(410);      // ERR_EXPIRED
        expect(exitOf(sr, item)).toBe(406);      // ERR_NAME_EXPIRED_REC

        // and the registrar will not re-issue it either — it is nobody's and
        // everybody's at once
        const bobTry = await register(s, bob, N2, 2);
        console.log(`     bob tries to re-register: exit=${bobTry.exit} (410 = ERR_NAME_UNAVAILABLE-ish)`);
        expect(bobTry.exit, 'the name is neither usable nor re-buyable').not.toBe(0);

        // permissionless heal: ResyncOwner pushes the OWNER, never the TERM
        const heal = await bob.send({ to: item, value: GRAM('0.3'), body: resyncOwnerBody() });
        const iv3 = await itemView(s, item);
        console.log(`     ResyncOwner exit=${exitOf(heal, item)} -> item.expiresAt still ${iv3.expiresAt}`);
        expect(iv3.expiresAt, 'ResyncOwner does not repair the term').toBe(iv2.expiresAt);
    }, 300000);

    it('C3 · the ADMIN repair path exists but is NON-authoritative: it destroys the holder\'s records', async () => {
        const s = await freshStack();
        const alice = await s.bc.treasury('xn');
        const v5 = await s.bc.treasury('registrar-v5c');
        const { nameHash, item } = await register(s, alice, N2, 2);
        await alice.send({ to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        expect((await itemView(s, item)).recordCount).toBe(1);

        await rotateMinter(s, v5.address);
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any]))
            .stackReader.readBigNumber();
        await alice.send({ to: s.registrar, value: price + GRAM('0.5'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        const iv = await itemView(s, item);
        s.bc.now = iv.expiresAt + GRACE + 10;          // item lapsed, registrar live
        expect((await itemView(s, item)).withinGrace).toBe(false);

        // R17-8 / R18-C1. THE "ADMIN REPAIR PATH" THIS TEST IS NAMED FOR NO LONGER
        // EXISTS. The collection admin pushing the registrar's term down to a
        // diverged item is exactly the write R17-8 removed: it is irreversible
        // (the item's UpdateExpiry is extend-only, and PushTerm answers 414 on the
        // way back), and — as this very test measured — it destroys the holder's
        // records on the way through. The arm is now 402 ERR_NOT_MINTER.
        //
        // Kept, inverted. The finding this test recorded is that the admin's
        // repair was a LOSSY, NON-AUTHORITATIVE write; the repair is now refused
        // outright, and the authoritative one (PushTerm, from the registrar) is
        // measured beside it so the "who can actually repair this" question the
        // section asks still gets an answer.
        const rv = await regView(s, nameHash);
        const fix = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: updateExpiryBody({ nameHash, newExpiresAt: rv.expiresAt }) });
        const iv2 = await itemView(s, item);
        console.log(`\n[C3] admin UpdateExpiryReq repair: col exit=${exitOf(fix, s.collection)} `
                  + `item exit=${exitOf(fix, item)}`);
        console.log(`     item.expiresAt ${iv.expiresAt} -> ${iv2.expiresAt} (registrar ${rv.expiresAt})`);
        console.log(`     item.recordCount 1 -> ${iv2.recordCount}   <-- the holder's wallet record`);
        expect(exitOf(fix, s.collection), 'R17-8: the admin term arm is gone').toBe(402);
        expect(exitOf(fix, item), 'and it never reaches the item').toBeUndefined();
        expect(iv2.expiresAt, 'so nothing was repaired').toBe(iv.expiresAt);
        expect(iv2.recordCount, 'and, crucially, nothing was DESTROYED either').toBe(1);

        // …and the authoritative repair is still blocked by the rotation, which is
        // this section's actual subject: the collection's minter is v5, so the
        // registrar's own PushTerm dies at the collection with 402 as well.
        const push = await s.bc.sendMessage(internal({
            from: s.registrar, to: s.collection, value: GRAM('0.3'), bounce: true,
            body: updateExpiryBody({ nameHash, newExpiresAt: rv.expiresAt }) }));
        console.log(`     ex-minter PushTerm after rotation: col exit=${exitOf(push, s.collection)}`);
        expect(exitOf(push, s.collection), 'the rotated-away registrar is not the minter either').toBe(402);
        expect((await itemView(s, item)).recordCount).toBe(1);
    }, 300000);

    it('C4 · a PERMANENT name whose UpdateExpiry was dropped cannot be repaired to PERMANENT by anyone but the minter', async () => {
        const s = await freshStack();
        const alice = await s.bc.treasury('xo');
        const v5 = await s.bc.treasury('registrar-v5d');
        // singles are AdminMint-only
        const nameHash = regNameHash(N1);
        const content = uriSuffixCell(N1);
        const am = await s.admin.send({ to: s.registrar, value: GRAM('2'),
            body: adminMintBody({ nameHash, owner: alice.address, emojiCount: 1, numYears: 1,
                name: N1, content,
                signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
        expect(exitOrRefusal(am, s.registrar)).toBe(0);
        const item = s.itemAddr(nameHash);
        const iv0 = await itemView(s, item);
        expect(iv0.owner!.toString()).toBe(alice.address.toString());

        await rotateMinter(s, v5.address);

        const pp = (await s.bc.runGetMethod(s.registrar, 'permanentPrice', [])).stackReader.readBigNumber();
        const mp = await alice.send({ to: s.registrar, value: pp + GRAM('2'),
            body: makePermanentBody(nameHash) });
        const rv = await regView(s, nameHash);
        const iv1 = await itemView(s, item);
        console.log(`\n[C4] MakePermanent (${g(pp)} GRAM) with the minter rotated away:`);
        console.log(`     registrar exit=${exitOrRefusal(mp, s.registrar)} isPermanent=${rv.permanent} expiresAt=${rv.expiresAt}`);
        console.log(`     item.expiresAt=${iv1.expiresAt} (unchanged: ${iv1.expiresAt === iv0.expiresAt})`);
        expect(exitOrRefusal(mp, s.registrar)).toBe(0);
        expect(rv.permanent).toBe(true);
        expect(iv1.expiresAt).toBe(iv0.expiresAt);

        // the registrar's own repair ops are now closed against this name
        const renewTry = await alice.send({ to: s.registrar, value: GRAM('50'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        const permTry = await alice.send({ to: s.registrar, value: pp + GRAM('2'),
            body: makePermanentBody(nameHash) });
        console.log(`     RenewName -> ${exitOrRefusal(renewTry, s.registrar)} (429 = ALREADY_PERMANENT)`);
        console.log(`     MakePermanent again -> ${exitOrRefusal(permTry, s.registrar)}`);
        expect(exitOrRefusal(renewTry, s.registrar)).not.toBe(0);
        expect(exitOrRefusal(permTry, s.registrar)).not.toBe(0);

        // and the ADMIN cannot write the permanent sentinel: only the minter may
        const sentinel = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: updateExpiryBody({ nameHash, newExpiresAt: PERMANENT }) });
        console.log(`     admin UpdateExpiryReq(PERMANENT_EXPIRY) -> collection exit=${exitOf(sentinel, s.collection)} (402 expected)`);
        // R17-8 / R18-C1: was 408 ERR_EXPIRY_OUT_OF_RANGE — refused for the VALUE,
        // because the sentinel was minter-only (R9-5). The whole ADMIN arm is now
        // gone, so it is refused for the SENDER, before the value is read. Still
        // "nobody but the minter", which is what the test's title claims; the
        // number moved because the guard moved earlier.
        expect(exitOf(sentinel, s.collection)).toBe(402);   // ERR_NOT_MINTER
        expect((await itemView(s, item)).expiresAt).toBe(iv0.expiresAt);
    }, 300000);

    it('C6 · names registered before SetNftCollection are now REPAIRABLE by AdoptItem (R17-1)', async () => {
        // V7-18b deliberately allows the FIRST wiring of cfg.nftCollection even
        // when the registry is non-empty, because "register one name before
        // SetNftCollection lands and the NFT layer could never be attached, with
        // no heal path". Measure whether allowing the late wiring actually heals
        // the names that were sold in the gap.
        const s = await deployStack({ fund: '400' });          // note: NO SetNftCollection
        const alice = await s.bc.treasury('yb');
        expect((await s.bc.runGetMethod(s.registrar, 'nftCollection', [])).stackReader.readAddressOpt())
            .toBeNull();

        const early = await register(s, alice, N2, 2);         // sold with no NFT layer
        expect(early.exit).toBe(0);
        expect((await itemView(s, early.item)).deployed).toBe(false);

        // operator notices and wires the collection — this is ALLOWED (V7-18b)
        const wire = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        expect(exitOf(wire, s.registrar)).toBe(0);

        // later names are fine
        const late = await register(s, alice, N2b, 2);
        expect((await itemView(s, late.item)).deployed).toBe(true);

        // the EARLY name: renew it (the only registrar op that touches the NFT
        // layer for an existing name) and watch where the money goes
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any]))
            .stackReader.readBigNumber();
        const ghostBefore = await balOf(s, early.item);
        const r = await alice.send({ to: s.registrar, value: price + GRAM('0.5'),
            body: renewV2Body({ nameHash: early.nameHash, numYears: 1 }) });
        const ghostAfter = await balOf(s, early.item);
        const colTx = txsTo(r, s.collection).slice(-1)[0];
        const itTx = txsTo(r, early.item).slice(-1)[0];
        console.log(`\n[C6] early name: registrar exit=${exitOrRefusal(r, s.registrar)}`);
        console.log(`     collection exit=${colTx?.exit} outs=${colTx?.outs}`);
        console.log(`     tx at the (uninit) item address: ${itTx ? `exit=${itTx.exit}` : 'NONE — no code to run'}`);
        console.log(`     value parked at the dead item address: ${g(ghostBefore)} -> ${g(ghostAfter)}`);
        expect(exitOrRefusal(r, s.registrar)).toBe(0);
        expect(colTx?.exit).toBe(0);                            // collection happily routes
        // R17-1 / R17-35 / R18. `UpdateExpiryReqFwd` is now
        // `BounceMode.Only256BitsOfBody` instead of NoBounce, so a relay aimed at
        // an address with no code comes BACK to the collection instead of parking
        // there forever. R11Operability K1 measured this as "every renewal strands
        // EXPIRY_VALUE"; it no longer does, and the failure is now visible in the
        // transaction graph rather than silent.
        expect(ghostAfter, 'R17-35: the relay bounces instead of parking at a dead address')
            .toBe(ghostBefore);
        expect((await itemView(s, early.item)).deployed,
               'renewing an NFT-less name still does not create the NFT').toBe(false);

        // and no registrar op re-drives the mint for a LIVE name
        const rereg = await register(s, alice, N2, 2);
        console.log(`     re-register the same live name (would re-mint): exit=${rereg.exit}`);
        expect(rereg.exit).not.toBe(0);
        // DNS is dead for the whole early cohort
        const hop1 = await resolveAt(s, s.collection, modelA(N2), CATEGORY_WALLET);
        const hop2 = await resolveAt(s, nextResolverOf(hop1.cell)!, Z, CATEGORY_WALLET);
        console.log(`     DNS: router ok, item dnsresolve bits=${hop2.bits} exit=${hop2.exit} (uninit account)`);
        expect(hop2.bits).toBeLessThanOrEqual(0);

        // R17-1 / R18-I1. THE HEAL IS NO LONGER OFF-BOOK.
        //
        // This used to end "the ONLY heal is an off-book collection-admin Mint,
        // which must hand-replicate owner/expiry/tier/nonce from the registrar" —
        // and that hand-replication is precisely how an operator reached R17-3's
        // nonce-0 item, so the workaround was itself a finding. `AdoptItem` is the
        // sanctioned, permissionless repair and it now works on a never-minted
        // item: the item's adopt branch treats `owner == null` as a first init,
        // because the nonce guard is vacuous when there is nothing to seize.
        const rv = await regView(s, early.nameHash);
        const tier = (await s.bc.runGetMethod(s.registrar, 'emojiCountOf',
            [{ type: 'int', value: early.nameHash } as any])).stackReader.readNumber();
        const bystander = await s.bc.treasury('yb-bystander');
        const heal = await bystander.send({ to: s.registrar,
            value: ADOPT_ITEM_MIN_VALUE + GRAM('0.2'), body: adoptItemBody(early.nameHash) });
        const iv = await itemView(s, early.item);
        console.log(`     permissionless AdoptItem heal: registrar exit=${exitOrRefusal(heal, s.registrar)} `
                  + `item exit=${exitOf(heal, early.item)} `
                  + `item now owner=${iv.owner?.toString().slice(0, 12)} exp=${iv.expiresAt} nonce=${iv.nonce}`);
        expect(exitOf(heal, early.item), 'R17-1: the never-minted item first-inits').toBe(0);
        expect(iv.deployed).toBe(true);
        expect(iv.owner!.toString()).toBe(rv.owner!.toString());
        expect(iv.expiresAt).toBe(rv.expiresAt);
        expect(iv.nonce).toBe(rv.nonce);
        expect(tier).toBeGreaterThan(0);

        // and it is a working NFT: DNS answers and the holder can sell it
        const hop1b = await resolveAt(s, s.collection, modelA(N2), CATEGORY_WALLET);
        const hop2b = await resolveAt(s, nextResolverOf(hop1b.cell)!, Z, CATEGORY_WALLET);
        console.log(`     DNS after the heal: item dnsresolve exit=${hop2b.exit}`);
        expect(hop2b.exit).toBe(0);
        const buyer = await s.bc.treasury('yb-buyer');
        const sell = await alice.send({ to: early.item, value: GRAM('0.6'),
            body: transferBody({ newOwner: buyer.address, forwardTonAmount: 0n }) });
        expect(exitOf(sell, early.item), 'the repaired name is sellable').toBe(0);
        expect((await regView(s, early.nameHash)).owner!.toString(),
            'and the registry follows it').toBe(buyer.address.toString());
    }, 300000);

    it('C7 · R13X-2-FIX: an admin-forged NFT for an NFT-less name NO LONGER drags the registry with it', async () => {
        // V7-18 hardened SetNftCollection specifically to close "an admin points
        // cfg.nftCollection at a wallet they control, sends one hand-crafted
        // OwnerSynced, and takes ANY name". This is the same primitive reached
        // through the real collection, for any name that has no item yet.
        //
        // THIS TEST ORIGINALLY REPRODUCED THAT AS AN ESCALATION and is kept,
        // inverted, as the regression pin for R13X-2. Measured before the fix:
        // collection exit 0, item exit 0, and after one permissionless ResyncOwner
        // the REGISTRAR's owner became mallory — i.e. the collection admin could
        // take any name in the deploy-window or post-rotation cohort, using
        // nothing but public getters (ownerOf / expiryOf / emojiCountOf /
        // syncNonceOf) to satisfy the F-12 nonce equality.
        //
        // R13X-2 stamps syncNonce 0 on an admin-originated Mint. issueName starts
        // nonces at 1 and only increments, so 0 can never equal a live record and
        // the relay is dropped on the floor. The forged ITEM still exists — that
        // half is the admin's legitimate power over their own collection — but it
        // can no longer speak for the registry of record.
        const s = await deployStack({ fund: '400' });
        const alice = await s.bc.treasury('yo');
        const mallory = await s.bc.treasury('yp');
        const early = await register(s, alice, N2, 2);         // sold before wiring
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        expect((await itemView(s, early.item)).deployed).toBe(false);
        expect((await regView(s, early.nameHash)).owner!.toString()).toBe(alice.address.toString());

        // everything the attacker needs is a PUBLIC getter
        const rv = await regView(s, early.nameHash);
        const tier = (await s.bc.runGetMethod(s.registrar, 'emojiCountOf',
            [{ type: 'int', value: early.nameHash } as any])).stackReader.readNumber();
        console.log(`\n[C7] public getters give the attacker: owner=${rv.owner!.toString().slice(0, 12)} `
                  + `expiresAt=${rv.expiresAt} tier=${tier} syncNonce=${rv.nonce}`);

        // step 1: the collection admin mints the missing item to THEMSELVES,
        // replaying the registrar's own syncNonce
        const seize = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: early.nameHash, owner: mallory.address, expiresAt: rv.expiresAt,
                             isReserved: false, emojiCount: tier, syncNonce: rv.nonce,
                             individualContent: uriSuffixCell(N2) }) });
        console.log(`     admin Mint(owner=mallory, syncNonce=${rv.nonce}): collection exit=${exitOf(seize, s.collection)} `
                  + `item exit=${exitOf(seize, early.item)}`);
        expect(exitOf(seize, early.item)).toBe(0);
        expect((await itemView(s, early.item)).owner!.toString()).toBe(mallory.address.toString());

        // step 2: ANYONE may fire the permissionless ResyncOwner — and the
        // registry must NOT follow, because the forged item carries nonce 0.
        const heal = await mallory.send({ to: early.item, value: GRAM('0.3'), body: resyncOwnerBody() });
        const rv2 = await regView(s, early.nameHash);
        console.log(`     ResyncOwner -> registrar exit=${exitOf(heal, s.registrar)} `
                  + `registrar.owner is now ${rv2.owner!.toString().slice(0, 12)} (alice was ${alice.address.toString().slice(0, 12)})`);
        expect((await itemView(s, early.item)).nonce, 'R13X-2: an admin Mint stamps nonce 0').toBe(0);
        expect(rv2.owner!.toString(), 'R13X-2: the registry must NOT follow an admin-forged NFT')
            .toBe(alice.address.toString());

        // CONTROL: the same seizure against a name whose item DOES exist is refused
        const bob = await s.bc.treasury('yq');
        const live = await register(s, bob, N2b, 2);
        expect((await itemView(s, live.item)).deployed).toBe(true);
        const rv3 = await regView(s, live.nameHash);
        const blocked = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: live.nameHash, owner: mallory.address, expiresAt: rv3.expiresAt,
                             isReserved: false, emojiCount: 2, syncNonce: rv3.nonce,
                             individualContent: uriSuffixCell(N2b) }) });
        console.log(`     CONTROL live name: item exit=${exitOf(blocked, live.item)} (411 = ERR_STILL_VALID)`);
        expect(exitOf(blocked, live.item)).toBe(411);
        expect((await regView(s, live.nameHash)).owner!.toString()).toBe(bob.address.toString());
    }, 300000);

    it('C5 · control: with the minter INTACT, every one of the above is fine (so C1-C4 isolate the seam)', async () => {
        const s = await freshStack();
        const alice = await s.bc.treasury('xp');
        const { nameHash, item } = await register(s, alice, N2, 2);
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any]))
            .stackReader.readBigNumber();
        await alice.send({ to: s.registrar, value: price + GRAM('0.5'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        const rv = await regView(s, nameHash);
        const iv = await itemView(s, item);
        console.log(`[C5] control: registrar=${rv.expiresAt} item=${iv.expiresAt}`);
        expect(iv.expiresAt).toBe(rv.expiresAt);
    }, 200000);
});

// ===========================================================================
// §D — BOUNCE MATRIX
// ===========================================================================
describe('R13X-D · bounce handling on every bounceable send site', () => {
    it('D1 · SyncOwner (item->collection) bouncing: the item keeps the new owner, registry lags, ResyncOwner heals', async () => {
        const s = await freshStack();
        const alice = await s.bc.treasury('xq');
        const bob = await s.bc.treasury('xr');
        const { nameHash, item } = await register(s, alice, N2, 2);

        // Break the RIGHT-HAND hop so the collection's relay to the registrar
        // bounces: point the registrar's cfg.nftCollection at a different
        // address is blocked (V7-18) — instead point the COLLECTION's minter at
        // an uninit address, so the bounceable OwnerSynced bounces back.
        const ghost = new Address(0, Buffer.alloc(32, 0xab));
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(ghost) });

        const r = await alice.send({ to: item, value: GRAM('0.3'),
            body: transferBody({ newOwner: bob.address, forwardTonAmount: 0n }) });
        const bounced = anyBounced(r);
        const iv = await itemView(s, item);
        const rv = await regView(s, nameHash);
        console.log(`\n[D1] transfer with the relay target broken:`);
        console.log(`     item exit=${exitOf(r, item)} collection exit=${exitOf(r, s.collection)}`);
        console.log(`     bounces: ${JSON.stringify(bounced)}`);
        console.log(`     item.owner=${iv.owner?.toString().slice(0, 12)} registrar.owner=${rv.owner?.toString().slice(0, 12)}`);
        expect(iv.owner!.toString(), 'the item rolled back a committed transfer').toBe(bob.address.toString());
        expect(rv.owner!.toString(), 'registry should still lag').toBe(alice.address.toString());

        // repair the wiring and heal permissionlessly
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(s.registrar) });
        const heal = await bob.send({ to: item, value: GRAM('0.3'), body: resyncOwnerBody() });
        const rv2 = await regView(s, nameHash);
        console.log(`     after ResyncOwner: registrar.owner=${rv2.owner?.toString().slice(0, 12)} exit=${exitOf(heal, s.registrar)}`);
        expect(rv2.owner!.toString()).toBe(bob.address.toString());
    }, 300000);

    it('D2 · a bounce arriving AFTER the state moved on rolls nothing back (all four handlers are no-ops)', async () => {
        const s = await freshStack();
        const alice = await s.bc.treasury('xs');
        const bob = await s.bc.treasury('xt');
        const { nameHash, item } = await register(s, alice, N2, 2);

        // Hand-deliver a bounced message body to each contract and prove nothing
        // changes. (0xFFFFFFFF prefix + the first 256 bits of the original body.)
        for (const [nm, addr, op] of [
            ['item', item, 0x4d92bb13],          // bounced SyncOwner
            ['collection', s.collection, 0x5ea3cc24],  // bounced OwnerSynced
            ['registrar', s.registrar, 0x1f04537a],    // bounced MintFwd
            ['resolver', s.resolver, 0xb2033a58],      // bounced SyncNameOwner
        ] as [string, Address, number][]) {
            const before = await dataHash(s, addr);
            const body = beginCell().storeUint(0xffffffff, 32).storeUint(op, 32)
                .storeUint(0, 64).storeUint(nameHash >> 96n, 160).endCell();
            const r = await s.bc.sendMessage(internal({
                from: nm === 'item' ? s.collection : (nm === 'collection' ? item : s.collection),
                to: addr, value: GRAM('0.1'), body, bounced: true,
            }));
            const after = await dataHash(s, addr);
            console.log(`[D2] ${nm.padEnd(10)} <- BOUNCED op=0x${op.toString(16)}: exit=${exitOf(r, addr)} stateChanged=${before !== after}`);
            expect(before, `${nm} mutated state on a bounce`).toBe(after);
        }
    }, 200000);

    it('D3 · deliberately under-funding the SyncOwner relay: can an attacker force the drop?', async () => {
        const s = await freshStack();
        const alice = await s.bc.treasury('xu');
        const bob = await s.bc.treasury('xv');
        const { nameHash, item } = await register(s, alice, N2, 2);
        legacyFees(s.bc);
        // one nanoton below the item's own floor. R20-1 took it 0.21 -> 0.04:
        // forwardTonAmount + NOTIFY_VALUE(0.02) + MIN_TRANSFER_GAS(0.02), so
        // that Tonkeeper's hardcoded 0.05 and MyTonWallet's 0.1 both clear it.
        const low = await alice.send({ to: item, value: GRAM('0.04') - 1n,
            body: transferBody({ newOwner: bob.address, forwardTonAmount: 0n }) });
        console.log(`[D3] transfer at floor-1: item exit=${exitOf(low, item)} (412 expected)`);
        expect(exitOf(low, item)).toBe(412);
        expect((await itemView(s, item)).owner!.toString()).toBe(alice.address.toString());

        // exactly at the floor, with the biggest forwardTonAmount the floor allows
        const ok = await alice.send({ to: item, value: GRAM('0.04'),
            body: transferBody({ newOwner: bob.address, forwardTonAmount: 0n,
                                 responseDestination: bob.address }) });
        const colTx = txsTo(ok, s.collection).slice(-1)[0];
        console.log(`[D3] transfer at exactly the floor: item exit=${exitOf(ok, item)} `
                  + `relay to collection=${g(colTx?.inValue ?? 0n)} (MIN_RELAY_VALUE=0.03) col exit=${colTx?.exit}`);
        expect(colTx?.exit).toBe(0);
        expect((await regView(s, nameHash)).owner!.toString()).toBe(bob.address.toString());
    }, 300000);
});

// ===========================================================================
// §F — MESSAGE ORDERING / IN-FLIGHT RACES
// ===========================================================================
describe('R13X-F · ordering and in-flight races across the two relay chains', () => {
    it('F1 · the F-12 nonce does NOT change on transfer, so a replayed OwnerSynced reverts the registry', async () => {
        const s = await freshStack();
        const alice = await s.bc.treasury('yc');
        const bob = await s.bc.treasury('yd');
        const carol = await s.bc.treasury('ye');
        const { nameHash, item } = await register(s, alice, N2, 2);
        const n0 = (await regView(s, nameHash)).nonce;

        await alice.send({ to: item, value: GRAM('0.3'),
            body: transferBody({ newOwner: bob.address, forwardTonAmount: 0n }) });
        await bob.send({ to: item, value: GRAM('0.3'),
            body: transferBody({ newOwner: carol.address, forwardTonAmount: 0n }) });
        const rv = await regView(s, nameHash);
        const iv = await itemView(s, item);
        console.log(`\n[F1] after A->B->C: registrar.owner=${rv.owner?.toString().slice(0, 12)} `
                  + `item.owner=${iv.owner?.toString().slice(0, 12)} nonce reg=${rv.nonce} item=${iv.nonce} (issued at ${n0})`);
        expect(rv.owner!.toString()).toBe(carol.address.toString());
        expect(rv.nonce).toBe(n0);
        expect(iv.nonce).toBe(n0);

        // Replay the FIRST relay exactly as the collection emitted it. Only the
        // collection may send this, so impersonate the collection — which is what
        // an out-of-order or duplicated delivery of that same message looks like.
        const stale = beginCell().storeUint(0x5ea3cc24, 32).storeUint(0, 64)
            .storeUint(nameHash, 256).storeAddress(bob.address).storeUint(n0, 32).endCell();
        const r = await s.bc.sendMessage(internal({
            from: s.collection, to: s.registrar, value: GRAM('0.2'), body: stale }));
        const rv2 = await regView(s, nameHash);
        const iv2 = await itemView(s, item);
        console.log(`     replayed OwnerSynced(owner=BOB, nonce=${n0}): registrar exit=${exitOf(r, s.registrar)}`);
        console.log(`     registrar.owner is now ${rv2.owner?.toString().slice(0, 12)} while the NFT is ${iv2.owner?.toString().slice(0, 12)}`);
        // MEASUREMENT, not necessarily a live exploit: the ONLY thing keeping this
        // out is TON's same-(src,dest) FIFO delivery, not any contract guard.
        expect(exitOf(r, s.registrar)).toBe(0);
        expect(rv2.owner!.toString()).toBe(bob.address.toString());
        expect(iv2.owner!.toString()).toBe(carol.address.toString());
        // and the heal is permissionless, so the damage is bounded
        await s.bc.treasury('yf').then(t => t.send({ to: item, value: GRAM('0.3'), body: resyncOwnerBody() }));
        expect((await regView(s, nameHash)).owner!.toString()).toBe(carol.address.toString());
    }, 300000);

    it('F2 · R13X-5-FIX: the permissionless ApplyMinter NO LONGER discards an unrelated staged SetResolver', async () => {
        const s = await freshStack();
        const stranger = await s.bc.treasury('yg');
        const newMinter = await s.bc.treasury('yh');
        const newResolver = await s.bc.treasury('yi');
        // leave bootstrap: from here every handover stages behind 48h
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: lockHandoverBody() });

        // stage a resolver migration FIRST, then a minter change
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(newResolver.address) });
        s.bc.now! += 5;
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(newMinter.address) });
        const d0 = (await s.bc.runGetMethod(s.collection, 'handover_dns', [])).stackReader;
        d0.readAddress();
        const pending0 = d0.readAddressOpt();
        console.log(`\n[F2] staged: pendingResolver=${pending0?.toString().slice(0, 12)}`);
        expect(pending0!.toString()).toBe(newResolver.address.toString());

        // 48h later ANYONE completes the minter change
        s.bc.now! += 172800 + 10;
        const r = await stranger.send({ to: s.collection, value: GRAM('0.2'), body: applyMinterBody() });
        const d1 = (await s.bc.runGetMethod(s.collection, 'handover_dns', [])).stackReader;
        const resolverNow = d1.readAddress();
        const pending1 = d1.readAddressOpt();
        const minterNow = (await s.bc.runGetMethod(s.collection, 'minter', [])).stackReader.readAddress();
        console.log(`     stranger fires ApplyMinter: exit=${exitOf(r, s.collection)} minter=${minterNow.toString().slice(0, 12)}`);
        console.log(`     pendingResolver AFTER = ${pending1 === null ? 'NULL (discarded)' : pending1.toString().slice(0, 12)}`);
        console.log(`     resolver still = ${resolverNow.toString().slice(0, 12)}`);
        expect(exitOf(r, s.collection)).toBe(0);
        expect(minterNow.toString()).toBe(newMinter.address.toString());
        // THIS TEST ORIGINALLY REPRODUCED THE FINDING. Measured before R13X-5:
        // pendingResolver AFTER = NULL (discarded) — any stranger could destroy a
        // matured, unrelated admin decision for the price of one message, because
        // R8-6's handover clear had been copied into a PERMISSIONLESS handler.
        // R8-6's property belongs to AcceptAdmin (a successor must not inherit the
        // outgoing admin's staged changes) and stays there; the copies in
        // ApplyMinter and CancelMinter are gone. Kept, inverted, as the pin.
        expect(pending1, 'R13X-5: a permissionless op must not discard staged admin state')
            .not.toBeNull();
        expect(pending1!.toString()).toBe(newResolver.address.toString());

        // the asymmetry that pointed at the bug is now gone in the right direction:
        // ApplyResolver never cleared pendingMinter, and ApplyMinter no longer
        // clears pendingResolver — neither permissionless handler touches the other
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(newResolver.address) });
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(s.registrar) });
        s.bc.now! += 172800 + 10;
        await stranger.send({ to: s.collection, value: GRAM('0.2'),
            body: beginCell().storeUint(0x61b4dd3b, 32).storeUint(0, 64).endCell() });  // ApplyResolver
        const h = (await s.bc.runGetMethod(s.collection, 'handover', [])).stackReader;
        h.readAddress(); h.readAddressOpt(); h.readNumber(); h.readAddress();
        const pendMinter = h.readAddressOpt();
        console.log(`     after ApplyResolver: pendingMinter = ${pendMinter ? pendMinter.toString().slice(0, 12) : 'NULL'} (asymmetric)`);
        expect(pendMinter, 'ApplyResolver does NOT clear pendingMinter — the rule is one-directional')
            .not.toBeNull();
    }, 300000);

    it('F3 · two renewals racing: reordered UpdateExpiry deliveries cannot shorten the item', async () => {
        const s = await freshStack();
        const alice = await s.bc.treasury('yj');
        const { nameHash, item } = await register(s, alice, N2, 2);
        const e0 = (await itemView(s, item)).expiresAt;
        // deliver the LATER term first, then the earlier one (the reordering TON
        // permits between two independent registrar->collection chains).
        // R17-8 / R18-C1: both legs are sent from the MINTER — the reordering this
        // test models is between two REGISTRAR->collection chains, and the admin
        // arm that used to stand in for them is gone (402, never reaches the item).
        // R23-5: both legs must carry the ISSUANCE the item holds, or the term
        // write is declined and neither leg reaches the extend-only guard this test
        // is about. `updateExpiryBody` defaults syncNonce to 0 (deliberately
        // conservative), so it is named explicitly here. This is also what the race
        // really looks like: a renewal is not a re-issue, so the registrar sends
        // `rec.syncNonce` and both racing chains carry the SAME nonce.
        const nonce = (await itemView(s, item)).nonce;
        const asMinter = (newExpiresAt: number) => s.bc.sendMessage(internal({
            from: s.registrar, to: s.collection, value: GRAM('0.2'), bounce: true,
            body: updateExpiryBody({ nameHash, newExpiresAt, syncNonce: nonce }) }));
        await asMinter(e0 + 2 * YEAR);
        const mid = (await itemView(s, item)).expiresAt;
        const late = await asMinter(e0 + YEAR);
        const end = (await itemView(s, item)).expiresAt;
        console.log(`\n[F3] item expiry ${e0} -> ${mid} -> ${end}; late/short write exit=${exitOf(late, item)} (414 expected)`);
        expect(exitOf(late, item)).toBe(414);
        expect(end).toBe(e0 + 2 * YEAR);
    }, 200000);

    it('F4 · a transfer racing a renewal: whichever lands first, both contracts converge', async () => {
        const s = await freshStack();
        const alice = await s.bc.treasury('yk');
        const bob = await s.bc.treasury('yl');
        const { nameHash, item } = await register(s, alice, N2, 2);
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any]))
            .stackReader.readBigNumber();
        // RenewName is PERMISSIONLESS — bob pays to renew a name he is buying,
        // in the same block as alice's transfer to him
        await alice.send({ to: item, value: GRAM('0.3'),
            body: transferBody({ newOwner: bob.address, forwardTonAmount: 0n }) });
        await bob.send({ to: s.registrar, value: price + GRAM('0.5'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        const rv = await regView(s, nameHash);
        const iv = await itemView(s, item);
        console.log(`\n[F4] transfer-then-renew: reg owner=${rv.owner?.toString().slice(0, 12)} exp=${rv.expiresAt}`);
        console.log(`                          item owner=${iv.owner?.toString().slice(0, 12)} exp=${iv.expiresAt}`);
        expect(rv.owner!.toString()).toBe(bob.address.toString());
        expect(iv.owner!.toString()).toBe(bob.address.toString());
        expect(rv.expiresAt).toBe(iv.expiresAt);

        // and the other order, on a second name
        const s2 = await freshStack();
        const a2 = await s2.bc.treasury('ym');
        const b2 = await s2.bc.treasury('yn');
        const reg2 = await register(s2, a2, N2, 2);
        await b2.send({ to: s2.registrar, value: price + GRAM('0.5'),
            body: renewV2Body({ nameHash: reg2.nameHash, numYears: 1 }) });
        await a2.send({ to: reg2.item, value: GRAM('0.3'),
            body: transferBody({ newOwner: b2.address, forwardTonAmount: 0n }) });
        const rv2 = await regView(s2, reg2.nameHash);
        const iv2 = await itemView(s2, reg2.item);
        console.log(`[F4] renew-then-transfer: reg owner=${rv2.owner?.toString().slice(0, 12)} exp=${rv2.expiresAt}`);
        console.log(`                          item owner=${iv2.owner?.toString().slice(0, 12)} exp=${iv2.expiresAt}`);
        expect(rv2.owner!.toString()).toBe(b2.address.toString());
        expect(iv2.owner!.toString()).toBe(b2.address.toString());
        expect(rv2.expiresAt).toBe(iv2.expiresAt);
    }, 300000);
});

// ===========================================================================
// §E — READ-SURFACE DIVERGENCE
// ===========================================================================
describe('R13X-E · do the four read surfaces ever disagree about one name', () => {
    it('E1 · a collection-admin pre-mint makes DNS resolve a name the registrar reports as AVAILABLE', async () => {
        const s = await freshStack();
        const mallory = await s.bc.treasury('xw');
        const nameHash = regNameHash(N2);
        const item = s.itemAddr(nameHash);
        // the collection admin mints an item for a name the registrar has never
        // heard of (the documented "seed foundation singles" path, aimed at a
        // publicly registrable 2-emoji name instead)
        const mint = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash, owner: mallory.address, expiresAt: s.bc.now! + 5 * YEAR,
                             isReserved: false, emojiCount: 2, syncNonce: 1,
                             individualContent: uriSuffixCell(N2) }) });
        expect(exitOf(mint, s.collection)).toBe(0);
        await mallory.send({ to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(mallory.address) }) });

        const rv = await regView(s, nameHash);
        const iv = await itemView(s, item);
        const hop1 = await resolveAt(s, s.collection, modelA(N2), CATEGORY_WALLET);
        const hop2 = await resolveAt(s, nextResolverOf(hop1.cell)!, Z, CATEGORY_WALLET);
        console.log(`\n[E1] registrar: isRegistered=${rv.isRegistered} isAvailable=${rv.available}`);
        console.log(`     item     : owner=${iv.owner?.toString().slice(0, 12)} records=${iv.recordCount}`);
        console.log(`     DNS      : bits=${hop2.bits} record=${hop2.cell ? 'present' : 'null'}`);
        expect(rv.isRegistered).toBe(false);
        expect(rv.available).toBe(true);
        expect(hop2.bits).toBeGreaterThan(0);
        expect(hop2.cell, 'DNS answers with a wallet for a name the registrar calls available').not.toBeNull();

        // …and the registrar will happily sell it to someone else, which then
        // overwrites the pre-mint (R7-10 authoritative). Confirm convergence.
        const bob = await s.bc.treasury('xx');
        const reg = await register(s, bob, N2, 2);
        const iv2 = await itemView(s, item);
        console.log(`     after a legitimate registration: reg exit=${reg.exit} item.owner=${iv2.owner?.toString().slice(0, 12)} `
                  + `records=${iv2.recordCount}`);
        expect(reg.exit).toBe(0);
        expect(iv2.owner!.toString()).toBe(bob.address.toString());
        expect(iv2.recordCount).toBe(0);
    }, 300000);

    it('E2 · with the LEGACY resolver wired up, one name answers two different wallets', async () => {
        const s = await freshStack();
        const alice = await s.bc.treasury('xy');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        const { nameHash, item } = await register(s, alice, N2, 2);
        const bob = await s.bc.treasury('xz');

        // alice writes DIFFERENT records in the two places
        await alice.send({ to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        await alice.send({ to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                                  record: walletRecordCell(bob.address) }) });

        const viaItem = await resolveAt(s, item, Z, CATEGORY_WALLET);
        const viaRes = await resolveAt(s, s.resolver, Buffer.concat([enc(N2), Z]), CATEGORY_WALLET);
        const rd = (c: Cell | null) => {
            if (!c) return 'null';
            const sl = c.beginParse();
            if (sl.remainingBits < 16) return 'short';
            sl.loadUint(16);
            return sl.loadAddress().toString().slice(0, 12);
        };
        console.log(`\n[E2] item  answers ${rd(viaItem.cell)} (alice=${alice.address.toString().slice(0, 12)})`);
        console.log(`     resolver answers ${rd(viaRes.cell)} (bob=${bob.address.toString().slice(0, 12)})`);
        expect(rd(viaItem.cell)).not.toBe(rd(viaRes.cell));

        // which one does the ROUTER hand an integrator? (R12: the item)
        const hop1 = await resolveAt(s, s.collection, modelA(N2), CATEGORY_WALLET);
        console.log(`     router -> ${nextResolverOf(hop1.cell)!.toString().slice(0, 12)}  `
                  + `(item=${item.toString().slice(0, 12)} resolver=${s.resolver.toString().slice(0, 12)})`);
        expect(nextResolverOf(hop1.cell)!.toString()).toBe(item.toString());
        // but collection_resolver() — the address R8-1 told integrators to publish —
        // still points somewhere else entirely
        const cr = (await s.bc.runGetMethod(s.collection, 'collection_resolver', [])).stackReader.readAddress();
        console.log(`     collection_resolver() = ${cr.toString().slice(0, 12)} (admin=${s.admin.address.toString().slice(0, 12)})`);
    }, 300000);

    it('E3 · one-name read-surface table across all four contracts, in the healthy case', async () => {
        const s = await freshStack();
        const alice = await s.bc.treasury('ya');
        const { nameHash, item } = await register(s, alice, N2, 2);
        const rv = await regView(s, nameHash);
        const iv = await itemView(s, item);
        const byIndex = (await s.bc.runGetMethod(s.collection, 'get_nft_address_by_index',
            [{ type: 'int', value: nameHash } as any])).stackReader.readAddress();
        console.log(`\n[E3] registrar : owner=${rv.owner?.toString().slice(0, 12)} exp=${rv.expiresAt} `
                  + `perm=${rv.permanent} nonce=${rv.nonce}`);
        console.log(`     item      : owner=${iv.owner?.toString().slice(0, 12)} exp=${iv.expiresAt} `
                  + `tier=${iv.tier} nonce=${iv.nonce}`);
        console.log(`     collection: get_nft_address_by_index == derived item? ${byIndex.toString() === item.toString()}`);
        expect(byIndex.toString()).toBe(item.toString());
        expect(rv.owner!.toString()).toBe(iv.owner!.toString());
        expect(rv.expiresAt).toBe(iv.expiresAt);
        expect(rv.nonce).toBe(iv.nonce);
    }, 200000);
});

// ===========================================================================
// §G — BOUNDARY ALIGNMENT AND ROUTER HONESTY
// ===========================================================================
describe('R13X-G · the grace boundary and what the router says about names it has never seen', () => {
    it('G1 · the registrar and the item flip at the SAME second (F-10), measured either side', async () => {
        const s = await freshStack();
        const alice = await s.bc.treasury('yr');
        const { nameHash, item } = await register(s, alice, N2, 2);
        const E = (await regView(s, nameHash)).expiresAt;
        const rows: string[] = [];
        for (const d of [-2, -1, 0, 1]) {
            s.bc.now = E + GRACE + d;
            const rv = await regView(s, nameHash);
            const iv = await itemView(s, item);
            const dns = await resolveAt(s, item, Z, CATEGORY_WALLET);
            rows.push(`   now=expiresAt+GRACE${d >= 0 ? '+' : ''}${d}  registrar.isAvailable=${rv.available} `
                    + `item.withinGrace=${iv.withinGrace} item.dnsresolve.bits=${dns.bits}`);
            // the two contracts must agree, at every second
            expect(rv.available, `registrar/item disagree at offset ${d}`).toBe(!iv.withinGrace);
            expect(dns.bits > 0).toBe(iv.withinGrace);
        }
        console.log('\n[G1] grace boundary:\n' + rows.join('\n'));
    }, 200000);

    it('G2 · the router answers dns_next_resolver for labels that were NEVER registered', async () => {
        const s = await freshStack();
        for (const label of ['🍔🍟', 'notanemoji', 'x']) {
            const hop = await resolveAt(s, s.collection, modelA(label), CATEGORY_WALLET);
            const next = nextResolverOf(hop.cell);
            const derived = s.itemAddr(regNameHash(label));
            const acct = await s.bc.getContract(next!);
            console.log(`[G2] "${label}" -> bits=${hop.bits} next=${next?.toString().slice(0, 12)} `
                      + `matchesDerived=${next?.toString() === derived.toString()} accountState=${acct.accountState?.type ?? 'uninit'}`);
            expect(hop.bits).toBeGreaterThan(0);
            expect(next!.toString()).toBe(derived.toString());
        }
    }, 200000);

    // R31-1 turned the item's 353-bit SetRecord guard from `assert … throw 418`
    // into `rejectAndRefund(…, 418); return;`. The refusal and its code are
    // unchanged; only the carrier moved, out of the compute exit and into the
    // RejectedRefund body. So this reads with `exitOrRefusal`, which answers the
    // mechanism-independent question. Measured before R31: the 354-bit row was
    // compute exit 418 with the 0.3 GRAM kept; it is now compute exit 0, refusal
    // 418, and the attachment comes back.
    //
    // AND THE REFUSAL-AWARE READ CORRECTED THIS TEST'S OWN CLAIM. The title said
    // "only SetRecord asserts its length" and pinned `exitOf == 0` for the
    // ResyncOwner and AskStaticData rows. Both of those arms have had a
    // body-length guard since R21-2/R26-6 (emoji_nft_item.tolk:1603 and :1885),
    // and both answer 468 with the value returned — but `exitOf` reads 0 through
    // a `rejectAndRefund`, so the spec recorded them as ACCEPTED. That was wrong
    // before R31 and it is wrong now; it is fixed here rather than preserved.
    // Every user-facing arm probed below checks its body length.
    it('G3 · user-facing item ops with trailing junk: every arm checks its length', async () => {
        const s = await freshStack();
        const alice = await s.bc.treasury('ys');
        const { item } = await register(s, alice, N2, 2);
        const probes: { name: string; body: Cell; expect: number }[] = [
            // 608 bits where AskTransfer/ResyncOwner declares 96 -> R21-2's guard
            { name: 'ResyncOwner + 512 junk bits', expect: 468,
              body: beginCell().storeUint(0x7e5a9c01, 32).storeUint(0, 64)
                        .storeUint(0n, 256).storeUint(0n, 256).endCell() },
            { name: 'AskStaticData + 256 junk bits', expect: 468,
              body: beginCell().storeUint(0x2fcb26a2, 32).storeUint(0, 64).storeUint(0n, 256).endCell() },
            { name: 'SetRecord at 353 bits (canonical)', expect: 0,
              body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) },
            { name: 'SetRecord + 1 junk bit (354)', expect: 418,
              body: beginCell().storeUint(0x7e5a9c02, 32).storeUint(0, 64)
                        .storeUint(CATEGORY_WALLET, 256).storeBit(true)
                        .storeRef(walletRecordCell(alice.address)).storeBit(false).endCell() },
            { name: 'SetRecord with 353 bits but 4 REFS', expect: 0,
              body: beginCell().storeUint(0x7e5a9c02, 32).storeUint(0, 64)
                        .storeUint(CATEGORY_WALLET + 1n, 256).storeBit(true)
                        .storeRef(walletRecordCell(alice.address))
                        .storeRef(beginCell().endCell()).storeRef(beginCell().endCell())
                        .storeRef(beginCell().endCell()).endCell() },
        ];
        const got: { name: string; exit: number | undefined; refusal: number | undefined }[] = [];
        for (const p of probes) {
            const r = await alice.send({ to: item, value: GRAM('0.3'), body: p.body });
            got.push({ name: p.name, exit: exitOf(r, item), refusal: exitOrRefusal(r, item) });
        }
        for (const [i, g] of got.entries()) {
            console.log(`[G3] ${g.name.padEnd(36)} refusal=${g.refusal} `
                      + `(compute exit ${g.exit}, expected ${probes[i].expect})`);
        }
        console.log(`[G3] item recordCount after the probes = ${(await itemView(s, item)).recordCount}`);
        for (const [i, g] of got.entries()) expect(g.refusal, g.name).toBe(probes[i].expect);
    }, 200000);
});
