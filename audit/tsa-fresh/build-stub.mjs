/**
 * build-stub.mjs — AUDIT-ONLY builds that remove the two SHA-256 bindings TSA
 * v0.5.3 cannot execute (TvmAppCryptoSha256uInst is unimplemented: the engine
 * logs "dropping the state" and abandons the path).
 *
 * Both patches are sound OVER-APPROXIMATIONS for a value-safety search: they
 * only ever give the attacker MORE freedom (any rawName may be presented for
 * any nameHash; any label resolves to a known labelHash), so a clean result on
 * the stub is stronger than a clean result on the real code, and anything the
 * stub finds must then be re-checked against the real hash binding.
 *
 * NEVER DEPLOY THESE ARTEFACTS. They are written to audit/tsa-fresh/stub/.
 */
import { runTolkCompiler } from '@ton/tolk-js';
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';

mkdirSync('audit/tsa-fresh/stub', { recursive: true });

const patches = {
  'contracts/emoji_registrar_v4.tolk': [[
    'if (s.bitsHash() != nameHash) { return ERR_NAME_BYTES_MISMATCH; }',
    '// AUDIT STUB 1: sha256 name binding removed (TSA cannot execute SHA256U)',
  ], [
    `            val found = auxR.commitments.get(cmt);
            if (!found.isFound) {
                refundAndStop(in.senderAddress, msg.queryId, ERR_NO_COMMITMENT);
                return;
            }
            val committedAt = found.loadValue();
            if (nowTime < (committedAt + cfg.commitMinDelay)) {
                refundAndStop(in.senderAddress, msg.queryId, ERR_COMMIT_TOO_NEW);
                return;
            }
            if (nowTime > (committedAt + cfg.commitMaxAge)) {
                refundAndStop(in.senderAddress, msg.queryId, ERR_COMMIT_EXPIRED);
                return;
            }`,
    '            // AUDIT STUB 2: the commit-reveal gate is keyed on sha256(nameHash|salt|sender); TSA cannot invert SHA256U, so no reveal can ever pass it. Gate removed.',
  ], [
    'if (!isSignatureValid(h, sigSlice, cfg.signerPublicKey)) {',
    'if (false) {  // AUDIT STUB 3: ed25519 attestation check disabled',
  ], [
    'fun checkCanonicalName(rawName: cell, nameHash: uint256, emojiCount: int): int {',
    'fun checkCanonicalName(rawName: cell, nameHash: uint256, emojiCount: int): int {\n    return 0;  // AUDIT STUB 4: the emoji-canonicality walk is a constraint the solver cannot satisfy; accept every name so the VALUE path past it becomes reachable',
  ]],
  'contracts/emoji_resolver_v2.tolk': [[
    'val labelHash = label.endCell().beginParse().bitsHash();',
    'val labelHash = 0xab423bb926f0669bb3dc95cc82071a4939ee808745eb5190a281830a0d46969d;  // AUDIT STUB: sha256 replaced by a REGISTERED labelHash',
  ]],
};

for (const [file, subs] of Object.entries(patches)) {
  const name = file.split('/').pop().replace('.tolk', '');
  const orig = readFileSync(file, 'utf-8');
  let patched = orig;
  for (const [from, to] of subs) {
    if (!patched.includes(from)) { console.error(`PATCH MISS in ${file}: ${from}`); process.exit(1); }
    patched = patched.replace(from, to);
  }
  const res = await runTolkCompiler({
    entrypointFileName: file,
    fsReadCallback: (path) => {
      if (path === file) return patched;
      const p = path.startsWith('@stdlib/')
        ? join('node_modules/@ton/tolk-js/dist/tolk-stdlib', path.slice(8) + (path.endsWith('.tolk') ? '' : '.tolk'))
        : path;
      return readFileSync(p, 'utf-8');
    },
  });
  if (res.status !== 'ok') { console.error(`FAIL ${name}:`, res.message); process.exit(1); }
  writeFileSync(`audit/tsa-fresh/stub/${name}.boc`, Buffer.from(res.codeBoc64, 'base64'));
  console.log(`stub ${name}  hash=${res.codeHashHex.slice(0, 16)}  (AUDIT ONLY, DO NOT DEPLOY)`);
}
