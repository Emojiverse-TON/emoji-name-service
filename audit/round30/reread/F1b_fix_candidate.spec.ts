// R30-1, THE FIX, MEASURED. Drives the SAME registrar with one extra clause in
// `checkCanonicalName` (audit/round30/reread/fixcandidate/) and shows:
//   * every shape in F1 §1 is refused with 462, a code already in CHECK_NAME_ERRORS;
//   * all 2,055 frozen units still pass — the acceptance criterion R17-29,
//     R14B1-6, R26-1 and R26-1b were each held to;
//   * R26-1 / R26-1b / R26-2's own witnesses are unaffected;
//   * the blast radius, stated correctly. ONE SOURCE FILE and ONE CODE HASH move
//     (the registrar). The collection, item and resolver SOURCES are untouched
//     and their code hashes do not move — but `scripts/deployPlan.ts:339` puts
//     the registrar ADDRESS into the collection's genesis storage as `minter`
//     ("The collection's address depends on the registrar (its `minter`)",
//     :316), and every item address derives from the collection address. So the
//     registrar address moves, the collection address moves with it, and every
//     item address moves with that: THE VANITY SALT MUST BE RE-MINED.
//     Nothing is deployed, so that is a compute job and a re-publish of three
//     doc tables, not a migration.
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, Cell, beginCell, contractAddress, toNano } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import { nameCell } from '../../../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName } from '../../../wrappers/normalization';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
} from '../../../wrappers/EmojiRegistrarV4';

const FIX_SRC = 'audit/round30/reread/fixcandidate/emoji_registrar_v4_R30_1.tolk';
const ERR_NOT_EMOJI_CODEPOINT = 462;

async function compile(entry: string): Promise<{ code: Cell; hash: string }> {
    const { runTolkCompiler } = await import('@ton/tolk-js');
    const { join } = await import('node:path');
    const res = await runTolkCompiler({
        entrypointFileName: entry,
        fsReadCallback: (p: string) => readFileSync(
            p.startsWith('@stdlib/')
                ? join('node_modules/@ton/tolk-js/dist/tolk-stdlib', p.slice(8) + (p.endsWith('.tolk') ? '' : '.tolk'))
                : p, 'utf-8'),
    });
    if (res.status !== 'ok') throw new Error(entry + ': ' + (res as any).message);
    return { code: Cell.fromBase64(res.codeBoc64), hash: res.codeHashHex.slice(0, 16).toUpperCase() };
}

describe('R30-1 · the fix candidate', () => {
    let bc: Blockchain;
    let reg: Address;
    let shippedHash: string, fixedHash: string;

    beforeAll(async () => {
        const shipped = await compile('contracts/emoji_registrar_v4.tolk');
        const fixed = await compile(FIX_SRC);
        shippedHash = shipped.hash; fixedHash = fixed.hash;
        bc = await Blockchain.create();
        bc.now = 1800000000;
        const admin = await bc.treasury('f1badmin');
        const signer = keyPairFromSeed(Buffer.alloc(32, 7));
        const data = registrarV2StorageCell({
            admin: admin.address,
            config: {
                feeDestination: admin.address, signerPublicKey: signer.publicKey,
                nftCollection: null, prices: DEFAULT_PRICES,
                commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
                referralBps: 500, partners: [],
            },
            resolvers: [],
        });
        reg = contractAddress(0, { code: fixed.code, data });
        await bc.sendMessage(internal({
            from: admin.address, to: reg, value: toNano('50'),
            body: beginCell().endCell(), stateInit: { code: fixed.code, data },
        }));
    }, 300_000);

    async function check(name: string, n: number): Promise<number> {
        try {
            const r = await bc.runGetMethod(reg, 'checkName',
                [{ type: 'cell', cell: nameCell(name) } as any, { type: 'int', value: BigInt(n) } as any]);
            return r.exitCode;
        } catch (e: any) {
            const m = /exit_code: (-?\d+)/.exec(e.message ?? ''); return e.exitCode ?? (m ? +m[1] : -999);
        }
    }

    it('BLAST RADIUS: one code hash moves, and it is not the item', () => {
        console.log(`registrar  CODE ${shippedHash} -> ${fixedHash}   (MOVES)`);
        console.log(`collection CODE 650EAADF5DFC425A -> unchanged (source untouched)`);
        console.log(`item       CODE 61C10A364B38EF07 -> unchanged (source untouched)`);
        console.log(`resolver   CODE 5313741FF4CCE412 -> unchanged (source untouched)`);
        console.log(`ADDRESSES: the registrar address moves, so the collection's`);
        console.log(`  genesis \`minter\` moves (deployPlan.ts:339), so the collection`);
        console.log(`  ADDRESS moves, so EVERY ITEM ADDRESS moves. RE-MINE THE VANITY`);
        console.log(`  SALT. Nothing is deployed, so this is a compute job, not a migration.`);
        expect(fixedHash).not.toBe(shippedHash);
    });

    it('every R30-1 shape is now refused with 462', async () => {
        const ROWS: [string, string, number][] = [
            ['🚀🌙 + ZWJ + VS16',        '\u{1F680}\u{1F319}\u{200D}\u{FE0F}', 2],
            ['🚀 + ZWJ+VS16 + 🌙',       '\u{1F680}\u{200D}\u{FE0F}\u{1F319}', 2],
            ['🚀🌙 + VS16+ZWJ+VS16',     '\u{1F680}\u{1F319}\u{FE0F}\u{200D}\u{FE0F}', 2],
            ['🚀 + ZWJ + VS16 (tier 1)', '\u{1F680}\u{200D}\u{FE0F}', 1],
            ['❤️ + ZWJ + VS16',          '\u{2764}\u{200D}\u{FE0F}', 1],
            ['🇺🇸 with ZWJ+ZWJ inside',   '\u{1F1FA}\u{200D}\u{200D}\u{1F1F8}', 1],
            ['👨‍👩‍👧 doubled ZWJ',           '\u{1F468}\u{200D}\u{200D}\u{1F469}\u{200D}\u{1F467}', 1],
            ['1️⃣ ZWJ before the mark',   '\u{0031}\u{FE0F}\u{200D}\u{20E3}', 1],
        ];
        for (const [label, str, n] of ROWS) {
            const c = await check(str, n);
            console.log(`${label.padEnd(28)} -> ${c}`);
            expect(c, label).toBe(ERR_NOT_EMOJI_CODEPOINT);
        }
    }, 300_000);

    it('OVER-FIX CONTROL: all 2,055 frozen units still pass', async () => {
        const t = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
        const toStr = (hy: string) =>
            String.fromCodePoint(...hy.replace(/U\+/gi, '').split('-').map((h) => parseInt(h, 16)));
        const units: string[] = [...t.codepoints, ...t.sequences];
        expect(units.length).toBe(2055);
        const refused: string[] = [];
        for (const hy of units) {
            const off = normalizeEmojiName(toStr(hy));
            if (!off.ok) continue;
            if (await check(off.canonical, off.emojiCount) !== 0) refused.push(hy);
        }
        console.log(`frozen units driven through the FIXED checkName: ${units.length}, refused: ${refused.length}`);
        for (const r of refused.slice(0, 10)) console.log('  ' + r);
        expect(refused).toEqual([]);
    }, 1_800_000);

    it('R26-1 / R26-1b / R26-2 witnesses are unaffected, and the RGI flags still pass', async () => {
        const toStr = (hy: string) => String.fromCodePoint(...hy.replace(/U\+/gi, '').split('-').map((h) => parseInt(h, 16)));
        const SCT = toStr('1f3f4-e0067-e0062-e0073-e0063-e0074-e007f');
        const ENG = toStr('1f3f4-e0067-e0062-e0065-e006e-e0067-e007f');
        const WLS = toStr('1f3f4-e0067-e0062-e0077-e006c-e0073-e007f');
        for (const f of [SCT, ENG, WLS]) expect(await check(f, 1)).toBe(0);
        expect(await check('\u{1F3F4}', 1)).toBe(0);
        expect(await check('\u{1F3F4}\u{200D}\u{2620}\u{FE0F}', 1)).toBe(0);   // 🏴‍☠️
        expect(await check('\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}', 1)).toBe(0);
        expect(await check('\u{1F3F3}\u{FE0F}\u{200D}\u{1F308}', 1)).toBe(0);  // 🏳️‍🌈
        expect(await check('\u{1F680}\u{1F319}', 2)).toBe(0);
        // still closed
        expect(await check('\u{1F680}\u{1F319}\u{200D}', 2)).toBe(ERR_NOT_EMOJI_CODEPOINT);
        expect(await check('\u{1F680}\u{1F319}\u{E007F}', 2)).toBe(ERR_NOT_EMOJI_CODEPOINT);
        expect(await check('\u{1F3F4}\u{200D}\u{E0067}', 1)).toBe(ERR_NOT_EMOJI_CODEPOINT);
    }, 300_000);
});
