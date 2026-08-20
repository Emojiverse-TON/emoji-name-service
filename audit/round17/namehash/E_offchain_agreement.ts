/**
 * R17 / name→hash→index→resolution — SWEEP E.
 *
 * Every off-chain preprocessor in the repo, plus the standards-track pipelines a
 * real wallet/browser puts a hostname through, measured against the ONE byte
 * string the chain hashes. Plain tsx: pure TS, no chain.
 */
import { domainToASCII, domainToUnicode } from 'node:url';
import { normalizeEmojiName, canonicalNameHash, MAX_NAME_BYTES } from '../../../wrappers/normalization';
import { regNameHash, nameCell, encodeUriSuffix } from '../../../wrappers/EmojiRegistrarV4';
import { nameHash as nftNameHash } from '../../../wrappers/EmojiNft';
import { toInternalName } from '../../../wrappers/tonDnsClient';
import { matchEmojiZone, BASE_FORMAT, EMOJI_ZONE } from '../../../integration/emojiZone';
import { segmentUnits } from '../../../scripts/segment-reference';
import { corpusUnits, sha, hex, B } from './_corpus';

const units = corpusUnits();
const canon: string[] = [];
for (const u of units) { const n = normalizeEmojiName(u); if (n.ok) canon.push(n.canonical); }
const names = [...new Set(canon)];
console.log(`# SWEEP E — ${units.length} frozen units -> ${names.length} distinct canonical names\n`);

// ---------------------------------------------------------------- 1. hash sites
let tsDiverge = 0;
for (const n of names) {
    const a = regNameHash(n), b = canonicalNameHash(n), c = nftNameHash(n), d = sha(n);
    if (a !== d || b !== d || c !== d) { tsDiverge++; if (tsDiverge < 5) console.log('  ! TS hash divergence', hex(n)); }
}
console.log(`1. TS hash sites (regNameHash / canonicalNameHash / EmojiNft.nameHash / sha256): ${tsDiverge} divergences`);

// ------------------------------------------------- 2. segment-reference mirror
let segDiverge = 0, segNull = 0;
for (const n of names) {
    const want = normalizeEmojiName(n).emojiCount;
    const got = segmentUnits(Buffer.from(n, 'utf-8'));
    if (got === null) { segNull++; continue; }
    if (got !== want) { segDiverge++; if (segDiverge < 5) console.log('  ! segmentUnits', hex(n), got, want); }
}
console.log(`2. scripts/segment-reference vs normalizer: ${segDiverge} count divergences, ${segNull} nulls`);

// ------------------------------------------------------------- 3. idempotence
let notIdem = 0;
for (const n of names) { const r = normalizeEmojiName(n); if (!r.ok || r.canonical !== n) notIdem++; }
console.log(`3. normalizeEmojiName idempotent on its own output: ${notIdem} failures`);

// ------------------------------------------------ 4. toInternalName round trip
let internalBad = 0;
for (const n of names) {
    const want = Buffer.concat([Buffer.from('ton\0emojiverse\0', 'utf-8'), Buffer.from(n, 'utf-8'), Buffer.from([0])]);
    if (!toInternalName(`${n}.emojiverse.ton`).equals(want)) internalBad++;
}
console.log(`4. tonDnsClient.toInternalName preserves the exact name bytes: ${internalBad} failures`);

// -------------------------------------------------------- 5. matchEmojiZone
let zoneMiss = 0; const zoneMissEx: string[] = [];
for (const n of names) {
    const m = matchEmojiZone(`${n}.emoji`);
    if (!m || m.base !== n) { zoneMiss++; if (zoneMissEx.length < 6) zoneMissEx.push(hex(n)); }
}
console.log(`5. matchEmojiZone("<name>.emoji") returns the name verbatim: ${zoneMiss} failures`);
if (zoneMiss) console.log('     e.g.', zoneMissEx.join(' | '));
// R16-8 regression check
const upper = matchEmojiZone('\u{1F680}\u{1F319}.EMOJI');
const trailingDot = matchEmojiZone('\u{1F680}\u{1F319}.emoji.');
const spaced = matchEmojiZone('  \u{1F680}\u{1F319}.emoji  ');
console.log(`   R16-8 uppercase suffix ".EMOJI"  -> ${upper ? 'matched' : 'REJECTED (unfixed)'}`);
console.log(`   trailing root dot ".emoji."      -> ${trailingDot ? 'matched' : 'rejected'}`);
console.log(`   surrounding whitespace           -> ${spaced ? 'matched' : 'rejected'}`);

// ------------------------------------------------------- 6. encodeUriSuffix
let uriBad = 0;
for (const n of names) {
    const enc = encodeUriSuffix(n);
    if (decodeURIComponent(enc) !== n) { uriBad++; if (uriBad < 4) console.log('  ! uri', hex(n), enc); }
}
console.log(`6. encodeUriSuffix round-trips through decodeURIComponent: ${uriBad} failures`);

// ------------------------------- 7. UTS-46 / IDNA — what a URL pipeline does
let idnaStrip = 0, idnaReject = 0, idnaKeep = 0;
const stripEx: string[] = [], rejEx: string[] = [];
for (const n of names) {
    let a = '';
    try { a = domainToASCII(`${n}.emoji`); } catch { a = ''; }
    if (a === '') { idnaReject++; if (rejEx.length < 4) rejEx.push(hex(n)); continue; }
    const back = domainToUnicode(a).replace(/\.emoji$/, '');
    if (back === n) { idnaKeep++; }
    else { idnaStrip++; if (stripEx.length < 4) stripEx.push(`${hex(n)} -> ${hex(back)}`); }
}
console.log(`\n7. UTS-46 / IDNA (node:url, i.e. ICU — the same table browsers use)`);
console.log(`   byte-preserved ......... ${idnaKeep}`);
console.log(`   SILENTLY REWRITTEN ..... ${idnaStrip}   ${stripEx.join('  |  ')}`);
console.log(`   REJECTED outright ...... ${idnaReject}   ${rejEx.join('  |  ')}`);

// --------------------- 8. how many canonical names carry a selector at all
const withVS16 = names.filter(n => n.includes('️')).length;
const withZWJ  = names.filter(n => n.includes('‍')).length;
const withTag  = names.filter(n => /[\u{E0020}-\u{E007F}]/u.test(n)).length;
console.log(`\n8. canonical corpus shape: VS-16 ${withVS16} · ZWJ ${withZWJ} · tag ${withTag} · plain ${names.length - withVS16 - withZWJ - withTag}`);

// ------------- 9. the unqualified spelling: does it differ, and does it exist
let strippable = 0;
for (const n of names) {
    if (!n.includes('️')) continue;
    const bare = n.replace(/️/gu, '');
    if (bare !== n && sha(bare) !== sha(n)) strippable++;
}
console.log(`9. names whose VS-16-stripped spelling is a DIFFERENT hash: ${strippable}`);

// ------------------------------ 10. NFC / NFD / NFKC over the whole corpus
let nfcMove = 0, nfdMove = 0, nfkcMove = 0;
for (const n of names) {
    if (n.normalize('NFC') !== n) nfcMove++;
    if (n.normalize('NFD') !== n) nfdMove++;
    if (n.normalize('NFKC') !== n) nfkcMove++;
}
console.log(`10. Unicode normalization forms that MOVE a canonical name: NFC ${nfcMove} · NFD ${nfdMove} · NFKC ${nfkcMove}`);

// --------------------------------- 11. R16-9: production-install loadability
import { readFileSync } from 'fs';
const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url).pathname, 'utf-8'));
const dep = pkg.dependencies?.['unicode-emoji-json'];
const dev = pkg.devDependencies?.['unicode-emoji-json'];
console.log(`\n11. R16-9 — 'unicode-emoji-json' in dependencies=${dep ?? 'NO'} devDependencies=${dev ?? 'NO'}` +
            `  => normalization.ts ${dep ? 'loads' : 'CANNOT LOAD'} under \`npm ci --omit=dev\``);
