// R17 "bounce semantics / failure paths / optimistic commit" angle — shared harness.
// Additive only; nothing under contracts/, wrappers/, tests/ or scripts/ is touched.
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import {
    Address, beginCell, Cell, Dictionary, contractAddress, toNano, storeMessage, Message,
} from '@ton/core';
import { readFileSync } from 'fs';
import {
    deployStack, GRAM, YEAR, GRACE, ITEM_CODE, REG_CODE, COL_CODE, RES_CODE,
    exitOrRefusal, exitOf, registerOps, attest, ATT_PURPOSE, sigUntil,
    regNameHash, uriSuffixCell, Stack,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody, adoptItemBody,
    pushTermBody, renewV2Body, makePermanentBody, ADOPT_ITEM_MIN_VALUE, PUSH_TERM_MIN_VALUE,
    startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody,
    adminMintBody, adminImportBody, withdrawFeesBody, addResolverBody, sweepCommitmentBody,
    setFeeDestinationBody, initiateAdminTransferBody, setPartnerBody, setReferrerRateBody,
    RegV4Op,
} from '../../../wrappers/EmojiRegistrarV4';
import { itemAddress, transferBody, resyncOwnerBody, setMinterBody, applyMinterBody, Op,
         announceMinterBody } from '../../../wrappers/EmojiNft';

export {
    deployStack, GRAM, YEAR, GRACE, ITEM_CODE, REG_CODE, COL_CODE, RES_CODE,
    exitOrRefusal, exitOf, registerOps, attest, ATT_PURPOSE, sigUntil,
    regNameHash, uriSuffixCell, internal, itemAddress, transferBody, resyncOwnerBody,
    setMinterBody, applyMinterBody, Op, RegV4Op,
    commitBody, commitmentHash, revealBody, setNftCollectionBody, adoptItemBody,
    pushTermBody, renewV2Body, makePermanentBody, ADOPT_ITEM_MIN_VALUE, PUSH_TERM_MIN_VALUE,
    startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody,
    adminMintBody, adminImportBody, withdrawFeesBody, addResolverBody, sweepCommitmentBody,
    setFeeDestinationBody, initiateAdminTransferBody, setPartnerBody, setReferrerRateBody,
};
export type { Stack };

export const g = (v: bigint | undefined) =>
    v === undefined ? 'n/a' : (Number(v) / 1e9).toFixed(9);

// R23 — the pessimistic row, by name. A bounce carries value back through a
// forward fee, so the expensive row is the one that can strand it; this folder
// keeps it. See tests/_chainfees.ts.
import { legacyFees } from '../../../tests/_chainfees';
export { legacyFees };

// ---------------------------------------------------------------- send recorder
export interface SendRec {
    src: string;          // label of the sending contract
    op: string;           // hex opcode of the body, or '(empty)' / '(<32b)'
    dest: string;         // label of the destination
    bounce: boolean;      // the bounce BIT on the outgoing message (0x18 vs 0x10)
    hasInit: boolean;     // carries StateInit?
    value: bigint;
    bodyBits: number;
    n: number;
}

export class Labels {
    private m = new Map<string, string>();
    add(a: Address | null | undefined, name: string) { if (a) this.m.set(a.toString(), name); return this; }
    of(a: Address | null | undefined): string {
        if (!a) return 'addr_none';
        return this.m.get(a.toString()) ?? a.toString().slice(0, 8) + '…';
    }
}

/** Every outgoing internal message produced anywhere in `res`, labelled. */
export function sendsOf(res: any, L: Labels): SendRec[] {
    const out: SendRec[] = [];
    for (const t of res.transactions ?? []) {
        const src = t.address !== undefined
            ? L.of(new Address(0, Buffer.from(t.address.toString(16).padStart(64, '0'), 'hex')))
            : '?';
        for (const m of t.outMessages?.values?.() ?? []) {
            const info: any = m.info;
            if (info.type !== 'internal') continue;
            const sl = (m.body as Cell).beginParse();
            const bits = sl.remainingBits;
            const op = bits >= 32 ? '0x' + sl.preloadUint(32).toString(16).padStart(8, '0')
                     : (bits === 0 && sl.remainingRefs === 0 ? '(empty)' : `(<32b:${bits})`);
            out.push({
                src, op, dest: L.of(info.dest), bounce: !!info.bounce, hasInit: !!(m as any).init,
                value: info.value.coins, bodyBits: bits, n: 1,
            });
        }
    }
    return out;
}

export function printSends(tag: string, res: any, L: Labels) {
    const rows = sendsOf(res, L);
    console.log(`\n--- sends: ${tag} ---`);
    for (const r of rows) {
        console.log(`  ${r.src.padEnd(11)} -> ${r.dest.padEnd(11)} op=${r.op.padEnd(10)} ` +
                    `bounce=${r.bounce ? 'YES' : 'no '} init=${r.hasInit ? 'YES' : 'no '} ` +
                    `value=${g(r.value)} bodyBits=${r.bodyBits}`);
    }
    if (!rows.length) console.log('  (none)');
    return rows;
}

/** Accumulate rows into a table keyed by src|op|dest. */
export class SendTable {
    rows = new Map<string, SendRec>();
    absorb(res: any, L: Labels) {
        for (const r of sendsOf(res, L)) {
            const k = `${r.src}|${r.op}|${r.dest}|${r.bounce}|${r.hasInit}`;
            const prev = this.rows.get(k);
            if (prev) prev.n++;
            else this.rows.set(k, { ...r });
        }
    }
    print(title: string) {
        console.log(`\n=== ${title} ===`);
        console.log('  src         -> dest        op          bounce init  n   sample value');
        for (const r of [...this.rows.values()].sort((a, b) => (a.src + a.op).localeCompare(b.src + b.op))) {
            console.log(`  ${r.src.padEnd(11)} -> ${r.dest.padEnd(11)} ${r.op.padEnd(11)} ` +
                        `${(r.bounce ? 'YES' : 'no').padEnd(6)} ${(r.hasInit ? 'YES' : 'no').padEnd(5)} ` +
                        `${String(r.n).padEnd(3)} ${g(r.value)}`);
        }
    }
}

// ---------------------------------------------------------------- state probes
export async function num(bc: Blockchain, a: Address, m: string, args: bigint[] = []): Promise<bigint> {
    const r = await bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: v } as any)));
    return r.stackReader.readBigNumber();
}
export async function bal(bc: Blockchain, a: Address): Promise<bigint> {
    return (await bc.getContract(a)).balance;
}
export async function accType(bc: Blockchain, a: Address): Promise<string> {
    const c = await bc.getContract(a);
    return (c.accountState as any)?.type ?? 'uninit/none';
}
export async function regOwner(bc: Blockchain, reg: Address, h: bigint): Promise<Address> {
    return (await bc.runGetMethod(reg, 'ownerOf', [{ type: 'int', value: h } as any]))
        .stackReader.readAddress();
}
export async function itemData(bc: Blockchain, it: Address) {
    const r = await bc.runGetMethod(it, 'get_nft_data', []);
    return {
        init: r.stackReader.readBoolean(), index: r.stackReader.readBigNumber(),
        collection: r.stackReader.readAddress(), owner: r.stackReader.readAddressOpt(),
    };
}
export async function itemTerm(bc: Blockchain, it: Address) {
    const r = await bc.runGetMethod(it, 'get_name_record', []);
    return { expiresAt: r.stackReader.readNumber(), reserved: r.stackReader.readBoolean(),
             inGrace: r.stackReader.readBoolean() };
}
export async function itemNonce(bc: Blockchain, it: Address): Promise<number> {
    const r = await bc.runGetMethod(it, 'get_tier', []);
    r.stackReader.readNumber();
    return r.stackReader.readNumber();
}

/** Data-cell hash of a contract's persistent storage — the "did state change" oracle. */
export async function stateHash(bc: Blockchain, a: Address): Promise<string> {
    const c = await bc.getContract(a);
    const st: any = c.accountState;
    if (!st || st.type !== 'active') return `nonactive:${st?.type ?? 'none'}`;
    return st.state.data!.hash().toString('hex');
}

/** Full registration through commit/reveal. Returns nameHash. */
export async function register(s: Stack, name: string, count: number,
                               buyer: SandboxContract<TreasuryContract>, years = 1) {
    const h = regNameHash(name), content = uriSuffixCell(name), salt = 0x5a17n;
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, salt, buyer.address)) });
    s.bc.now! += 120;
    const price = await num(s.bc, s.registrar, 'priceRegister', [BigInt(count), BigInt(years)]);
    const ops = await registerOps(s.bc, s.registrar, name);
    const r = await buyer.send({ to: s.registrar, value: price + ops + GRAM('1'),
        body: revealBody({ nameHash: h, salt, emojiCount: count, numYears: years,
            newOwner: buyer.address, name, content,
            signature: attest(h, count, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) });
    return { h, r };
}

/**
 * R24-4. WIRING THE COLLECTION IS TWO MESSAGES NOW.
 *
 * `SetNftCollection` only STAGES the pointer (`Aux.pendingNftCollection`); the
 * live `cfg.nftCollection` is written only by a `ConfirmNftCollection` arriving
 * FROM the staged address, which is what the collection's own admin-only
 * `AnnounceMinter` emits (addressed to `storage.minter`). Until step 2 lands,
 * `nftCollection()` reads null and the registrar mints nothing — so every rig
 * that used to send one message has to send both.
 */
export async function wire(s: Stack) {
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    return s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
}

/** The phase triple every failure-path claim has to be checked against. */
export function phases(res: any, addr: Address) {
    const hex = addr.hash.toString('hex');
    const out: any[] = [];
    for (const t of res.transactions ?? []) {
        if (t.address?.toString(16).padStart(64, '0') !== hex) continue;
        const d: any = t.description;
        out.push({
            exit: d?.computePhase?.type === 'vm' ? d.computePhase.exitCode : undefined,
            aborted: !!d?.aborted,
            actionSuccess: d?.actionPhase?.success,
            actionResult: d?.actionPhase?.resultCode,
            skipped: d?.actionPhase?.skippedActions,
            sent: d?.actionPhase?.totalActions,
            bounced: !!(t.inMessage?.info as any)?.bounced,
            inValue: (t.inMessage?.info as any)?.value?.coins,
        });
    }
    return out;
}
