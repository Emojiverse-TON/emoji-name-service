// Wrappers for resolver v2 + mock registrar (ownership-sync chain).

import { Address, beginCell, Cell, contractAddress, StateInit } from '@ton/core';
import { createHash } from 'crypto';

export const ResolverOp = {
    syncNameOwner: 0xb2033a58,
    deleteName: 0xc3144b69,
    setRecord: 0xd4255c7a,
    changeAdmin: 0x94e81068,
    setRegistrar: 0xe5366d8b,
} as const;

export const RegistrarOp = {
    registerStub: 0xf0011234,
} as const;

export const ResolverErr = {
    notAdmin: 401,
    notRegistrar: 402,
    notNameOwner: 403,
    nameUnknown: 404,
} as const;

/** TEP-81 category id = sha256 of the category name's UTF-8 bytes. */
export function catId(name: string): bigint {
    return BigInt('0x' + createHash('sha256').update(Buffer.from(name, 'utf-8')).digest('hex'));
}

/** sha256("wallet") — the category a send-to address lives under. */
export const CATEGORY_WALLET = catId('wallet');

// ---- resolver v2 ----

export interface ResolverConfig {
    admin: Address;
    registrar: Address;
}

export function resolverStorageCell(c: ResolverConfig): Cell {
    // R7-11: ResolverStorage { admin, registrar, handover (ref), names (dict) }
    // ResolverHandover { pendingAdmin, pendingAdminAt, pendingRegistrar, pendingRegistrarAt }
    const handover = beginCell()
        .storeBit(false)         // handoverLocked = false (bootstrap open)
        .storeAddress(null)      // pendingAdmin = none
        .storeUint(0, 32)        // pendingAdminAt
        .storeAddress(null)      // pendingRegistrar = none
        .storeUint(0, 32)        // pendingRegistrarAt
        .endCell();
    return beginCell()
        .storeAddress(c.admin)
        .storeAddress(c.registrar)
        .storeRef(handover)
        .storeBit(false)         // names: empty dict
        .endCell();
}

export function resolverStateInit(code: Cell, c: ResolverConfig): StateInit {
    return { code, data: resolverStorageCell(c) };
}

export function resolverAddress(code: Cell, c: ResolverConfig): Address {
    return contractAddress(0, resolverStateInit(code, c));
}

/** F-6: term-only push; records survive. */
export function updateNameExpiryBody(p: { queryId?: bigint; labelHash: bigint; newExpiresAt: number }): Cell {
    return beginCell()
        .storeUint(0x9f81b3d2, 32)
        .storeUint(p.queryId ?? 0n, 64)
        .storeUint(p.labelHash, 256)
        .storeUint(p.newExpiresAt, 32)
        .endCell();
}

export function syncNameOwnerBody(p: { queryId?: bigint; labelHash: bigint; newOwner: Address; expiresAt?: number }): Cell {
    return beginCell()
        .storeUint(ResolverOp.syncNameOwner, 32)
        .storeUint(p.queryId ?? 0n, 64)
        .storeUint(p.labelHash, 256)
        .storeAddress(p.newOwner)
        .storeUint(p.expiresAt ?? 0, 32)   // F-6
        .endCell();
}

/**
 * @deprecated R12 — records live in each name's own NFT item now.
 *
 * This writes to the LEGACY shared resolver, which is no longer in the resolution
 * path: `dnsresolve` on the collection routes to the item, so a record written
 * here is never read. Worse, if the legacy resolver is still wired the holder can
 * put a DIFFERENT address here from the one in their item, and anything still
 * pointed at the resolver reads it — a split brain.
 *
 * Use `itemSetRecordBody` from `wrappers/EmojiNft.ts`, aimed at
 * `itemAddress(itemCode, nameHash, collection)`.
 *
 * Kept only for legacy-resolver characterisation tests.
 */
export function setRecordBody(p: {
    queryId?: bigint;
    labelHash: bigint;
    category: bigint;
    record: Cell | null;
}): Cell {
    const b = beginCell()
        .storeUint(ResolverOp.setRecord, 32)
        .storeUint(p.queryId ?? 0n, 64)
        .storeUint(p.labelHash, 256)
        .storeUint(p.category, 256);
    if (p.record) b.storeBit(true).storeRef(p.record);
    else b.storeBit(false);
    return b.endCell();
}

/**
 * R7-11. ChangeAdmin and SetRegistrar now STAGE behind a fixed 48-hour timelock.
 *
 *   ChangeAdmin(next)   -> wait 48h -> AcceptAdmin()     sent BY `next` itself
 *   SetRegistrar(next)  -> wait 48h -> ApplyRegistrar()  sent by anyone
 *
 * `registrar` is the resolver's only trust anchor — whoever holds that slot can
 * rebind any name to any owner and wipe the real holder's records — so the delay
 * and the public `handover()` getter are the warning window.
 */
export function resolverAcceptAdminBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(0x94e81069, 32).storeUint(queryId, 64).endCell();
}
export function resolverCancelAdminBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(0x94e8106a, 32).storeUint(queryId, 64).endCell();
}
export function applyRegistrarBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(0xe5366d8c, 32).storeUint(queryId, 64).endCell();
}
export function cancelRegistrarBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(0xe5366d8d, 32).storeUint(queryId, 64).endCell();
}
/** ONE-WAY. Pull this once deploy-time wiring is verified. */
export function resolverLockHandoverBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(0xe5366d8e, 32).storeUint(queryId, 64).endCell();
}
export const RESOLVER_HANDOVER_TIMELOCK = 172800;   // 48h, fixed in the contract

/** `DeleteName` — the resolver's only op with NO code path that emits it.
 *
 *  The registrar never sends 0xc3144b69: `RemoveResolver` just drops the address
 *  from its set and lapsed-name wipes go through `SyncNameOwner`. So this is a
 *  live `names.delete()` behind an `ERR_NOT_REGISTRAR` check that nothing in the
 *  current system can reach — and it stays that way unless a FUTURE registrar is
 *  installed via the (now timelocked) `SetRegistrar`, at which point it becomes
 *  the teardown primitive O-6 currently lacks.
 *
 *  A builder exists so the guard is characterised rather than merely unreachable.
 *  Unreachable-and-untested code in a contract with no SETCODE is a liability;
 *  unreachable-and-tested is a documented spare part. */
export function deleteNameBody(labelHash: bigint, queryId: bigint = 0n): Cell {
    return beginCell()
        .storeUint(ResolverOp.deleteName, 32)
        .storeUint(queryId, 64)
        .storeUint(labelHash, 256)
        .endCell();
}

/** The resolver's ChangeAdmin. It existed as an opcode from the beginning but
 *  had no builder here, which is why nothing exercised it until R7Handover. */
export function resolverChangeAdminBody(newAdmin: Address, queryId: bigint = 0n): Cell {
    return beginCell()
        .storeUint(ResolverOp.changeAdmin, 32)
        .storeUint(queryId, 64)
        .storeAddress(newAdmin)
        .endCell();
}

export function setResolverRegistrarBody(newRegistrar: Address, queryId: bigint = 0n): Cell {
    return beginCell()
        .storeUint(ResolverOp.setRegistrar, 32)
        .storeUint(queryId, 64)
        .storeAddress(newRegistrar)
        .endCell();
}

// dns_smc_address#9fd3 smc_addr:MsgAddressInt flags:uint8 — the TEP-81 wallet record
export function walletRecordCell(wallet: Address): Cell {
    return beginCell().storeUint(0x9fd3, 16).storeAddress(wallet).storeUint(0, 8).endCell();
}

export function parseWalletRecord(record: Cell): Address {
    const s = record.beginParse();
    const tag = s.loadUint(16);
    if (tag !== 0x9fd3) throw new Error('not a dns_smc_address record');
    return s.loadAddress();
}

// subdomain as delivered by dns_next_resolver delegation: label utf8 bytes + \0
export function subdomainCell(label: string): Cell {
    return beginCell().storeBuffer(Buffer.from(label, 'utf-8')).storeUint(0, 8).endCell();
}

// ---- mock registrar ----

export interface MockRegistrarConfig {
    admin: Address;
    collection: Address;
    resolver: Address;
}

export function mockRegistrarStorageCell(c: MockRegistrarConfig): Cell {
    return beginCell()
        .storeAddress(c.admin)
        .storeAddress(c.collection)
        .storeAddress(c.resolver)
        .endCell();
}

export function mockRegistrarStateInit(code: Cell, c: MockRegistrarConfig): StateInit {
    return { code, data: mockRegistrarStorageCell(c) };
}

export function mockRegistrarAddress(code: Cell, c: MockRegistrarConfig): Address {
    return contractAddress(0, mockRegistrarStateInit(code, c));
}

export function registerStubBody(p: {
    queryId?: bigint;
    nameHash: bigint;
    owner: Address;
    expiresAt: number;
    isReserved?: boolean;
    individualContent: Cell;
}): Cell {
    return beginCell()
        .storeUint(RegistrarOp.registerStub, 32)
        .storeUint(p.queryId ?? 0n, 64)
        .storeUint(p.nameHash, 256)
        .storeAddress(p.owner)
        .storeUint(p.expiresAt, 32)
        .storeBit(p.isReserved ?? false)
        .storeRef(p.individualContent)
        .endCell();
}

// client-side primary-name forward-verify round-trip (the reverse contract's
// spoof-proofing): a claimed primary name is valid only if the forward wallet
// record for that label resolves to the claiming address.
export function verifyPrimaryName(forwardRecord: Cell | null, claimant: Address): boolean {
    if (!forwardRecord) return false;
    try {
        return parseWalletRecord(forwardRecord).equals(claimant);
    } catch {
        return false;
    }
}

// ---------------------------------------------------------------------------
// TEP-81 RECORD CATEGORY CONVENTIONS
//
// The resolver stores an OPEN map of `uint256 category -> record cell`. There is
// no whitelist, so new integrations never require a contract change — they are
// simply a new agreed category. These are the conventions this project commits
// to; future partners (Telegram surfaces, TON wallets, indexers) can rely on
// them, and anything not listed here can still be added ad hoc.
//
// Standard TON DNS categories (interoperable with existing wallets today):
//   wallet          — the address a name resolves to for sends  [LIVE]
//   dns_next_resolver — delegation to a child resolver
//   site / storage  — ADNL site / TON Storage bag id
//
// Project-defined categories (reserved for future integrations):
//   telegram        — binding to a Telegram identity (the Fragment-analogue:
//                     "which account does this emoji name represent"). Reserved
//                     now so the convention is stable if/when a Telegram or
//                     wallet partnership materialises.
//   profile         — off-chain profile/metadata pointer for the mini-app
//   avatar          — image pointer (distinct from TEP-64 NFT content)
// ---------------------------------------------------------------------------

export const CATEGORY = {
    wallet: CATEGORY_WALLET,
    dnsNextResolver: catId('dns_next_resolver'),
    site: catId('site'),
    storage: catId('storage'),
    // project-defined, reserved for future integrations
    telegram: catId('telegram'),
    profile: catId('profile'),
    avatar: catId('avatar'),
} as const;

/** Build a record cell holding an arbitrary UTF-8 string (e.g. a Telegram id). */
export function textRecordCell(value: string): Cell {
    return beginCell().storeUint(0, 8).storeBuffer(Buffer.from(value, 'utf-8')).endCell();
}
