import { announceMinterBody } from '../../wrappers/EmojiNft';
/** R9-BID shared helpers. Deploys the same stack the tests use, wired the way
 *  mainnet will be (collection + resolver), and gives thin auction helpers. */
import { Address, Cell, toNano } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, Stack } from '../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, signAttestationV2,
    startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody,
    setNftCollectionBody, addResolverBody, withdrawFeesBody,
    makePermanentBody, setPermanentPriceBody, setPartnerBody,
    MIN_AUCTION_START_BID,
} from '../../wrappers/EmojiRegistrarV4';

export { GRAM, MIN_AUCTION_START_BID, regNameHash, uriSuffixCell, placeBidBody,
         settleAuctionBody, cancelAuctionBody, withdrawFeesBody, makePermanentBody,
         setPermanentPriceBody, setPartnerBody };

export const NANO = 1n;
export const OLD_FLOOR = 300000000000n;   // what the constant WAS
export const NEW_FLOOR = 150000000000n;   // what the constant IS

let PASS = 0, FAIL = 0;
const FAILURES: string[] = [];

export function ok(cond: boolean, label: string, detail = '') {
    if (cond) { PASS++; console.log(`  PASS  ${label}${detail ? '   [' + detail + ']' : ''}`); }
    else { FAIL++; FAILURES.push(label); console.log(`  FAIL  ${label}${detail ? '   [' + detail + ']' : ''}`); }
}
export function eq(a: any, b: any, label: string) {
    ok(a === b, label, `got ${a} want ${b}`);
}
export function section(t: string) { console.log(`\n=== ${t} ===`); }
export function report(): number {
    console.log(`\n---- ${PASS} passed, ${FAIL} failed ----`);
    if (FAIL) console.log('failed: ' + FAILURES.join(' | '));
    return FAIL;
}
export const g = (v: bigint) => (Number(v) / 1e9).toFixed(6) + ' GRAM';

export async function wiredStack(opts: { fund?: string; withCollection?: boolean;
                                         withResolver?: boolean; partners?: any[] } = {}) {
    const s = await deployStack({ fund: opts.fund ?? '50', partners: opts.partners });
    if (opts.withCollection !== false)
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    if (opts.withResolver !== false)
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    return s;
}

export function exitTo(res: any, to: Address): number | undefined {
    let out: number | undefined;
    for (const t of res.transactions)
        if (t.inMessage?.info?.dest?.toString() === to.toString() && !t.inMessage?.info?.bounced)
            out = (t.description as any)?.computePhase?.exitCode;
    return out;
}

/** Rejection reason from the R8-12 refund message (0 if none). */
export function rejectCode(res: any): number {
    for (const t of res?.transactions ?? [])
        for (const m of (t.outMessages?.values?.() ?? [])) {
            const sl = (m as any).body?.beginParse?.();
            if (!sl || sl.remainingBits < 96) continue;
            if (sl.loadUint(32) !== 0x7e3a11c5) continue;
            sl.loadUint(64);
            return sl.loadUint(32);
        }
    return 0;
}
/** The outcome of a paid op: either its throw code or its refund reason. */
export function outcome(res: any, to: Address): number {
    return rejectCode(res) || (exitTo(res, to) ?? -1);
}

export function totalReceived(res: any, who: Address): bigint {
    let sum = 0n;
    for (const t of res.transactions)
        for (const m of t.outMessages.values())
            if (m.info.dest?.toString() === who.toString()) sum += (m.info as any).value?.coins ?? 0n;
    return sum;
}

export async function num(s: Stack, m: string, args: (number | bigint)[] = [], who?: Address) {
    const r = await s.bc.runGetMethod(who ?? s.registrar, m,
        args.map(v => ({ type: 'int', value: BigInt(v) }) as any));
    return r.stackReader.readBigNumber();
}

export async function balOf(s: Stack, a?: Address) {
    return (await s.bc.getContract(a ?? s.registrar)).balance;
}

// R24-1: the attestation binds the PAYER. Every lot here is listed by the admin
// (StartAuction is admin-only), so that is the binding.
export function sig(s: Stack, name: string, count: number) {
    return signAttestationV2(regNameHash(name), count, uriSuffixCell(name),
                             s.signer.secretKey, 4102444800, s.registrar, s.admin.address);
}

export async function startLot(s: Stack, name: string, startBid: bigint,
                               opts: { count?: number; years?: number; duration?: number } = {}) {
    const count = opts.count ?? 1;
    const res = await s.admin.send({ to: s.registrar, value: GRAM('1'), body: startAuctionBody({
        nameHash: regNameHash(name), emojiCount: count, numYears: opts.years ?? 1,
        startBid, duration: opts.duration ?? 86400,
        name, content: uriSuffixCell(name), signature: sig(s, name, count) }) });
    return { res, h: regNameHash(name), exit: exitTo(res, s.registrar) };
}

export async function bid(s: Stack, who: SandboxContract<TreasuryContract>,
                          name: string, amount: bigint) {
    const res = await who.send({ to: s.registrar, value: amount, body: placeBidBody(regNameHash(name)) });
    return { res, exit: exitTo(res, s.registrar), reject: rejectCode(res) };
}

export async function settle(s: Stack, who: SandboxContract<TreasuryContract>,
                             name: string, gas = GRAM('0.1')) {
    const res = await who.send({ to: s.registrar, value: gas, body: settleAuctionBody(regNameHash(name)) });
    return { res, exit: exitTo(res, s.registrar) };
}
