// Builds every registrar VARIANT the R31 correction review compares against.
// Each one is a real compiled bytecode, so `audit/round31/verify/_v.ts` names a
// build rather than transcribing a rule.
//
// POST-R31 REPAIR — the `eagerwide` row is new here. That variant
// (8A7A73C00C411464) had no source and no artifact of its own: it existed only
// as `audit/round31/boc/pre/emoji_registrar_v4.boc.b64`, a slot whose own tool
// (`audit/round31/use.sh`) documents as "the PRE-R31 bytecode" and whose sibling
// entries really were pre-R31. So `use.sh pre` installed the eager-wide
// registrar while labelling the run PRE, and `revert.mjs` — which never touched
// the registrar — could not have produced anything else. Now `boc/pre` is
// honestly the pre-R31 tree and the variant lives with the other three.
import { runTolkCompiler } from '@ton/tolk-js';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
async function main() {
  for (const [entry, out] of [
    ['audit/round31/adversarial-registrar/_prepatch/emoji_registrar_v4_prepatch.tolk', 'audit/round31/adversarial-registrar/_prepatch/registrar_prepatch.boc.b64'],
    ['audit/round31/adversarial-registrar/_prepatch/emoji_registrar_v4_shortcircuit.tolk', 'audit/round31/adversarial-registrar/_prepatch/registrar_shortcircuit.boc.b64'],
    ['audit/round31/adversarial-registrar/_prepatch/emoji_registrar_v4_nested.tolk', 'audit/round31/adversarial-registrar/_prepatch/registrar_nested.boc.b64'],
    ['audit/round31/adversarial-registrar/_prepatch/emoji_registrar_v4_variantA.tolk', 'audit/round31/adversarial-registrar/_prepatch/registrar_variantA.boc.b64'],
    ['audit/round31/adversarial-registrar/_prepatch/emoji_registrar_v4_eagerwide.tolk', 'audit/round31/adversarial-registrar/_prepatch/registrar_eagerwide.boc.b64'],
  ] as [string,string][]) {
    const res = await runTolkCompiler({
      entrypointFileName: entry,
      fsReadCallback: (path: string) => {
        const p = path.startsWith('@stdlib/')
          ? join('node_modules/@ton/tolk-js/dist/tolk-stdlib', path.slice(8) + (path.endsWith('.tolk') ? '' : '.tolk'))
          : path;
        return readFileSync(p, 'utf-8');
      },
    });
    if (res.status !== 'ok') { console.error('FAIL', (res as any).message); process.exit(1); }
    writeFileSync(out, res.codeBoc64);
    console.log('ok', out, 'hash=', res.codeHashHex.slice(0, 16));
  }
}
main();
