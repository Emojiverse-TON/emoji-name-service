// exploratory: what does the CHAIN admit that renders identically to something else?
import { beginCell, Cell, Address } from '@ton/core';
import { deployStack, nameCell, ITEM_CODE } from '../../../tests/_fixture';
import { normalizeEmojiName } from '../../../wrappers/normalization';
import { sha, B, hex } from './_corpus';

const s = await deployStack({});
const L = (x: string) => beginCell().storeBuffer(Buffer.from(x, 'utf-8')).endCell();

async function chk(nm: string, count: number) {
    try {
        const r = await s.bc.runGetMethod(s.registrar, 'checkName',
            [{ type: 'cell', cell: nameCell(nm) } as any, { type: 'int', value: BigInt(count) } as any]);
        return r.exitCode === 0 ? `OK units=${Number((r.stack[0] as any).value)}` : `exit ${r.exitCode}`;
    } catch (e: any) { return `throw ${e?.exitCode ?? e?.message}`; }
}
async function units(nm: string) {
    try {
        const r = await s.bc.runGetMethod(s.registrar, 'emojiUnitsOf', [{ type: 'cell', cell: nameCell(nm) } as any]);
        return r.exitCode === 0 ? Number((r.stack[0] as any).value) : `exit ${r.exitCode}`;
    } catch (e: any) { return `throw ${e?.exitCode}`; }
}

const cases: [string, string][] = [
    ['bare heart (no VS-16)', '❤'],
    ['canonical heart', '❤️'],
    ['heart + 2x VS-16', '❤️️'],
    ['heart + 5x VS-16', '❤' + '️'.repeat(5)],
    ['rocket', '\u{1F680}'],
    ['rocket + VS-16 (redundant)', '\u{1F680}️'],
    ['rocket + 3x VS-16', '\u{1F680}️️️'],
    ['rocket + VS-15', '\u{1F680}︎'],
    ['keycap 1 canonical', '1️⃣'],
    ['keycap 1 no VS-16', '1⃣'],
    ['keycap 1 double mark', '1️⃣⃣'],
    ['flag US', '\u{1F1FA}\u{1F1F8}'],
    ['3 regional indicators', '\u{1F1FA}\u{1F1F8}\u{1F1F8}'],
    ['non-RGI ZWJ 2 rockets', '\u{1F680}‍\u{1F680}'],
    ['non-RGI ZWJ rocket-rainbow-x3', '\u{1F680}‍\u{1F680}\u{1F308}'],
    ['trailing ZWJ', '\u{1F680}‍'],
    ['leading ZWJ', '‍\u{1F680}'],
    ['ZWJ only', '‍'],
    ['rocket + tag g', '\u{1F680}\u{E0067}'],
    ['rocket + cancel tag', '\u{1F680}\u{E007F}'],
    ['black flag bare', '\u{1F3F4}'],
    ['flag gbeng canonical', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'],
    ['flag + bogus tag string', '\u{1F3F4}\u{E0062}\u{E007F}'],
    ['flag + tags no terminator', '\u{1F3F4}\u{E0067}\u{E0062}'],
    ['(c) bare', '©'],
    ['(c) canonical', '©️'],
    ['smiley + VS16 + ZWJ + VS16', '\u{1F636}‍\u{1F32B}️'],
    ['bare 20E3', '⃣'],
    ['rocket + 20E3', '\u{1F680}⃣'],
];

for (const [label, nm] of cases) {
    const n = normalizeEmojiName(nm);
    const u = await units(nm);
    const c1 = await chk(nm, typeof u === 'number' ? Math.max(u, 1) : 1);
    console.log(
        (label + ' ').padEnd(34, '.'),
        'cp=[' + hex(nm) + ']',
        'bytes=' + Buffer.byteLength(nm),
        '| TS:', n.ok ? `ok cnt=${n.emojiCount} canon=[${hex(n.canonical)}]` : `REJECT ${n.reason}`,
        '| chain units=' + u, '| checkName ' + c1);
}
