import { BASE_FORMAT, matchEmojiZone, EMOJI_ZONE } from '../../integration/emojiZone';
import { parseEmojiName, tryParseEmojiName, foldVs16 } from '../../integration/tonapi/emojiNames';
import { normalizeEmojiName } from '../../wrappers/normalization';
import table from '../../wrappers/emoji-table.json' with { type: 'json' };

const t: any = table;
const dec = (spec: string) => spec.split('-').map(h => String.fromCodePoint(parseInt(h,16))).join('');
const all: string[] = [...t.sequences.map(dec), ...t.codepoints.map((c:string)=>String.fromCodePoint(parseInt(c.slice(2),16)))];

// 1. does BASE_FORMAT false-reject any CANONICAL legal name?
let falseReject = 0, legal = 0;
const rejects: string[] = [];
for (const s of all) { const n = normalizeEmojiName(s); if (!n.ok) continue; legal++;
  if (!BASE_FORMAT.test(n.canonical)) { falseReject++; if (rejects.length<5) rejects.push(n.canonical); } }
console.log(`BASE_FORMAT vs frozen table: ${legal} legal canonical clusters, ${falseReject} false-rejects`, rejects);

// 2. matchEmojiZone (emojiZone.ts) vs parseEmojiName (emojiNames.ts) — same typed input
let mismatch = 0; const ex: any[] = [];
for (const s of all) {
  const n = normalizeEmojiName(s); if (!n.ok) continue;
  // the TYPED form a user would produce from a keyboard: canonical WITHOUT VS-16
  const typed = n.canonical.replace(/️/gu, '');
  if (typed === n.canonical) continue;              // no VS-16 to lose
  const fqdn = `${typed}.emojiverse.ton`;
  const mz = matchEmojiZone(fqdn);
  const pe = tryParseEmojiName(fqdn);
  const mzBase = mz?.base;
  const peLabel = pe.ok ? pe.value.label : `ERR ${(pe as any).error.code}`;
  if (mzBase !== peLabel) { mismatch++;
    if (ex.length < 4) ex.push({ typed, emojiZone_base: mzBase, emojiNames_label: peLabel,
      emojiZone_bytes: mzBase ? Buffer.byteLength(mzBase,'utf8') : null,
      emojiNames_bytes: pe.ok ? pe.value.labelBytes : null,
      registeredCanonical: n.canonical }); }
}
console.log(`\nmatchEmojiZone vs parseEmojiName on VS-16-losing typed input: ${mismatch} divergences`);
console.log(JSON.stringify(ex, null, 2));

// 3. suffix lists agree?
const { ZONE_SUFFIXES } = await import('../../integration/tonapi/emojiNames');
console.log('\nEMOJI_ZONE.suffixes  =', EMOJI_ZONE.suffixes);
console.log('ZONE_SUFFIXES        =', [...ZONE_SUFFIXES]);

// 4. skin tone: BASE_FORMAT permissiveness (documented) — confirm direction
console.log('\nBASE_FORMAT accepts a skin-toned name?', BASE_FORMAT.test('\u{1F44D}\u{1F3FB}\u{1F680}'));
console.log('parseEmojiName on the same     ->', tryParseEmojiName('\u{1F44D}\u{1F3FB}\u{1F680}.emoji').ok ? 'ACCEPT' : 'REJECT');
