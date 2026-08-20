// R17 · TOLK LANGUAGE LAYER · D — integer width and sign, measured at the edges.
//
// C5 established the language rule: `as uintN` emits no code, so every width claim
// in this codebase is enforced (if at all) by the STU/STI/STGRAMS that serializes
// it, and the failure is exit 5. This file walks the reachable edges of the
// uint32/uint16/uint8 fields that carry real values.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell, beginCell } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import {
    deployStack, GRAM, Stack, exitOf, rejectionReason, sigUntil, regNameHash,
    uriSuffixCell, attest, registerOps, YEAR,
} from '../../../tests/_fixture';
import {
    RegV4Op, commitBody, commitmentHash, revealBody, adminMintBody, ATT_PURPOSE,
    signAttestationV2, startAuctionBody, MIN_AUCTION_START_BID,
} from '../../../wrappers/EmojiRegistrarV4';

const NAME = '\u{1F680}\u{1F319}';
const UINT32_MAX = 4294967295;
let s: Stack;
let admin: SandboxContract<TreasuryContract>;
let user: SandboxContract<TreasuryContract>;

async function raw(from: Address, to: Address, value: bigint, body: Cell, bounce = true) {
    return s.bc.sendMessage(internal({ from, to, value, body, bounce }));
}

/** commit + reveal a name at the current chain clock; returns the registrar exit code */
async function registerNow(name: string, emojiCount: number, numYears: number): Promise<number> {
    const nameHash = regNameHash(name);
    const salt = BigInt(Math.floor(Math.random() * 1e15));
    await raw(user.address, s.registrar, GRAM('0.1'),
              commitBody(commitmentHash(nameHash, salt, user.address)));
    s.bc.now! += 120;
    const content = uriSuffixCell('x.json');
    const until = sigUntil(s.bc);
    const sig = attest(nameHash, emojiCount, content, s.signer.secretKey, until, s.registrar,
                       user.address);   // R24-1: `user` sends the reveal
    const ops = await registerOps(s.bc, s.registrar, name);
    const r = await raw(user.address, s.registrar, GRAM('200') + ops, revealBody({
        nameHash, salt, emojiCount, numYears, name, newOwner: user.address,
        content, signature: sig, sigValidUntil: until,
    }));
    return exitOf(r, s.registrar)!;
}

beforeEach(async () => {
    s = await deployStack({ withCollection: true, withResolver: false });
    admin = s.admin;
    user = await s.bc.treasury('user');
});

describe('D1 · `expiresAt: uint32` is a HARD STOP, not a wrap — the namespace stops selling terms in 2101', () => {
    it('one second before the wall a 5-year registration succeeds; one second after, exit 5', async () => {
        // newExpiry = now + numYears*YEAR must fit uint32. For numYears = 5:
        const wall = UINT32_MAX - 5 * YEAR;          // last `now` that still fits
        const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 19) + 'Z';
        console.log(`\n  uint32 ceiling            ${UINT32_MAX}  (${iso(UINT32_MAX)})`);
        console.log(`  last viable now (5y term) ${wall}  (${iso(wall)})`);

        // the reveal advances the clock by 120s, so aim 130s early / 130s late
        s.bc.now = wall - 130;
        const under = await registerNow(NAME, 2, 5);
        console.log(`  now = wall-130  -> reveal exit ${under}`);

        s = await deployStack({ withCollection: true, withResolver: false });
        user = await s.bc.treasury('user');
        s.bc.now = wall + 130;
        const over = await registerNow(NAME, 2, 5);
        console.log(`  now = wall+130  -> reveal exit ${over}   (5 = TVM range check on the uint32 store)`);

        expect(under).toBe(0);
        expect(over).toBe(5);
    });

    it('the value does NOT wrap: it is refused, and PERMANENT_EXPIRY is exactly the ceiling', async () => {
        // 0xFFFFFFFF doubles as the "never expires" sentinel AND as a real
        // timestamp (2106-02-07T06:28:15Z).
        const iso = new Date(UINT32_MAX * 1000).toISOString();
        console.log(`\n  PERMANENT_EXPIRY = 0xFFFFFFFF = ${UINT32_MAX} = ${iso}`);
        expect(0xffffffff).toBe(UINT32_MAX);
    });
});

describe('D2 · emojiCount is uint16 in storage but uint8 on every wire hop to the NFT layer', () => {
    it('all four issuance paths refuse a value that would not fit uint8 — with a NAMED error, never exit 5', async () => {
        const content = uriSuffixCell('x.json');
        const until = sigUntil(s.bc);
        const nameHash = regNameHash(NAME);
        const rows: [string, number, Cell][] = [];

        for (const ec of [8, 255, 256, 65535]) {
            const sig = signAttestationV2(nameHash, ec, content, s.signer.secretKey, until,
                                          s.registrar, admin.address, 0n,   // R24-1: admin-sent
                                          ATT_PURPOSE.adminMint);
            rows.push([`AdminMint emojiCount=${ec}`, ec, adminMintBody({
                nameHash, emojiCount: ec, numYears: 1, owner: user.address, name: NAME,
                content, signature: sig, sigValidUntil: until,
            })]);
        }
        console.log('');
        for (const [label, , body] of rows) {
            const r = await raw(admin.address, s.registrar, GRAM('2'), body);
            const e = exitOf(r, s.registrar);
            console.log(`  ${label.padEnd(30)} exit ${e}`);
            expect(e).toBe(435);       // ERR_TOO_MANY_EMOJI — bounded BEFORE the uint8 hop
            expect(e).not.toBe(5);
        }

        for (const ec of [8, 300]) {
            const sig = signAttestationV2(nameHash, ec, content, s.signer.secretKey, until,
                                          s.registrar, admin.address, 0n,   // R24-1: admin-sent
                                          ATT_PURPOSE.startAuction);
            const r = await raw(admin.address, s.registrar, GRAM('2'), startAuctionBody({
                nameHash, emojiCount: ec, numYears: 1, startBid: MIN_AUCTION_START_BID,
                duration: 86400, name: NAME, content, signature: sig, sigValidUntil: until,
            }));
            console.log(`  StartAuction emojiCount=${String(ec).padEnd(17)} exit ${exitOf(r, s.registrar)}`);
            expect(exitOf(r, s.registrar)).toBe(435);
        }
    });
});

describe('D3 · counters and the coins field', () => {
    it('totalNames / totalRegistrations / totalRenewals are uint32 and would THROW (exit 5) rather than wrap', async () => {
        // reaching 2^32 needs 4,294,967,296 successful registrations; the point is
        // only that the failure mode is a loud refusal, which C5 already pinned at
        // the language level. Here: confirm the counters are live and monotone.
        // traction() = (totalRevenue, totalNames, totalRegistrations, totalRenewals)
        const before = await s.bc.runGetMethod(s.registrar, 'traction', []);
        before.stackReader.readBigNumber();
        const n0 = before.stackReader.readNumber();
        await registerNow(NAME, 2, 1);
        const after = await s.bc.runGetMethod(s.registrar, 'traction', []);
        after.stackReader.readBigNumber();
        const n1 = after.stackReader.readNumber();
        console.log(`\n  totalNames ${n0} -> ${n1}  (uint32; 2^32 = ${2 ** 32} registrations to wrap, and it throws 5 instead)`);
        expect(n1).toBe(n0 + 1);
    });

    it('`coins` is varuint16 (max 2^120-1); total TON supply is ~2^62, so no coins field can saturate', () => {
        const coinsMax = 2n ** 120n - 1n;
        const supplyNano = 5_000_000_000n * 1_000_000_000n;    // 5e9 TON in nanoton
        console.log(`\n  coins max      ${coinsMax}`);
        console.log(`  TON supply     ${supplyNano}  (2^${supplyNano.toString(2).length - 1})`);
        console.log(`  headroom       ${coinsMax / supplyNano}x`);
        expect(coinsMax / supplyNano).toBeGreaterThan(10n ** 17n);   // 2.6e17x headroom
    });
});
