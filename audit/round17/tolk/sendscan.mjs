// R17 / Tolk angle. `createMessage` is annotated @pure in the pinned stdlib
// (node_modules/@ton/tolk-js/dist/tolk-stdlib/common.tolk:1729-1730), and Tolk
// ELIMINATES a @pure call whose result is unused (measured: audit/round17/tolk/README of P6).
// So a message that is built but never `.send()`-ed vanishes silently, with no warning.
// This scan proves every createMessage in the tree reaches a .send().
import { readFileSync } from 'fs';

const FILES = ['emoji_registrar_v4','emoji_resolver_v2','emoji_nft_collection','emoji_nft_item','dns_parent','dns_probe','mock_registrar'];
let total = 0, direct = 0, viaVar = 0, orphan = 0;

for (const f of FILES) {
  const src = readFileSync(`contracts/${f}.tolk`, 'utf8');
  let i = 0;
  while ((i = src.indexOf('createMessage', i)) !== -1) {
    const lineNo = src.slice(0, i).split('\n').length;
    // is this inside a comment line?
    const lineStart = src.lastIndexOf('\n', i) + 1;
    const linePrefix = src.slice(lineStart, i);
    if (linePrefix.trimStart().startsWith('//') || linePrefix.trimStart().startsWith('*')) { i += 13; continue; }
    total++;
    // walk the balanced parens of the call
    const open = src.indexOf('(', i);
    let d = 0, j = open;
    for (; j < src.length; j++) { if (src[j] === '(') d++; else if (src[j] === ')') { d--; if (!d) break; } }
    const after = src.slice(j + 1, j + 40);
    if (/^\s*\.send\s*\(/.test(after)) { direct++; i = j; continue; }
    // assigned to a variable? find `val X = createMessage` / `var X = createMessage`
    const decl = /(?:val|var)\s+(\w+)\s*=\s*$/.exec(src.slice(Math.max(0, i - 60), i));
    if (decl) {
      const v = decl[1];
      // does `v.send(` appear anywhere after, in the same function scope (approximate: next 4000 chars)?
      if (new RegExp(`\\b${v}\\.send\\s*\\(`).test(src.slice(j, j + 4000))) { viaVar++; i = j; continue; }
      console.log(`  ORPHAN ${f}:${lineNo}  val ${v} = createMessage(...) with no ${v}.send() found`);
      orphan++; i = j; continue;
    }
    console.log(`  ORPHAN ${f}:${lineNo}  createMessage(...) not followed by .send() and not bound to a variable`);
    orphan++; i = j;
  }
}
console.log(`\ncreateMessage sites: ${total}   .send() chained: ${direct}   .send() via variable: ${viaVar}   ORPHANED (would be silently deleted): ${orphan}`);

// ---- second half: every stdlib call whose return value is discarded ----
console.log('\n## discarded return values of stdlib mutators/queries');
const MUTATORS = ['\\.set\\(', '\\.delete\\(', '\\.uDictSetRef\\(', '\\.uDictDelete\\(', '\\.uDictSet\\(',
                  '\\.replaceIfExists\\(', '\\.addIfNotExists\\(', 'reserveGramsOnBalance\\('];
for (const f of FILES) {
  const src = readFileSync(`contracts/${f}.tolk`, 'utf8');
  src.split('\n').forEach((l, n) => {
    const t = l.trim();
    if (t.startsWith('//') || t.startsWith('*')) return;
    for (const m of MUTATORS) {
      if (new RegExp(m).test(t) && /;\s*$/.test(t) && !/^(val|var)\s/.test(t) && !/=\s*[a-zA-Z_]/.test(t.split(new RegExp(m))[0])) {
        console.log(`  ${f}:${n + 1}  ${t}`);
        break;
      }
    }
  });
}
