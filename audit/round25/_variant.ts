// R25-A — compile a VARIANT of a contract from source, with textual constant
// substitutions applied, so a proposed constant change can be DRIVEN rather than
// argued about. Nothing here is shipped: the variant boc lives only in memory,
// `build/` is never written, and every substitution is asserted to have hit.
import { runTolkCompiler } from '@ton/tolk-js';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Cell } from '@ton/core';

export interface Sub { from: string; to: string }

const cache = new Map<string, { code: Cell; hash: string }>();

export async function variant(target: string, subs: Sub[]): Promise<{ code: Cell; hash: string }> {
    const key = target + '|' + subs.map(s => s.from + '=>' + s.to).join('|');
    const hit = cache.get(key);
    if (hit) return hit;
    const res = await runTolkCompiler({
        entrypointFileName: `contracts/${target}.tolk`,
        fsReadCallback: (path: string) => {
            const p = path.startsWith('@stdlib/')
                ? join('node_modules/@ton/tolk-js/dist/tolk-stdlib', path.slice(8) + (path.endsWith('.tolk') ? '' : '.tolk'))
                : path;
            let src = readFileSync(p, 'utf-8');
            if (p === `contracts/${target}.tolk`) {
                for (const s of subs) {
                    const n = src.split(s.from).length - 1;
                    if (n !== 1) throw new Error(`substitution "${s.from}" hit ${n} times in ${p}, expected exactly 1`);
                    src = src.split(s.from).join(s.to);
                }
            }
            return src;
        },
    });
    if ((res as any).status !== 'ok') throw new Error(`variant compile failed: ${(res as any).message}`);
    const out = { code: Cell.fromBase64((res as any).codeBoc64), hash: (res as any).codeHashHex.slice(0, 16) };
    cache.set(key, out);
    return out;
}
