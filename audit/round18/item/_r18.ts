// R18 — evidence rig for the nine item fixes (I1..I9).
//
// Drives contracts/emoji_nft_item.tolk AS BUILT. Nothing here patches, stubs or
// reimplements the contract; every number printed by these specs comes out of
// `build/emoji_nft_item.boc.b64`.
//
// Two reader flavours, because the whole tonapi half of this round is about the
// difference between them:
//
//   STRICT  — the stack read exactly as TEP-62's signature says and as
//             tonkeeper/tongo's generated decoder enforces it: owner_address is
//             a SLICE, individual_content is a CELL. `readAddress()` /
//             `readCell()` throw on a TVM null, which is what tongo's
//             `DecodeGetNftDataResult` stack-shape precheck does one step
//             earlier (abi/get_methods.go:4802).
//   LENIENT — readAddressOpt()/readCellOpt(), i.e. a reader already burned by
//             the reference nft-item.fc returning null() on an uninit item.
//
// Before the fix the two disagreed on an unminted item and STRICT was the one
// that mattered; after it they must agree everywhere.
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, beginCell, Cell, contractAddress } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import {
    deployStack, Stack, GRAM, YEAR, GRACE, regNameHash, uriSuffixCell, attest, sigUntil,
    registerOps, exitOrRefusal, ITEM_CODE, REG_CODE, COL_CODE,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody, registrarV2StorageCell,
    DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE, setAttestationClock,
} from '../../../wrappers/EmojiRegistrarV4';
import {
    transferBody, itemAddress, collectionStorageCell, offchainContentCell, uriPrefixCell, announceMinterBody } from '../../../wrappers/EmojiNft';

export { GRAM, YEAR, GRACE, ITEM_CODE, itemAddress, exitOrRefusal };

/** sha256("wallet"), the TEP-81 category every wallet reads. */
export const CATEGORY_WALLET =
    0xe8d44050873dba865aa7c170ab4cce64d90839a34dcfd6cf71d14e0205443b1bn;

// A plain shape rather than a discriminated union: this repo compiles with
// `strict: false`, under which TS will not narrow `{ok:true}|{ok:false}` in a
// ternary, and an audit rig should not need a type-system argument to print.
export interface Outcome<T> { ok: boolean; value?: T; error?: string }

export async function callGet(bc: Blockchain, addr: Address, method: string,
                              args: any[] = []): Promise<Outcome<any>> {
    try {
        const r = await bc.runGetMethod(addr, method, args as any);
        if (r.exitCode !== 0 && r.exitCode !== 1) {
            return { ok: false, error: `get-method exit ${r.exitCode}` };
        }
        return { ok: true, value: r };
    } catch (e: any) {
        return { ok: false, error: `runGetMethod threw: ${e.message}` };
    }
}

export interface NftData {
    init: boolean; index: bigint; collection: Address | null;
    owner: Address | null; content: Cell | null;
}

/** The GetGems / tongo line. Throws on a TVM null in slot 3 or 4. */
export async function readNftDataStrict(bc: Blockchain, a: Address): Promise<Outcome<NftData>> {
    const r = await callGet(bc, a, 'get_nft_data');
    if (!r.ok) return { ok: false, error: r.error };
    const s = r.value!.stackReader;
    try {
        const init = s.readBoolean();
        const index = s.readBigNumber();
        const collection = s.readAddress();
        const owner = s.readAddress();      // <- readAddress(), not readAddressOpt()
        const content = s.readCell();       // <- readCell(),    not readCellOpt()
        return { ok: true, value: { init, index, collection, owner, content } };
    } catch (e: any) {
        return { ok: false, error: `stack decode threw: ${e.message}` };
    }
}

export async function readNftDataLenient(bc: Blockchain, a: Address): Promise<Outcome<NftData>> {
    const r = await callGet(bc, a, 'get_nft_data');
    if (!r.ok) return { ok: false, error: r.error };
    const s = r.value!.stackReader;
    try {
        return { ok: true, value: {
            init: s.readBoolean(), index: s.readBigNumber(),
            collection: s.readAddressOpt(), owner: s.readAddressOpt(), content: s.readCellOpt(),
        } };
    } catch (e: any) { return { ok: false, error: `stack decode threw: ${e.message}` }; }
}

/**
 * The raw TVM stack SumTypes, named the way tongo names them. This is the exact
 * predicate `DecodeGetNftDataResult` applies before it will even attempt to
 * unmarshal, so it is the thing worth asserting rather than a proxy for it.
 */
export function stackKinds(stack: any[]): string[] {
    return stack.map((e: any) => {
        switch (e.type) {
            case 'int':   return 'VmStkTinyInt';
            case 'null':  return 'VmStkNull';
            case 'cell':  return 'VmStkCell';
            case 'slice': return 'VmStkSlice';
            case 'builder': return 'VmStkBuilder';
            case 'tuple': return 'VmStkTuple';
            case 'nan':   return 'VmStkNaN';
            default:      return `VmStk?(${e.type})`;
        }
    });
}

/** tongo's DecodeGetNftDataResult stack-shape gate, transcribed. */
export const TONGO_NFT_STACK = ['VmStkTinyInt', 'VmStkTinyInt', 'VmStkSlice', 'VmStkSlice', 'VmStkCell'];

/** addr_none is b{00}: two zero bits, no refs. */
export function isAddrNone(cell: Cell): boolean {
    const s = cell.beginParse();
    return s.remainingBits === 2 && s.remainingRefs === 0 && s.loadUint(2) === 0;
}

export async function nonceOf(bc: Blockchain, item: Address): Promise<number> {
    const r = await bc.runGetMethod(item, 'get_tier', []);
    r.stackReader.readNumber();
    return r.stackReader.readNumber();
}

export async function recordCountOf(bc: Blockchain, item: Address): Promise<number> {
    const r = await bc.runGetMethod(item, 'get_records', []);
    return r.stackReader.readNumber();
}

export async function balanceOf(bc: Blockchain, a: Address): Promise<bigint> {
    return (await bc.getContract(a)).balance;
}

export async function registrarOwnerOf(bc: Blockchain, registrar: Address, h: bigint) {
    const r = await bc.runGetMethod(registrar, 'ownerOf', [{ type: 'int', value: h } as any]);
    return r.stackReader.readAddressOpt();
}

/** dnsresolve, read raw so the null/cell distinction survives. */
export async function dnsresolveRaw(bc: Blockchain, at: Address, query: Buffer, category: bigint) {
    const sliceCell = beginCell().storeBuffer(query).endCell();
    try {
        const r = await bc.runGetMethod(at, 'dnsresolve',
            [{ type: 'slice', cell: sliceCell } as any, { type: 'int', value: category } as any]);
        if (r.exitCode !== 0 && r.exitCode !== 1) return { exit: r.exitCode, bits: -1, kind: 'exit' };
        return {
            exit: 0,
            bits: Number((r.stack[0] as any).value),
            kind: stackKinds(r.stack as any[])[1],
            cell: (r.stack[1] as any).cell as Cell | undefined,
        };
    } catch (e: any) { return { exit: -1, bits: -1, kind: `threw: ${e.message}` }; }
}

/**
 * tongo `contract/dns/dns.go` Resolve(), transcribed for the two decisions this
 * round turns on: which errors are wrapped in ErrNotResolved (a 404) and which
 * escape raw (a 500).
 */
export function tongoVerdict(bits: number, kind: string, cell: Cell | undefined, queryBytes: number):
    { http: 404 | 500 | 200; why: string } {
    if (bits === 0 && kind === 'VmStkNull') return { http: 404, why: 'dns.go:89 ErrNotResolved' };
    if (kind === 'VmStkNull') return { http: 404, why: 'dns.go:92-95 Unmarshal(null)->wrapped ErrNotResolved' };
    if (bits % 8 !== 0) return { http: 404, why: 'dns.go:96 invalid qty of resolved bits' };
    if (bits === 0) return { http: 404, why: 'dns.go:99 ErrNotResolved' };
    if (bits / 8 === queryBytes) {
        // full match -> tlb.Unmarshal(DNSRecordSet{ Hashmap[Bits256, Ref[DNSRecord]] })
        const s = cell!.beginParse();
        if (s.remainingBits === 0 && s.remainingRefs === 0) {
            return { http: 500, why: 'dns.go:104-106 RAW "not enough bits" — NOT wrapped' };
        }
        return { http: 200, why: 'dns.go:102-118 DNSRecordSet decoded' };
    }
    return { http: 404, why: 'dns.go:119+ next-resolver branch' };
}

// --------------------------------------------------------------- issuance
export interface R18Stack extends Stack { }

/**
 * The collection is always DEPLOYED; `wire` decides whether the registrar has
 * been pointed at it yet. `wire: false` is R17-1's own shape — a name sold
 * before SetNftCollection was run registers, is paid for, and mints nothing.
 */
export async function stack(wire = true): Promise<R18Stack & { admin: SandboxContract<TreasuryContract> }> {
    const s = await deployStack({ withResolver: false });
    if (wire) await wireCollection(s);
    return s;
}

export async function wireCollection(s: R18Stack & { admin: SandboxContract<TreasuryContract> }) {
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
}

/**
 * The same stack with the ITEM CODE swapped, so a BEFORE column can be measured
 * on the real pre-fix contract instead of described. Layout copied from
 * tests/_fixture.ts deployStack, which cannot parameterise the item code.
 */
export async function stackWithItemCode(itemCode: Cell) {
    const bc = await Blockchain.create();
    bc.now = 1800000000;
    setAttestationClock(bc);
    const admin = await bc.treasury('admin');
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));

    const regStorage0 = registrarV2StorageCell({
        admin: admin.address,
        config: {
            feeDestination: admin.address, signerPublicKey: signer.publicKey, nftCollection: null,
            prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
            commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [],
        },
        resolvers: [],
    });
    const registrar = contractAddress(0, { code: REG_CODE(), data: regStorage0 });
    const colStorage = collectionStorageCell({
        admin: admin.address, minter: registrar, itemCode,
        collectionContent: offchainContentCell('https://emojiverse.example/collection.json'),
        commonContent: uriPrefixCell('https://emojiverse.example/item/'),
        royalty: { numerator: 5, denominator: 100, destination: admin.address },
    });
    const collection = contractAddress(0, { code: COL_CODE(), data: colStorage });

    await bc.sendMessage(internal({ from: admin.address, to: registrar, value: GRAM('50'),
        body: beginCell().endCell(), stateInit: { code: REG_CODE(), data: regStorage0 } }));
    await bc.sendMessage(internal({ from: admin.address, to: collection, value: GRAM('5'),
        body: beginCell().endCell(), stateInit: { code: COL_CODE(), data: colStorage } }));

    const s: any = { bc, admin, signer, registrar, collection, resolver: registrar,
                     itemAddr: (h: bigint) => itemAddress(itemCode, h, collection) };
    await wireCollection(s);
    return s as R18Stack & { admin: SandboxContract<TreasuryContract> };
}

export async function expiryOf(s: R18Stack, h: bigint): Promise<number> {
    const r = await s.bc.runGetMethod(s.registrar, 'expiryOf', [{ type: 'int', value: h } as any]);
    return r.stackReader.readNumber();
}

/** A real end-to-end commit/reveal registration. */
export async function register(s: R18Stack, name: string, count: number,
                               buyer: SandboxContract<TreasuryContract>, years = 1) {
    return registerWithSalt(s, name, count, buyer, years, 0x1811n);
}

export async function registerWithSalt(s: R18Stack, name: string, count: number,
                                       buyer: SandboxContract<TreasuryContract>, years: number, salt: bigint) {
    const h = regNameHash(name), content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, salt, buyer.address)) });
    s.bc.now! += 120;
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
        [{ type: 'int', value: BigInt(count) } as any, { type: 'int', value: BigInt(years) } as any]))
        .stackReader.readBigNumber();
    const ops = await registerOps(s.bc, s.registrar, name);
    const r = await buyer.send({ to: s.registrar, value: price + ops + GRAM('1'),
        body: revealBody({ nameHash: h, salt, emojiCount: count, numYears: years,
            newOwner: buyer.address, name, content,
            signature: attest(h, count, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) });
    return { h, r, item: s.itemAddr(h) };
}

export const conformantTransfer = (to: Address, resp: Address | null, fwd = 0n, payload?: Cell) =>
    transferBody({ newOwner: to, responseDestination: resp, forwardTonAmount: fwd,
                   forwardPayload: payload ?? beginCell().storeUint(0, 1).endCell() });

export const short = (a: Address | null | undefined) =>
    a ? a.toString().slice(0, 8) + '…' + a.toString().slice(-4) : 'null';

// ---------------------------------------------------------------- R22-1 rent pin
/**
 * R22-1. THE RENT PIN, EXPRESSED AS A MARGIN INSTEAD OF AS THE TERM.
 *
 * `ITEM_FULL_RENT` has now gone stale twice — 0.33 in R20-5b, 0.36 in R21-I10 —
 * and both times the same way: a code change grew the item, the item's storage
 * footprint grew with it, the freeze horizon of every item in the registry
 * shortened, and NOTHING WENT RED until the horizon had already fallen inside
 * `MAX_TOTAL_TERM`. The pin asserted the thing it was protecting, so it could
 * only report a breach, never an erosion.
 *
 * The pin now asserts `horizon >= MAX_TOTAL_TERM * RENT_PIN_MARGIN`. On the
 * shipping constant that trips after ~7.6 cells of item growth with ~11 cells
 * still in hand, which is early enough to fix on purpose. The failure message is
 * the other half of the fix: it prints the measured cell/bit count, so whoever
 * sees it knows immediately that the ITEM MOVED rather than that a test broke.
 *
 * DO NOT LOWER `RENT_PIN_MARGIN` TO MAKE THIS GREEN. The number to change is
 * `ITEM_FULL_RENT` in contracts/emoji_nft_item.tolk (and `MINT_VALUE_FUNDED`
 * in the registrar, which must move with it).
 */
export const MAX_TOTAL_TERM_Y = 10;        // registrar MAX_TOTAL_TERM = 315,360,000 s
export const RENT_PIN_MARGIN = 1.10;       // red at 11 y, not at 10

export interface RentPin {
    shape: string;          // which item shape was driven
    cells: number; bits: number;
    perYear: bigint;        // nanoton/yr on the PESSIMISTIC param-18 row
    freezeDue: bigint;      // config 21, read not assumed
    reserve: bigint;        // ITEM_FULL_RENT as this file mirrors it
}

export const rentHorizon = (p: RentPin) => Number(p.reserve + p.freezeDue) / Number(p.perYear);

/** What `ITEM_FULL_RENT` must be for this shape to clear the pin at all. */
export const rentPinMinimum = (p: RentPin) =>
    p.perYear * BigInt(Math.ceil(MAX_TOTAL_TERM_Y * RENT_PIN_MARGIN * 1000)) / 1000n - p.freezeDue;

/** The failure text. It names the cause, not the symptom. */
export function rentPinFailure(p: RentPin): string {
    const need = MAX_TOTAL_TERM_Y * RENT_PIN_MARGIN;
    return [
        ``,
        `  THE ITEM GREW. RE-MEASURE AND RAISE ITEM_FULL_RENT.`,
        `  contracts/emoji_nft_item.tolk (ITEM_FULL_RENT) and contracts/emoji_registrar_v4.tolk`,
        `  (MINT_VALUE_FUNDED = ITEM_FULL_RENT + MINT_HOP_GAS) must both move.`,
        ``,
        `    shape driven          ${p.shape}`,
        `    account state         ${p.cells} cells / ${p.bits.toLocaleString('en-US')} bits   <-- THIS IS WHAT MOVED`,
        `    pessimistic param-18  bit 1 / cell 500  ->  ${g(p.perYear)} GRAM/yr`,
        `    freeze_due_limit      ${g(p.freezeDue)}   (config 21)`,
        `    ITEM_FULL_RENT        ${g(p.reserve)}`,
        `    freeze horizon        ${rentHorizon(p).toFixed(4)} y   (pin needs >= ${need.toFixed(2)} y`,
        `                          = MAX_TOTAL_TERM ${MAX_TOTAL_TERM_Y} y x ${RENT_PIN_MARGIN})`,
        `    ten-year break-even   ${g(p.perYear * BigInt(MAX_TOTAL_TERM_Y) - p.freezeDue)}`,
        `                          <- below this the name can FREEZE inside a paid term`,
        `    pin minimum           ${g(rentPinMinimum(p))}`,
        `                          <- set ITEM_FULL_RENT at or above this, WITH HEADROOM;`,
        `                             setting it to the edge is what made this recur twice`,
        ``,
        `  The margin exists so this fails while there is still room to fix it.`,
        `  DO NOT LOWER RENT_PIN_MARGIN. See R22-1 in the ITEM_FULL_RENT comment.`,
        ``,
    ].join('\n');
}

export const g = (n: bigint) => (Number(n) / 1e9).toFixed(9);
