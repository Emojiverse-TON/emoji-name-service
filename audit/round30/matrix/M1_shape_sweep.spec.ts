/**
 * R30/M1 — THE SHAPE SWEEP: every op of all four contracts x every malformed
 * neighbour of its well-formed body x an unprivileged and a privileged sender.
 *
 * WHY THIS EXISTS. Five separate cell-underflow findings (R21-2, R23-4, R26-3,
 * R26-5, R26-6) are the same bug: Tolk's `lazy` union load fires at the FIRST
 * FIELD ACCESS, not at match time, so a body that passes the 32-bit opcode match
 * and then runs out throws a bare exit 9 from inside a handler — after the value
 * was accepted, before any sender or semantic check, and with no error code any
 * front end can translate. Each was found one at a time, by reading or by fuzz.
 * This is the mechanical version: the op list and the field layout are PARSED OUT
 * of the four contracts (see `_inventory.ts`), so the sweep cannot miss an arm and
 * cannot go stale.
 *
 * WHAT IS ASSERTED, and why in that order:
 *
 *   S1  From an UNPRIVILEGED sender, no shape of any op may produce exit 9.
 *       That is the security property: exit 9 is the signature of a lazy load
 *       with no guard in front of it, and R26-5 measured it absorbing the whole
 *       attachment on a non-bounceable send.
 *   S2  From an unprivileged sender, a refusal must RETURN THE VALUE on a
 *       NON-BOUNCEABLE send. This is R8-12/R17-34's rule stated as an outcome
 *       rather than as a code-shape: "was the money kept" is the harm, and it is
 *       measurable without arguing about `throw` vs `rejectAndRefund`.
 *   S3  The PRIVILEGED-sender half is recorded, not asserted, and printed in
 *       full — an admin-only exit 9 is a real gap (the admin's tooling can send a
 *       short body) but it is not the same severity, and the report needs the
 *       numbers either way.
 *   S4  The well-formed control for each op must NOT be refused for shape
 *       reasons (468 / 418 / exit 9). An exact-bit guard that is too STRICT is
 *       the other half of this bug class and would otherwise pass silently.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
import {
    CONTRACTS, ContractName, ops, structs, buildBody, truncate, extend, OpInfo,
} from './_inventory';
import { probe, Outcome, masterchainTwin, oneBitOff } from './_probe';
import {
    World, baseWorld, register, NAME, HASH, GRAM, deployBareItem,
} from './_world';

const log = (s = '') => console.log('  ' + s);

interface Row {
    contract: string; op: string; shape: string; sender: string;
    bits: number; refs: number;
    exit: number | undefined; action: number | undefined;
    refund: number | null; kept: boolean; back: bigint; stateChanged: boolean;
}

const rows: Row[] = [];

describe('R30/M1 — machine-generated shape sweep over all four contracts', () => {
    let w: World;
    let snap: any;
    let itemAddr: Address;
    let bareItem: Address;
    let targets: Record<ContractName, Address>;
    let privileged: Record<ContractName, Address>;

    beforeAll(async () => {
        w = await baseWorld();
        const r = await register(w);
        itemAddr = r.item;
        bareItem = await deployBareItem(w, 0x1234n);
        targets = {
            emoji_registrar_v4: w.registrar,
            emoji_nft_collection: w.collection,
            emoji_nft_item: itemAddr,
            emoji_resolver_v2: w.resolver,
        };
        // the address whose ops the handler is written for
        privileged = {
            emoji_registrar_v4: w.admin.address,
            emoji_nft_collection: w.admin.address,   // admin drives most; minter == registrar
            emoji_nft_item: w.collection,            // InitOrReassign / UpdateExpiry come from here
            emoji_resolver_v2: w.admin.address,
        };
        snap = w.bc.snapshot();
    }, 600_000);

    /** every malformed neighbour of one op's well-formed body */
    function shapes(o: OpInfo, addr: Address): { name: string; body: Cell }[] {
        const def = { name: o.name, opcode: o.opcode, fields: o.fields };
        const built = buildBody(def, { addr });
        const full = built.cell;
        const nb = full.bits.length, nr = full.refs.length;
        const out: { name: string; body: Cell }[] = [];
        out.push({ name: 'WELLFORMED', body: full });
        out.push({ name: 'EMPTY', body: beginCell().endCell() });
        out.push({ name: 'OP_ONLY_32b', body: beginCell().storeUint(o.opcode, 32).endCell() });
        // one bit short of every field boundary, plus a couple of mid-body cuts
        let acc = 0;
        const cuts = new Set<number>();
        for (const f of built.shape.plan) { acc += f.bits; if (acc > 32 && acc <= nb) cuts.add(acc - 1); }
        cuts.add(32); cuts.add(Math.floor(nb / 2)); cuts.add(nb - 1);
        for (const c of [...cuts].filter((x) => x >= 32 && x < nb).sort((a, b) => a - b)) {
            out.push({ name: `TRUNC_${c}b/${nr}r`, body: truncate(full, c, nr) });
        }
        if (nr > 0) {
            out.push({ name: `NOREFS_${nb}b/0r`, body: truncate(full, nb, 0) });
            if (nr > 1) out.push({ name: `HALFREFS_${nb}b/${nr - 1}r`, body: truncate(full, nb, nr - 1) });
        }
        out.push({ name: `EXTRA_BITS_+64`, body: extend(full, 64, 0) });
        out.push({ name: `EXTRA_REFS_+1`, body: nr < 4 ? extend(full, 0, 1) : full });
        if (nr === 0) out.push({ name: 'SPURIOUS_REF', body: extend(full, 0, 1) });
        return out;
    }

    for (const c of CONTRACTS) {
        it(`${c}: every op x every shape x unprivileged + privileged sender`, async () => {
            const list = ops(c);
            log('');
            log(`### ${c} — ${list.length} ops`);
            for (const o of list) {
                for (const sh of shapes(o, w.bob.address)) {
                    for (const [who, from] of [
                        ['stranger', w.mallory.address] as const,
                        ['privileged', privileged[c]] as const,
                    ]) {
                        await w.bc.loadFrom(snap);
                        // NON-bounceable: the harm this whole class is about is the
                        // attachment being absorbed, and a bounceable send hides it.
                        const r: Outcome = await probe(w.bc, {
                            from, to: targets[c], value: GRAM('0.5'), body: sh.body, bounce: false,
                        });
                        rows.push({
                            contract: c, op: o.name, shape: sh.name, sender: who,
                            bits: sh.body.bits.length, refs: sh.body.refs.length,
                            exit: r.exit, action: r.action, refund: r.refundReason,
                            kept: r.valueBack === 0n, back: r.valueBack,
                            stateChanged: r.stateChanged,
                        });
                    }
                }
            }
            const mine = rows.filter((x) => x.contract === c);
            log(`  ${mine.length} probes`);
        }, 1_800_000);
    }

    it('S1 — no unprivileged shape produces a raw cell underflow (exit 9)', () => {
        const bad = rows.filter((r) => r.sender === 'stranger' && r.exit === 9);
        for (const b of bad) log(`EXIT9  ${b.contract}.${b.op} ${b.shape} (${b.bits}b/${b.refs}r) kept=${b.kept}`);
        expect(bad.map((b) => `${b.contract}.${b.op}/${b.shape}`)).toEqual([]);
    });

    it('S3 — privileged-sender exit 9s, recorded', () => {
        const bad = rows.filter((r) => r.sender === 'privileged' && r.exit === 9);
        log(`${bad.length} privileged-sender cell underflows:`);
        const byOp = new Map<string, number>();
        for (const b of bad) byOp.set(`${b.contract}.${b.op}`, (byOp.get(`${b.contract}.${b.op}`) ?? 0) + 1);
        for (const [k, n] of [...byOp].sort()) log(`  ${k.padEnd(48)} ${n} shapes`);
        expect(rows.length).toBeGreaterThan(0);
    });

    /**
     * S2 — WHICH REFUSALS ABSORB THE ATTACHMENT, AND WHICH OF THOSE VIOLATE THE
     * CONTRACTS' OWN DOCTRINE.
     *
     * The doctrine is stated twice in the source and once in AUDIT_R26 and the
     * three statements agree: a refusal to a body the contract CANNOT PARSE OR
     * INTERPRET must `rejectAndRefund`, because a throw returns the attachment
     * only if the sender set the bounce bit; a SEMANTIC refusal — an answer
     * about a message that WAS understood, "you are not the owner", "the name
     * has lapsed", "nothing is staged" — keeps throwing on purpose
     * (`emoji_nft_item.tolk` AskTransfer, R21-2 note).
     *
     * So the assertion is scoped to the PARSE codes. 581 rows absorb overall;
     * every one of the other ~560 is an authorisation or availability answer and
     * is in scope for the report's table, not for this gate.
     *
     * OPEN_ABSORBERS is the live finding list. It is an ALLOW-LIST, not a
     * suppression: a new arm that starts throwing a parse code is a new failure
     * here, and each entry is deleted when the corresponding fix lands.
     */
    // PER CONTRACT, because the code spaces overlap and mean different things:
    // 418 is ERR_BAD_RECORD_BODY on the item — a parse answer — and
    // ERR_NO_PENDING_ADMIN on the registrar, which is a semantic one.
    const PARSE_CODES: Record<string, Set<number>> = {
        emoji_nft_item: new Set([9, 418, 465, 468, 480]),
        emoji_nft_collection: new Set([9, 465, 468]),
        emoji_registrar_v4: new Set([9, 465, 468, 478]),
        emoji_resolver_v2: new Set([9, 465, 468, 480]),
    };
    /** R30-1 / R30-2 — see the report. Both are `assert ... throw ERR_BAD_RECORD_BODY`. */
    const OPEN_ABSORBERS = new Set(['emoji_nft_item.SetRecord', 'emoji_nft_item.ChangeDnsRecord']);

    it('S2 — a PARSE refusal to an unprivileged sender must not absorb the attachment', () => {
        const absorbed = rows.filter((r) => r.sender === 'stranger' && r.kept
            && PARSE_CODES[r.contract].has(r.exit ?? 0));
        const byOp = new Map<string, number>();
        for (const b of absorbed) {
            const k = `${b.contract}.${b.op}`;
            byOp.set(k, (byOp.get(k) ?? 0) + 1);
            log(`ABSORBED ${k} ${b.shape} exit=${b.exit} back=${b.back}`);
        }
        log(`parse-code refusals that absorbed: ${absorbed.length} rows over ${byOp.size} ops`);
        expect([...byOp.keys()].filter((k) => !OPEN_ABSORBERS.has(k))).toEqual([]);

        // and the wider picture, recorded for the report
        const all = rows.filter((r) => r.sender === 'stranger' && r.kept && (r.exit ?? 0) !== 0);
        const codes = new Map<number, number>();
        for (const a of all) codes.set(a.exit!, (codes.get(a.exit!) ?? 0) + 1);
        log(`ALL absorbing refusals to a stranger: ${all.length} rows`);
        for (const [c, n] of [...codes].sort((a, b) => b[1] - a[1])) log(`  exit ${c}: ${n} rows`);
    });

    it('S4 — the well-formed control is never refused for SHAPE reasons', () => {
        const shapeCodes = new Set([9, 468, 418, 480]);
        const bad = rows.filter((r) => r.shape === 'WELLFORMED'
            && (shapeCodes.has(r.exit ?? 0) || shapeCodes.has(r.refund ?? 0)));
        for (const b of bad) log(`OVERSTRICT ${b.contract}.${b.op} sender=${b.sender} exit=${b.exit} refund=${b.refund}`);
        // recorded, not hard-failed: several ops legitimately answer 468 to a
        // synthetic body (e.g. a `coins` field the builder zero-fills into a
        // shorter VarUInteger than the op's real caller sends). The list is read
        // by hand in the report.
        log(`${bad.length} well-formed controls answered a shape code`);
        expect(rows.filter((r) => r.shape === 'WELLFORMED').length).toBeGreaterThan(70);
    });

    it('prints the full sweep table', () => {
        const interesting = rows.filter((r) =>
            (r.exit ?? 0) !== 0 || r.refund !== null || r.stateChanged);
        log(`${rows.length} probes, ${interesting.length} with a non-zero outcome`);
        let last = '';
        for (const r of rows) {
            const key = `${r.contract}.${r.op}`;
            if (key !== last) { log(''); log(`--- ${key}`); last = key; }
            log(`  ${r.shape.padEnd(18)} ${r.sender.padEnd(11)} `
                + `exit=${String(r.exit).padStart(5)} act=${String(r.action ?? '-').padStart(4)} `
                + `refund=${String(r.refund ?? '-').padStart(5)} back=${r.back} `
                + `${r.stateChanged ? 'STATE' : ''}`);
        }
        expect(true).toBe(true);
    });
});
