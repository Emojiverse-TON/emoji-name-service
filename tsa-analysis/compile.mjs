#!/usr/bin/env node
/**
 * compile.mjs — compile a FunC TSA checker to a .boc so it can be used with
 * `tsa-cli custom-checker-compiled`.
 *
 * TSA's own `custom-checker` mode shells out to a `func` binary, which is not
 * present in this sandbox (the installer's download is blocked). The checker
 * API (`tsa_*`) is nothing but ordinary FunC functions carrying reserved
 * method_ids, so any conforming FunC compiler produces an equivalent artefact —
 * we use the WASM compiler already vendored in node_modules.
 *
 *   node tsa-analysis/compile.mjs <checker.fc> <out.boc>
 */
import { compileFunc } from '@ton-community/func-js';
import { readFileSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';

const [, , src, out] = process.argv;
if (!src || !out) {
    console.error('usage: node tsa-analysis/compile.mjs <checker.fc> <out.boc>');
    process.exit(2);
}

const base = dirname(resolve(src));
const res = await compileFunc({
    sources: (p) => readFileSync(p.startsWith('/') ? p : join(base, p), 'utf8'),
    targets: [resolve(src)],
});
if (res.status === 'error') {
    console.error(res.message);
    process.exit(1);
}
writeFileSync(out, Buffer.from(res.codeBoc, 'base64'));
console.log(`compiled ${src} -> ${out} (${Buffer.from(res.codeBoc, 'base64').length} bytes)`);
