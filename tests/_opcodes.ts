// R21-I4 — the registrar's message surface, DERIVED FROM THE CONTRACT SOURCE.
//
// Two places used to carry a hand-maintained list of "every registrar opcode":
// tests/RedTeam.spec.ts's "every privileged op rejects a non-admin sender" (which
// listed 5 of them) and audit/round17/authz/A_registrar_matrix.spec.ts's "all 38
// opcodes" table. Both were typed out by a human. A 39th arm added to
// `IncomingMessage` would have failed neither of them, and the R21
// regression-integrity meta-audit showed exactly what that costs: deleting the
// admin check from `SetNftCollection` — the op R17-9 proved is unrecoverable once
// set wrong — went COMPLETELY UNDETECTED by the whole 1,405-test suite, because
// all 87 `setNftCollectionBody` sends in tests/ come from `s.admin`.
//
// So the list is parsed out of contracts/emoji_registrar_v4.tolk instead. It
// cannot drift, because it is not a copy.
import { readFileSync } from 'fs';
import { fileURLToPath } from 'node:url';

const SRC = () => readFileSync(
    fileURLToPath(new URL('../contracts/emoji_registrar_v4.tolk', import.meta.url)), 'utf-8');

export interface Arm {
    /** struct name, e.g. 'SetNftCollection' */
    name: string;
    /** the `struct (0x..) Name` tag */
    opcode: number;
    /** the handler throws ERR_NOT_ADMIN on a sender that is not st.admin */
    adminOnly: boolean;
    /** the handler asserts on some OTHER sender identity (collection, pending admin, ...) */
    otherSenderGate: boolean;
    /** raw handler body, for callers that want to look for something else */
    body: string;
}

/**
 * Every arm of the registrar's `IncomingMessage` union, in declaration order,
 * with its opcode and whether its handler is admin-gated.
 *
 * The handler body is sliced by indentation: every arm in the top-level
 * `match (msg)` opens at exactly 8 spaces and closes with a `}` at 8 spaces.
 */
export function registrarArms(): Arm[] {
    const src = SRC();

    const union = src.match(/type IncomingMessage =([\s\S]*?);/);
    if (!union) throw new Error('IncomingMessage union not found — the parser is stale, not the contract');
    const names = union[1].split('|').map((s) => s.trim()).filter(Boolean);
    if (names.length < 30) throw new Error(`only ${names.length} arms parsed — parser is broken`);

    const tags = new Map<string, number>();
    for (const m of src.matchAll(/struct\s+\((0x[0-9a-fA-F]+)\)\s+(\w+)\s*\{/g)) {
        tags.set(m[2], Number(m[1]));
    }

    return names.map((name) => {
        const open = src.indexOf(`\n        ${name} => {`);
        if (open < 0) throw new Error(`no handler for union arm ${name}`);
        const close = src.indexOf('\n        }', open);
        if (close < 0) throw new Error(`unterminated handler for ${name}`);
        const body = src.slice(open, close);
        const opcode = tags.get(name);
        if (opcode === undefined) throw new Error(`no opcode tag for ${name}`);
        return {
            name,
            opcode,
            adminOnly: /assert\s*\(?\s*in\.senderAddress == st\.admin\s*\)?\s*throw ERR_NOT_ADMIN/.test(body),
            // R25-6b. THE `==` HERE WAS A BLIND SPOT, AND IT WAS ALREADY OPEN
            // BEFORE THIS ROUND TOUCHED ANYTHING.
            //
            // This regex is how RT-9 answers "which arms look at who sent this".
            // R8-12's whole doctrine is that a sender gate on a path a real wallet
            // can reach must REFUSE-AND-REFUND rather than `assert ... throw`, and
            // the refund shape is written the other way round:
            //
            //     if (in.senderAddress != rec.owner) { refundAndStop(...); return; }
            //
            // So every conversion that doctrine prescribes made the gate INVISIBLE
            // to this parser and moved the arm into the "permissionless" bucket.
            // `MakePermanent` has been mis-bucketed since R10-1 converted its six
            // guards — RT-9 has been listing the largest single payment in the
            // contract (~1,000 GRAM) as an ungated arm ever since. R25-6 did the
            // same to `ConfirmNftCollection`, which is what surfaced it.
            //
            // The direction of the error is the dangerous one: an arm that LOST
            // its sender check entirely looked identical to one that merely had it
            // rewritten, so the guard could not tell a refactor from a hole.
            // Matching `!=` as well as `==` closes that.
            otherSenderGate: /in\.senderAddress\s*[!=]=/.test(body)
                && !/assert\s*\(?\s*in\.senderAddress == st\.admin\s*\)?\s*throw ERR_NOT_ADMIN/.test(body),
            body,
        };
    });
}

/** Just the admin-gated arms. This is the set a stranger must never be able to drive. */
export const adminOnlyArms = () => registrarArms().filter((a) => a.adminOnly);
