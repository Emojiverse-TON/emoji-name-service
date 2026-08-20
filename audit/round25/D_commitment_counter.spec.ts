// R25/D — R24-5's `liveCommitments` counter against the real dict, under a
// randomised Commit / Reveal / Sweep / expiry / error-refund workload.
//
// A drift either way is a live defect: counter high => premature ERR_STATE_BUDGET
// refusals on the public purchase path; counter low => the guard closes late,
// which is the action-phase code 50 the whole mechanism exists to prevent.
import { describe, it, expect } from 'vitest';
import { Address, Cell, Dictionary, Slice } from '@ton/core';
import { deployStack, GRAM, Stack, exitOf, wireCollection, sigUntil, stateBudget } from '../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    sweepCommitmentBody, signAttestationV2, ATT_PURPOSE,
} from '../../wrappers/EmojiRegistrarV4';

const POOL = ['\u{1F680}', '\u{1F319}', '\u{1F31F}', '\u{1F984}', '\u{1F438}', '\u{1F436}',
    '\u{1F431}', '\u{1F98A}', '\u{1F451}', '\u{1F3A8}', '\u{1F3AD}', '\u{1F525}',
    '\u{1F308}', '\u{1F30D}', '\u{1F349}', '\u{1F34A}'];
const name2 = (i: number) => POOL[i % 16] + POOL[Math.floor(i / 16) % 16];

/**
 * The REAL size of `Aux.commitments`, read out of c4.
 * Storage: admin(267) pendingAdmin(2+) pendingAdminAt(32) adminTimelock(32)
 *          pendingTimelock(32) pendingTimelockAt(32) config^ auctions(dict)
 *          aux^ ...
 * Aux cell: commitments(dict) pendingSigner(256) pendingSignerAt(32)
 *           pendingNftCollection(addr?) liveCommitments(32)
 */
async function realCommitments(s: Stack): Promise<{ real: number; counter: number }> {
    const sc = await s.bc.getContract(s.registrar);
    const st = sc.account.account!.storage.state as any;
    const root = st.state.data as Cell;
    const sl = root.beginParse();
    sl.loadAddress();                 // admin
    sl.loadMaybeAddress();            // pendingAdmin
    sl.loadUint(32); sl.loadUint(32); sl.loadUint(32); sl.loadUint(32);
    sl.loadRef();                     // config
    sl.loadDict(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell()); // auctions
    const aux = sl.loadRef().beginParse();
    const cmts = aux.loadDict(Dictionary.Keys.BigUint(256), Dictionary.Values.Uint(32));
    aux.loadUintBig(256);             // pendingSigner
    aux.loadUint(32);                 // pendingSignerAt
    aux.loadMaybeAddress();           // pendingNftCollection
    const counter = aux.loadUint(32); // liveCommitments
    return { real: cmts.size, counter };
}

describe('R25/D — liveCommitments cannot drift from the dict', () => {
    it('D1 randomised lifecycle: counter == dict size after every step', async () => {
        const s = await deployStack({ fund: '600' });
        await wireCollection(s);
        const users = [await s.bc.treasury('d1'), await s.bc.treasury('d2'), await s.bc.treasury('d3')];
        // deterministic pseudo-random
        let seed = 0x51ed_2701;
        const rnd = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };

        type Live = { key: bigint; name: string; salt: bigint; user: number; at: number };
        const live: Live[] = [];
        let step = 0;
        let maxDict = 0; const acts: Record<string, number> = {};

        const check = async (label: string) => {
            const { real, counter } = await realCommitments(s);
            if (real !== counter) {
                throw new Error(`DRIFT after ${label} (step ${step}): dict=${real} counter=${counter}`);
            }
            maxDict = Math.max(maxDict, real);
            acts[label.split('(')[0]] = (acts[label.split('(')[0]] ?? 0) + 1;
            const b = await stateBudget(s.bc, s.registrar);
            expect(b.commitments).toBe(real);
        };

        for (step = 0; step < 220; step++) {
            const act = rnd(5) === 0 ? rnd(5) + 1 : 0;   // bias toward growing the dict
            const now = s.bc.now as number;
            if (act === 0 || live.length === 0) {
                // COMMIT (sometimes a duplicate of a live one, sometimes underfunded)
                const i = rnd(200);
                const nm = name2(i);
                const u = rnd(3);
                const salt = BigInt(1000 + i);
                const key = commitmentHash(regNameHash(nm), salt, users[u].address);
                const value = rnd(8) === 0 ? GRAM('0.01') : GRAM('0.1');   // sometimes below COMMIT_MIN_VALUE
                const r = await users[u].send({ to: s.registrar, value, body: commitBody(key) });
                if (value >= GRAM('0.05') && !live.some(l => l.key === key)) {
                    live.push({ key, name: nm, salt, user: u, at: now });
                }
                await check('commit');
            } else if (act === 1) {
                // duplicate commit on an existing live key -> must be refused, no count change
                const l = live[rnd(live.length)];
                await users[l.user].send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(l.key) });
                await check('duplicate commit');
            } else if (act === 2) {
                // REVEAL (sometimes underfunded -> refund, commitment must survive)
                const l = live[rnd(live.length)];
                if (now < l.at + 60) { s.bc.now = l.at + 61; }
                const nh = regNameHash(l.name), content = uriSuffixCell(l.name);
                const sv = sigUntil(s.bc);
                const sig = signAttestationV2(nh, 2, content, s.signer.secretKey, sv,
                    s.registrar, users[l.user].address, 0n, ATT_PURPOSE.reveal);
                const underfund = rnd(3) === 0;
                const r = await users[l.user].send({
                    to: s.registrar, value: underfund ? GRAM('2') : GRAM('60'),
                    body: revealBody({ nameHash: nh, salt: l.salt, emojiCount: 2, numYears: 1,
                        sigValidUntil: sv, newOwner: users[l.user].address, name: l.name,
                        content, signature: sig }) });
                const consumed = exitOf(r, s.registrar) === 0 && !underfund;
                if (consumed) live.splice(live.indexOf(l), 1);
                await check(`reveal(underfund=${underfund})`);
            } else if (act === 3) {
                // SWEEP — sometimes too early (refund), sometimes after expiry
                const l = live[rnd(live.length)];
                const expired = rnd(2) === 0;
                if (expired) s.bc.now = Math.max(now, l.at + 86401);
                const r = await users[rnd(3)].send({ to: s.registrar, value: GRAM('0.05'),
                    body: sweepCommitmentBody(l.key) });
                const gone = (s.bc.now as number) > l.at + 86400;
                if (gone) live.splice(live.indexOf(l), 1);
                await check(`sweep(expired=${expired})`);
            } else if (act === 4) {
                // sweep a key that does not exist -> lost-race refund
                await users[rnd(3)].send({ to: s.registrar, value: GRAM('0.05'),
                    body: sweepCommitmentBody(BigInt(step) * 7919n + 3n) });
                await check('sweep miss');
            } else {
                // re-commit an EXPIRED key: must re-stamp WITHOUT incrementing
                const l = live[rnd(live.length)];
                s.bc.now = Math.max(now, l.at + 86401);
                const r = await users[l.user].send({ to: s.registrar, value: GRAM('0.1'),
                    body: commitBody(l.key) });
                if (exitOf(r, s.registrar) === 0) l.at = s.bc.now as number;
                await check('re-stamp expired');
            }
        }
        const fin = await realCommitments(s);
        console.log(`  final: dict=${fin.real} counter=${fin.counter} maxDict=${maxDict}`);
        console.log('  actions:', JSON.stringify(acts));
        expect(fin.counter).toBe(fin.real);
    }, 900_000);
});
