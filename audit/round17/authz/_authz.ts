// R17 / authorization · admin power · governance · centralisation · confused deputy
// Shared harness. Additive only: nothing under contracts/, wrappers/, tests/,
// scripts/ is touched.
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, beginCell, Cell, Dictionary, toNano } from '@ton/core';
import {
    deployStack, GRAM, YEAR, GRACE, ITEM_CODE, REG_CODE, COL_CODE, RES_CODE,
    exitOrRefusal, exitOf, registerOps, attest, ATT_PURPOSE, sigUntil,
    regNameHash, uriSuffixCell, Stack,
} from '../../../tests/_fixture';
import * as R from '../../../wrappers/EmojiRegistrarV4';
import * as N from '../../../wrappers/EmojiNft';
import * as V from '../../../wrappers/EmojiResolverV2';

export {
    deployStack, GRAM, YEAR, GRACE, ITEM_CODE, REG_CODE, COL_CODE, RES_CODE,
    exitOrRefusal, exitOf, registerOps, attest, ATT_PURPOSE, sigUntil,
    regNameHash, uriSuffixCell, internal, R, N, V,
};
export type { Stack };

export const g = (v: bigint | undefined) =>
    v === undefined ? 'n/a' : (Number(v) / 1e9).toFixed(9);

// R23 — the pessimistic row, by name. An authz matrix cares about WHO may call
// what, not what it costs, so the schedule is immaterial to its verdicts; it
// keeps the 6x row so its gas figures stay comparable with R16-R22's tables.
import { legacyFees } from '../../../tests/_chainfees';
export { legacyFees };

// ------------------------------------------------------------- state probes
export async function stateHash(bc: Blockchain, a: Address): Promise<string> {
    const c = await bc.getContract(a);
    const st: any = c.accountState;
    if (!st || st.type !== 'active') return `nonactive:${st?.type ?? 'none'}`;
    return st.state.data!.hash().toString('hex').slice(0, 16);
}
export async function bal(bc: Blockchain, a: Address): Promise<bigint> {
    return (await bc.getContract(a)).balance;
}
export async function num(bc: Blockchain, a: Address, m: string, args: (bigint | number)[] = []): Promise<bigint> {
    const r = await bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) } as any)));
    return r.stackReader.readBigNumber();
}
export async function addr(bc: Blockchain, a: Address, m: string, args: (bigint | number)[] = []): Promise<Address | null> {
    const r = await bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) } as any)));
    return r.stackReader.readAddressOpt();
}

/** Every exit code the whole result produced, keyed by the destination address. */
export function exitAt(res: any, to: Address): number | undefined {
    let out: number | undefined;
    for (const t of res.transactions ?? []) {
        if (t.inMessage?.info?.dest?.toString() === to.toString()) {
            out = (t.description as any)?.computePhase?.exitCode;
        }
    }
    return out;
}

/**
 * The verdict of the FIRST non-bounced delivery to `to` — the one the driver
 * actually sent. `exitOrRefusal` in tests/_fixture takes the LAST, which is
 * wrong for any principal whose own address can receive the reply (the
 * registrar's self row bounces back into itself and reports exit 0).
 * Returns the RejectedRefund reason when that first tx emitted one.
 */
export function firstVerdict(res: any, to: Address): number | undefined {
    for (const t of res.transactions ?? []) {
        const info: any = t.inMessage?.info;
        if (info?.dest?.toString() !== to.toString()) continue;
        if (info?.bounced) continue;
        for (const m of (t.outMessages?.values?.() ?? [])) {
            const sl = ((m as any).body as Cell)?.beginParse?.();
            if (!sl || sl.remainingBits < 96) continue;
            if (sl.loadUint(32) !== 0x7e3a11c5) continue;
            sl.loadUint(64);
            return sl.loadUint(32);
        }
        return (t.description as any)?.computePhase?.exitCode;
    }
    return undefined;
}

/** Phase triple for a specific contract. */
export function phasesOf(res: any, address: Address) {
    const hex = address.hash.toString('hex');
    const out: any[] = [];
    for (const t of res.transactions ?? []) {
        if (t.address?.toString(16).padStart(64, '0') !== hex) continue;
        const d: any = t.description;
        out.push({
            exit: d?.computePhase?.type === 'vm' ? d.computePhase.exitCode : undefined,
            aborted: !!d?.aborted,
            actionOk: d?.actionPhase?.success,
            actionCode: d?.actionPhase?.resultCode,
            skipped: d?.actionPhase?.skippedActions,
            sent: d?.actionPhase?.totalActions,
            bounced: !!(t.inMessage?.info as any)?.bounced,
        });
    }
    return out;
}

/** Send an internal message from an ARBITRARY address (a contract, a treasury, anything). */
export async function sendFrom(bc: Blockchain, from: Address, to: Address,
                               value: bigint, body: Cell, bounce = true) {
    return bc.sendMessage(internal({ from, to, value, body, bounce }));
}

/** The one oracle every authority row needs: did the target's storage move? */
export async function drive(bc: Blockchain, from: Address, to: Address,
                            value: bigint, body: Cell, bounce = true) {
    const before = await stateHash(bc, to);
    const balBefore = await bal(bc, to);
    const res = await sendFrom(bc, from, to, value, body, bounce);
    const after = await stateHash(bc, to);
    const balAfter = await bal(bc, to);
    return {
        res,
        exit: firstVerdict(res, to),
        lastExit: exitOrRefusal(res, to),
        rawExit: exitAt(res, to),
        changed: before !== after,
        kept: balAfter - balBefore,
        txs: (res.transactions ?? []).length,
        before, after,
    };
}

// ------------------------------------------------------------- send recorder
export class Labels {
    private m = new Map<string, string>();
    add(a: Address | null | undefined, name: string) { if (a) this.m.set(a.toString(), name); return this; }
    of(a: Address | null | undefined): string {
        if (!a) return 'addr_none';
        return this.m.get(a.toString()) ?? a.toString().slice(0, 8) + '…';
    }
}

export interface SendRec {
    src: string; op: string; dest: string; bounce: boolean; value: bigint; bits: number;
}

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
            out.push({ src, op, dest: L.of(info.dest), bounce: !!info.bounce,
                       value: info.value.coins, bits });
        }
    }
    return out;
}

export function printSends(tag: string, res: any, L: Labels) {
    const rows = sendsOf(res, L);
    console.log(`  --- ${tag} ---`);
    for (const r of rows)
        console.log(`     ${r.src.padEnd(11)} -> ${r.dest.padEnd(11)} op=${r.op.padEnd(10)} `
            + `bounce=${r.bounce ? 'YES' : 'no '} value=${g(r.value)}`);
    if (!rows.length) console.log('     (none)');
    return rows;
}

export interface Row {
    op: string;
    principal: string;
    exit: number | undefined;
    changed: boolean;
    kept: bigint;
}

export function printMatrix(title: string, rows: Row[], principals: string[]) {
    console.log(`\n=== ${title} ===`);
    const w = Math.max(...rows.map(r => r.op.length), 4) + 1;
    const cw = principals.map(p => Math.max(p.length, 11));
    console.log('  ' + 'op'.padEnd(w) + '| ' + principals.map((p, i) => p.padEnd(cw[i])).join('| '));
    console.log('  ' + '-'.repeat(w) + '+-' + principals.map((_, i) => '-'.repeat(cw[i])).join('+-'));
    const ops = [...new Set(rows.map(r => r.op))];
    for (const op of ops) {
        const cells = principals.map((p, i) => {
            const r = rows.find(x => x.op === op && x.principal === p);
            if (!r) return '-'.padEnd(cw[i]);
            const flag = r.changed ? 'W' : '.';
            return `${String(r.exit)}${flag}`.padEnd(cw[i]);
        });
        console.log('  ' + op.padEnd(w) + '| ' + cells.join('| '));
    }
    console.log('  (exit code + W = storage WRITTEN, . = unchanged)');
}

// ------------------------------------------------------------- registration
export async function register(s: Stack, name: string, count: number,
                               buyer: SandboxContract<TreasuryContract>, years = 1) {
    const h = regNameHash(name), content = uriSuffixCell(name), salt = 0x5a17n;
    await buyer.send({ to: s.registrar, value: GRAM('0.15'),
        body: R.commitBody(R.commitmentHash(h, salt, buyer.address)) });
    s.bc.now! += 120;
    const price = await num(s.bc, s.registrar, 'priceRegister', [count, years]);
    const ops = await registerOps(s.bc, s.registrar, name);
    const r = await buyer.send({ to: s.registrar, value: price + ops + GRAM('1'),
        body: R.revealBody({ nameHash: h, salt, emojiCount: count, numYears: years,
            sigValidUntil: sigUntil(s.bc), newOwner: buyer.address, name, content,
            signature: attest(h, count, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) });
    return { h, r, content };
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
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
        body: R.setNftCollectionBody(s.collection) });
    return s.admin.send({ to: s.collection, value: GRAM('0.2'), body: N.announceMinterBody() });
}

// two-emoji canonical names that pass assertCanonicalName
export const NAMES = {
    A: '\u{1F680}\u{1F311}',
    B: '\u{1F41D}\u{1F41E}',
    C: '\u{1F98A}\u{1F420}',
    D: '\u{1F600}\u{1F601}',
    E: '\u{1F60A}\u{1F60B}',
    S1: '\u{1F984}',            // single (auction / adminmint only)
    S2: '\u{1F996}',
};
