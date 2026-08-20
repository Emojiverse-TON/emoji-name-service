// R19 — INTEGRATION-READINESS CONFORMANCE RIG.
//
// Not a security audit. The question every spec under this directory answers is:
// "would a wallet / indexer / marketplace / explorer that was written against the
// published standard, and never against THIS contract, get a correct answer?"
//
// Everything is driven against the built BOCs in build/. Nothing here patches,
// stubs or re-implements a contract.
//
// Build under test (npm run build, 2026-08-11; R20 hashes — the R19 findings
// these specs pin were fixed in R20 and the specs inverted in place):
//   registrar  77F77980D192B6B0
//   collection FAFF3635BB85F94E
//   item       9E9F0B3791770749
//   resolver   80F5745235B51CAD
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, beginCell, Cell, Slice, contractAddress, toNano } from '@ton/core';
import { createHash } from 'crypto';
import {
    deployStack, Stack, GRAM, YEAR, GRACE, registerOps, attest, sigUntil,
    ITEM_CODE, REG_CODE, COL_CODE, RES_CODE, exitOrRefusal,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody, adoptItemBody,
    makePermanentBody, regNameHash, uriSuffixCell, renewV2Body, adminMintBody, ATT_PURPOSE,
    ADOPT_ITEM_MIN_VALUE,
} from '../../../wrappers/EmojiRegistrarV4';
import {
    transferBody, itemAddress, itemInitStateCell, mintBody, itemSetRecordBody,
    getStaticDataBody, getRoyaltyParamsBody, resyncOwnerBody, offchainContentCell,
    uriPrefixCell, collectionStorageCell, announceMinterBody } from '../../../wrappers/EmojiNft';

export { GRAM, YEAR, GRACE, ITEM_CODE, REG_CODE, COL_CODE, RES_CODE, itemAddress, exitOrRefusal };
export { transferBody, itemSetRecordBody, getStaticDataBody, getRoyaltyParamsBody };

export const sha256hex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
export const catOf = (s: string) => BigInt('0x' + sha256hex(s));

/** sha256("wallet") — the category every wallet reads. */
export const CAT_WALLET = catOf('wallet');
export const CAT_SITE = catOf('site');
export const CAT_NEXT_RESOLVER = catOf('dns_next_resolver');

// ---------------------------------------------------------------- TVM stack

/** tongo's names for the TVM stack sum-type, so the gate can be asserted verbatim. */
export function stackKinds(stack: any[]): string[] {
    return stack.map((e: any) => {
        switch (e.type) {
            case 'int': return 'VmStkTinyInt';
            case 'null': return 'VmStkNull';
            case 'cell': return 'VmStkCell';
            case 'slice': return 'VmStkSlice';
            case 'builder': return 'VmStkBuilder';
            case 'tuple': return 'VmStkTuple';
            case 'nan': return 'VmStkNaN';
            default: return `VmStk?(${e.type})`;
        }
    });
}

/** tongo abi/get_methods.go DecodeGetNftDataResult stack-shape gate. */
export const TONGO_NFT_ITEM = ['VmStkTinyInt', 'VmStkTinyInt', 'VmStkSlice', 'VmStkSlice', 'VmStkCell'];
/** tongo DecodeGetCollectionDataResult. */
export const TONGO_NFT_COLLECTION = ['VmStkTinyInt', 'VmStkCell', 'VmStkSlice'];
/** tongo DecodeRoyaltyParamsResult. */
export const TONGO_ROYALTY = ['VmStkTinyInt', 'VmStkTinyInt', 'VmStkSlice'];

export interface GetOut { ok: boolean; exit?: number; stack?: any[]; kinds?: string[]; error?: string }

export async function get(bc: Blockchain, addr: Address, method: string, args: any[] = []): Promise<GetOut> {
    try {
        const r = await bc.runGetMethod(addr, method, args as any);
        if (r.exitCode !== 0 && r.exitCode !== 1) {
            return { ok: false, exit: r.exitCode, error: `exit ${r.exitCode}` };
        }
        return { ok: true, exit: r.exitCode, stack: r.stack as any[], kinds: stackKinds(r.stack as any[]) };
    } catch (e: any) {
        return { ok: false, error: `runGetMethod threw: ${e.message}` };
    }
}

/** addr_none is b{00}: two zero bits, no refs. */
export function isAddrNone(c: Cell | undefined): boolean {
    if (!c) return false;
    const s = c.beginParse();
    return s.remainingBits === 2 && s.remainingRefs === 0 && s.preloadUint(2) === 0;
}

// ------------------------------------------------------- dnsresolve harness

export async function dnsresolve(bc: Blockchain, at: Address, query: Buffer, category: bigint) {
    const sliceCell = beginCell().storeBuffer(query).endCell();
    try {
        const r = await bc.runGetMethod(at, 'dnsresolve',
            [{ type: 'slice', cell: sliceCell } as any, { type: 'int', value: category } as any]);
        if (r.exitCode !== 0 && r.exitCode !== 1) return { exit: r.exitCode, bits: -1, kind: 'exit', cell: undefined };
        const kinds = stackKinds(r.stack as any[]);
        return {
            exit: 0,
            bits: Number((r.stack[0] as any).value),
            kind: kinds[1],
            cell: (r.stack[1] as any).cell as Cell | undefined,
        };
    } catch (e: any) { return { exit: -1, bits: -1, kind: `threw: ${e.message}`, cell: undefined }; }
}

/**
 * tongo contract/dns/dns.go Resolve(), transcribed. The point of this function
 * is the 500: an empty-cell full match escapes ErrNotResolved and surfaces as an
 * HTTP 500 from tonapi rather than a 404.
 */
export function tongoVerdict(bits: number, kind: string, cell: Cell | undefined, queryBytes: number):
    { http: 404 | 500 | 200 | 0; why: string } {
    if (bits < 0) return { http: 0, why: 'get-method failed -> ErrNotResolved' };
    if (bits === 0 && kind === 'VmStkNull') return { http: 404, why: 'dns.go:89 ErrNotResolved' };
    if (kind === 'VmStkNull') return { http: 404, why: 'dns.go:92-95 Unmarshal(null) wrapped ErrNotResolved' };
    if (bits % 8 !== 0) return { http: 404, why: 'dns.go:96 invalid qty of resolved bits' };
    if (bits === 0) return { http: 404, why: 'dns.go:99 ErrNotResolved' };
    if (bits / 8 > queryBytes) return { http: 500, why: 'dns.go:127 dom[bits/8:] -> Go slice out of range PANIC' };
    if (bits / 8 === queryBytes) {
        const s = cell!.beginParse();
        if (s.remainingBits === 0 && s.remainingRefs === 0) {
            return { http: 500, why: 'dns.go:104-106 RAW "not enough bits" — NOT wrapped' };
        }
        return { http: 200, why: 'dns.go:102-118 DNSRecordSet decoded' };
    }
    return { http: 200, why: 'dns.go:119+ next-resolver branch, continues walk' };
}

/** TEP-81 internal representation: "a.b" -> "b\0a\0". */
export function internalName(dotted: string): Buffer {
    return Buffer.from(dotted.split('.').reverse().join('\0') + '\0', 'utf8');
}

// ------------------------------------------------------------- the 9 states

export interface ItemState {
    /** short label used in the matrix */
    id: string;
    name: string;
    hash: bigint;
    addr: Address;
    /** true when the account has code deployed */
    deployed: boolean;
    owner: Address | null;   // what the harness believes the owner is
    note: string;
}

export interface C19 {
    bc: Blockchain;
    s: Stack & { admin: SandboxContract<TreasuryContract> };
    admin: SandboxContract<TreasuryContract>;
    alice: SandboxContract<TreasuryContract>;
    bob: SandboxContract<TreasuryContract>;
    stranger: SandboxContract<TreasuryContract>;
    states: Record<string, ItemState>;
    order: string[];
}

const NAMES: Record<string, { name: string; count: number }> = {
    minted:    { name: '🚀🌙', count: 2 },
    transferred: { name: '🎯🎨', count: 2 },
    adopted:   { name: '🔥💎', count: 2 },
    shell:     { name: '🐳🦄', count: 2 },
    reserved:  { name: '👑', count: 1 },
    permanent: { name: '💫', count: 1 },
    expired:   { name: '🌊🏝️', count: 2 },
    ingrace:   { name: '🎵🎸', count: 2 },
    lapsed:    { name: '🍕🍔', count: 2 },
};

export async function register(s: any, name: string, count: number,
                               buyer: SandboxContract<TreasuryContract>, years = 1, salt = 0x1911n) {
    const h = regNameHash(name), content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
    s.bc.now! += 120;
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
        [{ type: 'int', value: BigInt(count) } as any, { type: 'int', value: BigInt(years) } as any]))
        .stackReader.readBigNumber();
    const ops = await registerOps(s.bc, s.registrar, name);
    const r = await buyer.send({
        to: s.registrar, value: price + ops + GRAM('1'),
        body: revealBody({
            nameHash: h, salt, emojiCount: count, numYears: years, newOwner: buyer.address, name, content,
            signature: attest(h, count, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address),
        }),
    });
    return { h, r, item: s.itemAddr(h) };
}

/**
 * Build the nine item states the brief names, all in ONE chain so a single
 * `bc.now` advance produces the expiry states without re-deploying anything.
 *
 * Clock plan (bc.now starts 1_800_000_000):
 *   t0            register everything with 1-year terms except `permanent`
 *   t0 + YEAR + 1 `expired`  is 1s past its term  (in grace, day 0)
 *                 `ingrace`  is deep in grace     — advanced separately
 *                 `lapsed`   is past expiry+GRACE — registered with a term that
 *                            already ended by then
 * `minted` / `transferred` / `adopted` / `reserved` / `permanent` are all renewed
 * or permanent so they stay live at the final clock.
 */
export async function build19(): Promise<C19> {
    const s = await deployStack({ withResolver: false });
    const bc = s.bc;
    const admin = s.admin;
    const alice = await bc.treasury('alice19');
    const bob = await bc.treasury('bob19');
    const stranger = await bc.treasury('stranger19');

    const states: Record<string, ItemState> = {};
    const mk = (id: string, name: string, addr: Address, deployed: boolean, owner: Address | null, note: string) =>
        (states[id] = { id, name, hash: regNameHash(name), addr, deployed, owner, note });

    // 0 --- THE ORPHAN, BOUGHT BEFORE THE COLLECTION IS WIRED.
    //
    // This must happen FIRST. `SetNftCollection` asserts
    // `nftCollection == null || totalNames == 0`, so the wiring cannot be undone
    // once any name exists — the only way to reach R17-1's state on a real chain
    // is to sell a name before the wiring lands, which is exactly what this does.
    // The Reveal succeeds and is PAID FOR; no mint is emitted at all.
    {
        const { name, count } = NAMES.adopted;
        await register(s, name, count, alice, 5, 0x3n);
    }
    await admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    {
        const { name } = NAMES.adopted;
        const h = regNameHash(name);
        // R25-4 raised the AdoptItem floor from 0.1 to `MINT_VALUE_FUNDED +
        // PUSH_TERM_GAS` (0.52), so the flat 0.3 this line used to send is now
        // refused with 406 and the "adopted" state is never built.
        await stranger.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'),
                              body: adoptItemBody(h) });
        mk('adopted', name, s.itemAddr(h), true, alice.address,
           'sold before SetNftCollection -> permissionless AdoptItem repair');
    }

    // 1 --- freshly minted, held by alice. MAX_YEARS is 5; the live states are
    //       renewed after the clock move so they stay live at the final `now`.
    {
        const { name, count } = NAMES.minted;
        const { h } = await register(s, name, count, alice, 5, 0x1n);
        mk('minted', name, s.itemAddr(h), true, alice.address, 'register -> mint, 5y term');
    }
    // 2 --- transferred alice -> bob via a conformant TEP-62 transfer
    {
        const { name, count } = NAMES.transferred;
        const { h } = await register(s, name, count, alice, 5, 0x2n);
        await alice.send({
            to: s.itemAddr(h), value: GRAM('0.5'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address,
                                 forwardTonAmount: GRAM('0.05'),
                                 forwardPayload: beginCell().storeUint(0, 1).endCell() }),
        });
        mk('transferred', name, s.itemAddr(h), true, bob.address, 'TEP-62 transfer alice->bob');
    }
    // 4 --- unminted 0.06 GRAM shell deployed by a stranger at the derived address
    {
        const { name } = NAMES.shell;
        const h = regNameHash(name);
        const addr = s.itemAddr(h);
        await bc.sendMessage(internal({
            from: stranger.address, to: addr, value: GRAM('0.06'), body: beginCell().endCell(),
            stateInit: { code: ITEM_CODE(), data: itemInitStateCell(h, s.collection) },
        }));
        mk('shell', name, addr, true, null, 'stranger-deployed 0.06 GRAM shell, owner==null');
    }
    // 5 --- reserved foundation single: admin Mint straight at the collection
    {
        const { name } = NAMES.reserved;
        const h = regNameHash(name);
        await admin.send({
            to: s.collection, value: GRAM('0.5'),
            body: mintBody({ nameHash: h, owner: admin.address, expiresAt: 0, isReserved: true,
                             emojiCount: 1, syncNonce: 0, individualContent: uriSuffixCell(name) }),
        });
        mk('reserved', name, s.itemAddr(h), true, admin.address, 'admin Mint, isReserved, expiresAt 0');
    }
    // 6 --- permanent single. Singles are auction/AdminMint-only (ERR_SINGLE_LOCKED
    //       427 on Reveal), so this is the AdminMint path with numYears 0, which
    //       is the registrar's own "permanent" expiry (PERMANENT_EXPIRY 0xFFFFFFFF).
    {
        const { name } = NAMES.permanent;
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        await admin.send({
            to: s.registrar, value: GRAM('3'),
            body: adminMintBody({
                nameHash: h, emojiCount: 1, numYears: 0, owner: alice.address, name, content,
                signature: attest(h, 1, content, s.signer.secretKey, sigUntil(bc), s.registrar,
                                  admin.address, 0n, ATT_PURPOSE.adminMint),
            }),
        });
        mk('permanent', name, s.itemAddr(h), true, alice.address, 'AdminMint numYears 0 -> 0xFFFFFFFF');
    }
    // 7/8/9 --- the three clock states, all 1-year terms bought now
    // 7/8/9 --- the three clock states. Terms are whole years (MAX_YEARS 5, no
    // sub-year granularity), so the three positions relative to ONE final clock
    // are produced by BUYING at three different instants rather than by renewing:
    //
    //   lapsed  bought at t          -> expiry t + YEAR
    //   ingrace bought at t + GRACE/2
    //   expired bought at t + GRACE - 3600
    //   final now = (t + YEAR) + GRACE + 10
    //     lapsed  : GRACE+10 past term      -> isWithinGrace() FALSE
    //     ingrace : GRACE/2 + 10 past term  -> TRUE, 45 days into grace
    //     expired : 3610 past term          -> TRUE, grace hour 1
    const expiryOf = async (h: bigint) =>
        Number((await bc.runGetMethod(s.registrar, 'expiryOf', [{ type: 'int', value: h } as any]))
            .stackReader.readBigNumber());

    {
        const { name, count } = NAMES.lapsed;
        const { h } = await register(s, name, count, alice, 1, 0x701n);
        mk('lapsed', name, s.itemAddr(h), true, alice.address, '1y term, clock past expiry+GRACE');
    }
    const expLapsed = await expiryOf(states.lapsed.hash);
    const target = expLapsed + GRACE + 10;

    bc.now = target - GRACE / 2 - YEAR - 10;
    {
        const { name, count } = NAMES.ingrace;
        const { h } = await register(s, name, count, alice, 1, 0x702n);
        mk('ingrace', name, s.itemAddr(h), true, alice.address, '1y term, ~45 days into grace');
    }
    bc.now = target - 3600 - YEAR;
    {
        const { name, count } = NAMES.expired;
        const { h } = await register(s, name, count, alice, 1, 0x703n);
        mk('expired', name, s.itemAddr(h), true, alice.address, '1y term, 1h past expiry (grace hour 1)');
    }

    bc.now = target;

    const order = ['minted', 'transferred', 'adopted', 'shell', 'reserved', 'permanent',
                   'expired', 'ingrace', 'lapsed'];
    return { bc, s, admin, alice, bob, stranger, states, order };
}

export const short = (a: Address | null | undefined) =>
    a ? a.toString().slice(0, 6) + '…' + a.toString().slice(-4) : 'null';
export const g = (n: bigint) => (Number(n) / 1e9).toFixed(6);

/** Print a fixed-width matrix row. */
export function row(cells: (string | number)[], widths: number[]) {
    return cells.map((c, i) => String(c).padEnd(widths[i])).join(' | ');
}
