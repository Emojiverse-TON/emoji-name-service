// R25/P — DRY-RUN OF scripts/localnet-name.ts AGAINST THE CURRENT CONTRACTS.
//
// The script needs a live node (MyLocalTon), so it cannot run here. This file
// reproduces its LOGIC message-for-message in sandbox — the same bodies, the
// same funding formula, the same attestation arguments, the same post-mint
// record write, the same three walk models — and asserts what the real node
// would answer.
//
// The specific questions asked (JOB 3):
//   P1  is the reveal funded with the CORRECT ops budget, or a stale constant
//       (the R25-B4 class)?
//   P2  does the funding formula survive the script's own YEARS env var?
//   P3  is `commitMinDelay` waited out correctly?
//   P4  is the attestation R24-1-shaped: boundSender, purpose byte, policyHash?
//   P5  does it write the wallet record after the mint (JOB 2's lesson)?
//   P6  do the three walk models the script prints actually pass?
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    deployStack, GRAM, Stack, exitOrRefusal, wireCollection, registerOps,
    rejectionReason,
} from '../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, DEFAULT_PRICES, RENEWAL_PRICES, ATT_PURPOSE,
    DEFAULT_COMMIT_MIN_DELAY, MAX_NAME_BYTES,
} from '../../wrappers/EmojiRegistrarV4';
import { walletRecordCell, CATEGORY_WALLET } from '../../wrappers/EmojiResolverV2';
import { itemSetRecordBody } from '../../wrappers/EmojiNft';
import { normalizeEmojiName } from '../../wrappers/normalization';

// ---- the script's own constants, mirrored verbatim from scripts/localnet-name.ts
const PRICE_TABLE: Record<number, bigint> = {
    2: DEFAULT_PRICES.p2, 3: DEFAULT_PRICES.p3, 4: DEFAULT_PRICES.p4,
    5: DEFAULT_PRICES.p5, 6: DEFAULT_PRICES.p67, 7: DEFAULT_PRICES.p67,
};
// R25-L1 FIXED. The script now carries the numYears term:
//     const SEND = price + BigInt(max(0, YEARS-1)) * renewal + toNano('3')
// The old flat `price + toNano('3')` is kept below as `scriptSendOld` so the
// regression stays pinned: P2 proves the old one is short and the new one is not,
// on the same chain, in the same test.
const scriptSend = (units: number, years = 1) =>
    (PRICE_TABLE[units] ?? DEFAULT_PRICES.p67)
    + BigInt(Math.max(0, years - 1)) * (RENEWAL_PRICES[units] ?? RENEWAL_PRICES[7])
    + toNano('3');
/** the pre-R25-L1 formula, retained as the negative control */
const scriptSendOld = (units: number) => (PRICE_TABLE[units] ?? DEFAULT_PRICES.p67) + toNano('3');
/** scripts/localnet-name.ts — `await sleep(65000)` */
const SCRIPT_WAIT = 65;
/** scripts/localnet-name.ts — `Date.now()/1000 + SIG_WINDOW_DEFAULT` (R25-L5: was 3600) */
const SCRIPT_SIG_WINDOW = 1800;
/** emoji_registrar_v4.tolk MAX_SIG_WINDOW — the on-chain ceiling */
const MAX_SIG_WINDOW = 3600;

const NAME2 = '\u{1F680}\u{1F319}';                     // 🚀🌙, the usage example
const Z = Buffer.from([0]);
const NEXT = 0xba93, SMC = 0x9fd3;

async function resolveAt(s: Stack, at: Address, bytes: Buffer) {
    const r = await s.bc.runGetMethod(at, 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(bytes).endCell() } as any,
        { type: 'int', value: CATEGORY_WALLET } as any,
    ]);
    const bits = r.stackReader.readNumber();
    const c = r.stackReader.readCellOpt();
    let tag = 0; let addr: Address | null = null;
    if (c) {
        const p = c.beginParse();
        if (p.remainingBits >= 16) tag = p.loadUint(16);
        if (p.remainingBits >= 267) addr = p.loadAddress();
    }
    return { bits, tag, addr, cell: c };
}

/** scripts/localnet-name.ts:248 `walk()`, transplanted onto sandbox get-methods. */
async function walk(s: Stack, label: string, start: Address, query: Buffer, me: Address) {
    let at = start, rest = query;
    const trace: string[] = [];
    for (let hop = 1; hop <= 6; hop++) {
        const r = await resolveAt(s, at, rest);
        trace.push(`hop${hop} bits=${r.bits} tag=${r.tag ? '0x' + r.tag.toString(16) : 'none'}`);
        if (r.bits <= 0) { console.log(`  ${label}: FAIL (${trace.join(' ')}) NOT FOUND`); return false; }
        if (r.bits > rest.length * 8) { console.log(`  ${label}: FAIL over-claim`); return false; }
        if (r.bits === rest.length * 8) {
            const ok = r.tag === SMC && r.addr !== null && r.addr.equals(me);
            console.log(`  ${label}: ${ok ? 'PASS' : 'FAIL'} (${trace.join(' ')})`);
            return ok;
        }
        if (r.tag !== NEXT || !r.addr) { console.log(`  ${label}: FAIL partial`); return false; }
        rest = rest.subarray(r.bits / 8); at = r.addr;
    }
    return false;
}

/** The script's registration leg, byte-for-byte. Returns the reveal result. */
async function scriptRegister(s: Stack, buyer: SandboxContract<TreasuryContract>,
                              name: string, units: number, years: number, send: bigint) {
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    const salt = BigInt('0x' + Buffer.from(name + ':localnet').toString('hex').slice(0, 32).padEnd(32, '0'));
    const rc = await buyer.send({ to: s.registrar, value: toNano('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    expect(exitOrRefusal(rc, s.registrar)).toBe(0);
    // the script's `await sleep(65000)`
    s.bc.now = (s.bc.now as number) + SCRIPT_WAIT;
    const sigValidUntil = (s.bc.now as number) + SCRIPT_SIG_WINDOW;
    const rr = await buyer.send({ to: s.registrar, value: send, sendMode: 1,
        body: revealBody({
            nameHash, salt, emojiCount: units, numYears: years, newOwner: buyer.address,
            name, content, sigValidUntil,
            // scripts/localnet-name.ts:167 — positional args exactly as the script
            // passes them: (…, registrar, boundSender) with policyHash/purpose left
            // to their wrapper defaults (0n / ATT_PURPOSE.reveal).
            signature: signAttestationV2(nameHash, units, content, s.signer.secretKey,
                sigValidUntil, s.registrar, buyer.address),
        }) });
    return { nameHash, rr, item: s.itemAddr(nameHash) };
}

describe('R25/P — scripts/localnet-name.ts, logic dry-run', () => {
    it('P1. the reveal funding formula vs the contract\'s OWN quote, every tier + the longest name', async () => {
        const s = await deployStack({ withCollection: true, withResolver: false, fund: '200' });
        await wireCollection(s as any);
        const rows: string[] = [];
        let worst = 0n;
        for (const [units, sample] of [[2, '\u{1F680}\u{1F319}'], [3, '\u{1F680}\u{1F319}\u{1F984}'],
                                       [4, '\u{1F680}\u{1F319}\u{1F984}\u{1F438}'],
                                       [5, '\u{1F680}\u{1F319}\u{1F984}\u{1F438}\u{1F436}'],
                                       [6, '\u{1F680}\u{1F319}\u{1F984}\u{1F438}\u{1F436}\u{1F431}'],
                                       [7, '\u{1F680}\u{1F319}\u{1F984}\u{1F438}\u{1F436}\u{1F431}\u{1F98A}']] as const) {
            const bytes = Buffer.byteLength(sample as string, 'utf8');
            const ops = await registerOps(s.bc, s.registrar, sample as string);
            const price = PRICE_TABLE[units as number];
            const need = price + ops;
            const send = scriptSend(units as number);
            rows.push(`  tier ${units} (${bytes}B): contract needs ${Number(need) / 1e9}`
                + `  script sends ${Number(send) / 1e9}  margin ${Number(send - need) / 1e9}`);
            expect(send).toBeGreaterThanOrEqual(need);
            if (send - need > 0n && (worst === 0n || send - need < worst)) worst = send - need;
        }
        // and the very longest name the chain will take (110 bytes -> 0.868 ops)
        const LONG = '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}'.repeat(4);
        expect(Buffer.byteLength(LONG, 'utf8')).toBe(100);
        const opsLong = await registerOps(s.bc, s.registrar, LONG);
        const needLong = DEFAULT_PRICES.p4 + opsLong;
        rows.push(`  100-byte tier-4 name: contract needs ${Number(needLong) / 1e9}`
            + `  script sends ${Number(scriptSend(4)) / 1e9}`);
        console.log('P1 funding table (collection WIRED):\n' + rows.join('\n'));
        console.log(`P1 tightest margin across the table = ${Number(worst) / 1e9} GRAM`);
        expect(scriptSend(4)).toBeGreaterThanOrEqual(needLong);
        // SOUND: `price + 3` is a generous over-fund, not a mirrored constant. The
        // R25-B4 defect (a stale 0.118 + 0.002/byte formula) is NOT present here.
    }, 600_000);

    it('P2. R25-L1: the YEARS term — old formula SHORT, fixed formula funds', async () => {
        const s = await deployStack({ withCollection: true, withResolver: false, fund: '200' });
        await wireCollection(s as any);
        const buyer = await s.bc.treasury('p2buyer', { balance: toNano('100000') });
        const table: string[] = [];
        for (const units of [2, 3, 4, 5, 6]) {
            const ops = await registerOps(s.bc, s.registrar, '\u{1F680}'.repeat(units));
            const need = PRICE_TABLE[units] + RENEWAL_PRICES[units] + ops;   // YEARS=2
            const old = scriptSendOld(units);
            const now = scriptSend(units, 2);
            table.push(`  YEARS=2 tier ${units}: needs ${(Number(need) / 1e9).toFixed(3)}`
                + `  old ${(Number(old) / 1e9).toFixed(3)} ${old >= need ? 'ok ' : 'SHORT'}`
                + `  fixed ${(Number(now) / 1e9).toFixed(3)} ${now >= need ? 'ok' : 'SHORT'}`);
            // the fix must fund every tier at YEARS=2
            expect(now, `fixed formula must fund tier ${units} at YEARS=2`).toBeGreaterThanOrEqual(need);
        }
        console.log('P2 YEARS=2 funding, old vs fixed:\n' + table.join('\n'));

        // the OLD formula, end to end, is still proved short — this is the regression
        const { nameHash, rr } = await scriptRegister(s, buyer, NAME2, 2, 2, scriptSendOld(2));
        const reason = rejectionReason(rr, buyer.address);
        console.log(`P2 YEARS=2 reveal of ${NAME2}: refusal=${reason} (406 = ERR_INSUFFICIENT_PAYMENT)`);
        expect(reason).toBe(406);
        // and the script's own success probe then reports the name unregistered,
        // with a die() message that blames the SIGNER KEY
        // the script's own `isRegistered()` = runMethod('ownerOf').stack.readAddress()
        // inside a try/catch — an unregistered name answers addr_none, which
        // `readAddress()` throws on, so the script reports "not registered".
        let scriptSaysRegistered = true;
        try {
            const oc = await s.bc.runGetMethod(s.registrar, 'ownerOf',
                [{ type: 'int', value: nameHash } as any]);
            oc.stackReader.readAddress();
        } catch { scriptSaysRegistered = false; }
        console.log(`P2 after the refund the script's isRegistered() = ${scriptSaysRegistered};`
            + ` it then die()s blaming the SIGNER KEY (localnet-name.ts:172-174)`);
        expect(scriptSaysRegistered).toBe(false);

        // and the FIXED formula buys the same two-year term on a clean chain
        const s2 = await deployStack({ withCollection: true, withResolver: false, fund: '200' });
        await wireCollection(s2 as any);
        const b2 = await s2.bc.treasury('p2ok', { balance: toNano('100000') });
        const r2 = await scriptRegister(s2, b2, NAME2, 2, 2, scriptSend(2, 2));
        expect(exitOrRefusal(r2.rr, s2.registrar)).toBe(0);
        console.log('P2 YEARS=2 on the FIXED formula: exit 0, registered');

        // the fix must not have broken the default path
        const s3 = await deployStack({ withCollection: true, withResolver: false, fund: '200' });
        await wireCollection(s3 as any);
        const b3 = await s3.bc.treasury('p2y1', { balance: toNano('100000') });
        const r3 = await scriptRegister(s3, b3, NAME2, 2, 1, scriptSend(2, 1));
        expect(exitOrRefusal(r3.rr, s3.registrar)).toBe(0);
        expect(scriptSend(2, 1)).toBe(scriptSendOld(2));   // YEARS=1 is unchanged, by construction
        console.log('P2 YEARS=1 (the default): exit 0, and identical to the old formula');
    }, 600_000);

    it('P2b. STATIC: the script source carries the numYears term and the 1800 s window', () => {
        const src = readFileSync('scripts/localnet-name.ts', 'utf-8');
        // R25-L1 — the funding line must multiply by (YEARS - 1)
        expect(src).toMatch(/const SEND = price \+ BigInt\(Math\.max\(0, YEARS - 1\)\) \* renewal/);
        // R25-L2 — the missing-seed guard, which the five r16 scripts already had
        expect(src).toMatch(/no signer seed\./);
        // R25-L3 — poll for the item instead of a flat sleep before SetRecord
        expect(src).toMatch(/waiting for the mint to reach the item/);
        // R25-L5 — half the on-chain ceiling, not the ceiling itself
        expect(src).toContain('+ SIG_WINDOW_DEFAULT');
        expect(src).not.toMatch(/Date\.now\(\) \/ 1000\) \+ 3600/);
    });

    it('P3+P4. commitMinDelay, the 65 s wait, and the R24-1 attestation shape', async () => {
        const s = await deployStack({ withCollection: true, withResolver: false, fund: '200' });
        await wireCollection(s as any);
        const buyer = await s.bc.treasury('p3buyer', { balance: toNano('100000') });

        // P3a — what the chain actually requires, read rather than mirrored
        const ct = await s.bc.runGetMethod(s.registrar, 'commitTiming', []);
        const minDelay = ct.stackReader.readNumber();
        const maxAge = ct.stackReader.readNumber();
        console.log(`P3 chain commitMinDelay=${minDelay}s maxAge=${maxAge}s;`
            + ` script sleeps ${SCRIPT_WAIT}s (wrapper default ${DEFAULT_COMMIT_MIN_DELAY})`);
        expect(minDelay).toBe(DEFAULT_COMMIT_MIN_DELAY);
        expect(SCRIPT_WAIT).toBeGreaterThan(minDelay);

        // P3b — one second SHORT of the script's wait still clears the gate, so the
        // 5 s of slack absorbs a block-time wobble on MyLocalTon
        const nameHash = regNameHash(NAME2);
        const content = uriSuffixCell(NAME2);
        const salt = BigInt('0x' + Buffer.from(NAME2 + ':localnet').toString('hex').slice(0, 32).padEnd(32, '0'));
        await buyer.send({ to: s.registrar, value: toNano('0.1'),
            body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
        // exactly minDelay: the boundary
        s.bc.now = (s.bc.now as number) + minDelay;
        const sv = (s.bc.now as number) + SCRIPT_SIG_WINDOW;
        const boundary = await buyer.send({ to: s.registrar, value: scriptSend(2), sendMode: 1,
            body: revealBody({ nameHash, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                name: NAME2, content, sigValidUntil: sv,
                signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sv,
                    s.registrar, buyer.address) }) });
        console.log(`P3 reveal at EXACTLY commitMinDelay: exit ${exitOrRefusal(boundary, s.registrar)}`
            + ` (429/434 = too new)`);
        expect(exitOrRefusal(boundary, s.registrar)).toBe(0);

        // P4a — sigValidUntil == now + MAX_SIG_WINDOW is the boundary the script sits on
        const s2 = await deployStack({ withCollection: true, withResolver: false, fund: '200' });
        await wireCollection(s2 as any);
        const b2 = await s2.bc.treasury('p4', { balance: toNano('100000') });
        const r2 = await scriptRegister(s2, b2, NAME2, 2, 1, scriptSend(2));
        expect(exitOrRefusal(r2.rr, s2.registrar)).toBe(0);
        console.log(`P4 sigValidUntil = now + ${SCRIPT_SIG_WINDOW} (SIG_WINDOW_DEFAULT): ACCEPTED,`
            + ` ${MAX_SIG_WINDOW - SCRIPT_SIG_WINDOW}s of clock margin (R25-L5)`);
        // R25-L5: the script used to sit on MAX_SIG_WINDOW exactly. Pin BOTH the
        // ceiling's location and the fact that the script is now safely under it —
        // a node clock behind the host's is what made zero margin a real hazard.
        expect(SCRIPT_SIG_WINDOW).toBeLessThan(MAX_SIG_WINDOW);
        // one second over the CEILING is refused — this is what the margin buys
        const s3 = await deployStack({ withCollection: true, withResolver: false, fund: '200' });
        await wireCollection(s3 as any);
        const b3 = await s3.bc.treasury('p4b', { balance: toNano('100000') });
        const nh3 = regNameHash(NAME2), c3 = uriSuffixCell(NAME2);
        const salt3 = BigInt('0x' + Buffer.from(NAME2 + ':localnet').toString('hex').slice(0, 32).padEnd(32, '0'));
        await b3.send({ to: s3.registrar, value: toNano('0.1'),
            body: commitBody(commitmentHash(nh3, salt3, b3.address)) });
        s3.bc.now = (s3.bc.now as number) + SCRIPT_WAIT;
        const over = (s3.bc.now as number) + MAX_SIG_WINDOW + 1;
        const rOver = await b3.send({ to: s3.registrar, value: scriptSend(2), sendMode: 1,
            body: revealBody({ nameHash: nh3, salt: salt3, emojiCount: 2, numYears: 1,
                newOwner: b3.address, name: NAME2, content: c3, sigValidUntil: over,
                signature: signAttestationV2(nh3, 2, c3, s3.signer.secretKey, over,
                    s3.registrar, b3.address) }) });
        console.log(`P4 sigValidUntil = now + ${MAX_SIG_WINDOW + 1}: refusal ${rejectionReason(rOver, b3.address)}`
            + ` (425 = ERR_SIG_EXPIRED) — the ceiling the old +3600 sat exactly on`);
        expect(rejectionReason(rOver, b3.address)).toBe(425);

        // P4b — the binding really is the payer, and the purpose really is `reveal`
        const s4 = await deployStack({ withCollection: true, withResolver: false, fund: '200' });
        await wireCollection(s4 as any);
        const payer = await s4.bc.treasury('payer', { balance: toNano('100000') });
        const other = await s4.bc.treasury('other', { balance: toNano('100000') });
        const nh4 = regNameHash(NAME2), c4c = uriSuffixCell(NAME2);
        const salt4 = 12345n;
        await payer.send({ to: s4.registrar, value: toNano('0.1'),
            body: commitBody(commitmentHash(nh4, salt4, payer.address)) });
        s4.bc.now = (s4.bc.now as number) + SCRIPT_WAIT;
        const sv4 = (s4.bc.now as number) + SCRIPT_SIG_WINDOW;
        // wrong bound sender
        const bad = await payer.send({ to: s4.registrar, value: scriptSend(2), sendMode: 1,
            body: revealBody({ nameHash: nh4, salt: salt4, emojiCount: 2, numYears: 1,
                newOwner: payer.address, name: NAME2, content: c4c, sigValidUntil: sv4,
                signature: signAttestationV2(nh4, 2, c4c, s4.signer.secretKey, sv4,
                    s4.registrar, other.address) }) });
        expect(rejectionReason(bad, payer.address)).toBe(402);
        // wrong purpose byte
        const badP = await payer.send({ to: s4.registrar, value: scriptSend(2), sendMode: 1,
            body: revealBody({ nameHash: nh4, salt: salt4, emojiCount: 2, numYears: 1,
                newOwner: payer.address, name: NAME2, content: c4c, sigValidUntil: sv4,
                signature: signAttestationV2(nh4, 2, c4c, s4.signer.secretKey, sv4,
                    s4.registrar, payer.address, 0n, ATT_PURPOSE.adminMint) }) });
        expect(rejectionReason(badP, payer.address)).toBe(402);
        // the script's exact call — no policyHash, no purpose, boundSender = payer
        const good = await payer.send({ to: s4.registrar, value: scriptSend(2), sendMode: 1,
            body: revealBody({ nameHash: nh4, salt: salt4, emojiCount: 2, numYears: 1,
                newOwner: payer.address, name: NAME2, content: c4c, sigValidUntil: sv4,
                signature: signAttestationV2(nh4, 2, c4c, s4.signer.secretKey, sv4,
                    s4.registrar, payer.address) }) });
        console.log('P4 boundSender=other -> 402; purpose=adminMint -> 402;'
            + ` the script's own call -> exit ${exitOrRefusal(good, s4.registrar)}`);
        expect(exitOrRefusal(good, s4.registrar)).toBe(0);
        // and the deployed policy hash really is 0, which is what the script assumes
        const phr = (await s4.bc.runGetMethod(s4.registrar, 'normalizationPolicy', [])).stackReader; const ph = phr.readBigNumber();
        console.log(`P4 normalizationPolicy() on a stock deploy = ${ph}`
            + ` — the script signs with policyHash 0n`);
        expect(ph).toBe(0n);
    }, 900_000);

    it('P5+P6. the record write after the mint, then the three walk models the script prints', async () => {
        const s = await deployStack({ withCollection: true, withResolver: false, fund: '200' });
        await wireCollection(s as any);
        const me = await s.bc.treasury('p5', { balance: toNano('100000') });
        const { item, rr } = await scriptRegister(s, me, NAME2, 2, 1, scriptSend(2));
        expect(exitOrRefusal(rr, s.registrar)).toBe(0);

        // P5a — the script's `hasRecord` probe, byte-for-byte (the item's self byte)
        const pre = await resolveAt(s, item, Z);
        console.log(`P5 hasRecord probe before the write: bits=${pre.bits} cell=${pre.cell === null ? 'null' : 'set'}`);
        expect(pre.cell).toBeNull();          // -> the script takes the write branch

        // P5b — the write itself, on the ITEM (not the resolver)
        const w = await me.send({ to: item, value: toNano('0.1'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(me.address) }) });
        expect(exitOrRefusal(w, item)).toBe(0);
        const post = await resolveAt(s, item, Z);
        console.log(`P5 after the write: bits=${post.bits} tag=0x${post.tag.toString(16)}`
            + ` addr=${post.addr?.toString().slice(0, 12)}…`);
        expect(post.tag).toBe(SMC);
        expect(post.addr!.toString()).toBe(me.address.toString());

        // P6 — the three models, run exactly as the script's walk() runs them
        const LBL = Buffer.from(NAME2, 'utf8');
        const a = await walk(s, 'MODEL A  \\0<label>\\0        ', s.collection, Buffer.concat([Z, LBL, Z]), me.address);
        const b = await walk(s, 'MODEL B  \\0emoji\\0<label>\\0 ', s.collection,
            Buffer.concat([Z, Buffer.from('emoji'), Z, LBL, Z]), me.address);
        const c = await walk(s, 'MODEL C  <label>\\0          ', s.collection, Buffer.concat([LBL, Z]), me.address);
        expect(a && b && c).toBe(true);
    }, 900_000);

    it('P7. the script\'s printed error table is stale in one place (110 vs 111)', () => {
        // scripts/localnet-name.ts:135 — `451: 'over the 111-byte budget'`.
        // R24-3 moved the ceiling to 110; 111 is the number R25-9 is about.
        expect(MAX_NAME_BYTES).toBe(110);
        const N111 = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'.repeat(3)
            + '\u{1F468}\u{200D}\u{2764}\u{FE0F}\u{200D}\u{1F48B}\u{200D}\u{1F468}';
        expect(Buffer.byteLength(N111, 'utf8')).toBe(111);
        // the script would never even reach checkName for this one: normalizeEmojiName
        // refuses it first at line 58, with reason `too_long`.
        const n = normalizeEmojiName(N111);
        console.log(`P7 normalizeEmojiName(111 bytes) -> ok=${n.ok} reason=${(n as any).reason}`
            + ` (so the 451 message text is cosmetic, but it is wrong)`);
        expect(n.ok).toBe(false);
    });

    it('P8. the post-mint write races the mint: a SetRecord that lands on an UNINIT item', async () => {
        // scripts/localnet-name.ts:207 sends SetRecord to `ITEM` after only
        // `sleep(6000)`. On a real node the mint is registrar -> collection ->
        // item, three extra blocks after the reveal. If the write arrives first
        // the item is not deployed, and this is what happens.
        const s = await deployStack({ withCollection: true, withResolver: false, fund: '200' });
        await wireCollection(s as any);
        const me = await s.bc.treasury('p8', { balance: toNano('100000') });
        const unminted = s.itemAddr(regNameHash('\u{1F984}\u{1F98A}'));
        // the script's `hasRecord` probe against an uninit item: throws -> caught
        // -> returns false -> the script takes the WRITE branch
        let probeThrew = false;
        try {
            const r = await s.bc.runGetMethod(unminted, 'dnsresolve', [
                { type: 'slice', cell: beginCell().storeBuffer(Z).endCell() } as any,
                { type: 'int', value: CATEGORY_WALLET } as any]);
            if (r.exitCode !== 0) probeThrew = true;
        } catch { probeThrew = true; }
        console.log(`P8 hasRecord probe on an UNINIT item: ${probeThrew ? 'throws (script reads "no record")' : 'answers'}`);
        expect(probeThrew).toBe(true);

        const w = await me.send({ to: unminted, value: toNano('0.1'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(me.address) }) });
        const acct = await s.bc.getContract(unminted);
        const bounced = w.transactions.some((t: any) =>
            [...(t.outMessages?.values?.() ?? [])].some((m: any) => m.info?.bounced === true));
        console.log(`P8 SetRecord to an UNINIT item: account state = ${(acct.accountState as any)?.type ?? 'none'},`
            + ` bounced = ${bounced}`);
        // the record did NOT land, so the script's read-back fails and it die()s
        // with a message listing 418/401/406/417 — none of which is the cause.
        let stillEmpty = false;
        try {
            const r2 = await s.bc.runGetMethod(unminted, 'dnsresolve', [
                { type: 'slice', cell: beginCell().storeBuffer(Z).endCell() } as any,
                { type: 'int', value: CATEGORY_WALLET } as any]);
            r2.stackReader.readNumber();
            stillEmpty = r2.stackReader.readCellOpt() === null;
        } catch { stillEmpty = true; }
        expect(stillEmpty).toBe(true);
        console.log('P8 => the write is lost and the die() text names none of the real causes');
    }, 600_000);
});
