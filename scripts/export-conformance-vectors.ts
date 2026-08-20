// Export a GOLDEN CONFORMANCE VECTOR SET for any client-side normalizer.
//
// The frontend built its own canonicalizer (lib/domain-utils.ts). Two independent
// implementations of an irreversible, hash-determining rule cannot be reconciled by
// reading each other — they have to be reconciled against a fixed set of answers.
// This emits that set, derived from the SAME frozen table the on-chain policy hash
// commits to (wrappers/emoji-table.json), so a client can prove equivalence
// mechanically and in CI.
//
// Run:  npx tsx scripts/export-conformance-vectors.ts > conformance-vectors.json
import { readFileSync } from 'fs';
import { normalizeEmojiName, MAX_NAME_BYTES, MAX_EMOJI_COUNT,
         frozenTableFingerprint, behaviourWitness, policyHash } from '../wrappers/normalization';
import { encodeUriSuffix } from '../wrappers/EmojiRegistrarV4';

const toStr = (e: string) =>
  String.fromCodePoint(...e.replace(/U\+/gi, '').split('-').map(h => parseInt(h, 16)));
const cps = (s: string) => [...s].map(c => 'U+' + c.codePointAt(0)!.toString(16).toUpperCase()).join(' ');

const raw = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
const UNITS: string[] = [...raw.codepoints, ...raw.sequences].map(toStr);

interface Vector {
  /** the input a user might type, as codepoints (never rely on copy-paste) */
  input: string;
  inputCodepoints: string;
  /** what our normalizer answers */
  ok: boolean;
  canonicalCodepoints?: string;
  emojiCount?: number;
  reason?: string;
  suggestion?: string;
  /** the URI suffix the NFT metadata route must serve for this name */
  uriSuffix?: string;
  note: string;
}

function vec(input: string, note: string): Vector {
  const r = normalizeEmojiName(input);
  const v: Vector = { input, inputCodepoints: cps(input), ok: r.ok, note };
  if (r.ok) {
    v.canonicalCodepoints = cps(r.canonical);
    v.emojiCount = r.emojiCount;
    try { v.uriSuffix = Buffer.from(encodeUriSuffix(r.canonical)).toString('utf8'); } catch { /* too long */ }
  } else {
    v.reason = r.reason;
    if (r.suggestion) v.suggestion = r.suggestion;
  }
  return v;
}

const vectors: Vector[] = [];
const add = (s: string, note: string) => vectors.push(vec(s, note));

// ---------------------------------------------------------------------------
// 1. THE CLASSES THE FRONTEND ASKED ABOUT
// ---------------------------------------------------------------------------
add('\u{1F600}', 'plain single (blocked confusable — survivor is U+1F606)');
add('\u{1F606}', 'plain single, accepted');
add('\u{1F680}\u{1F319}', 'two plain emoji — the common case');

// VS-16. THE most likely place a hand-rolled normalizer diverges: the naive rule
// is to STRIP the selector. Ours RE-INSERTS it wherever emoji presentation
// requires it, so the stored name pins its own rendering.
add('❤', 'heart WITHOUT VS-16 typed — canonical form ADDS U+FE0F');
add('❤️', 'heart WITH VS-16 typed — same canonical form, same hash');
add('✔', 'check mark, text-presentation base — canonical ADDS VS-16');
add('©', 'copyright — canonical ADDS VS-16');
add('\u{1F1EE}\u{1F1F9}', 'flag: regional-indicator pair = ONE unit');
add('\u{1F1EE}\u{1F1F9}\u{1F1EF}\u{1F1F5}', 'two flags = TWO units (RI pairing must not run on)');
add('\u{1F1EE}', 'a LONE regional indicator — not RGI, rejected');

// ZWJ sequences
add('\u{1F468}‍\u{1F469}‍\u{1F467}', 'ZWJ family = ONE unit');
add('\u{1F469}‍\u{1F4BB}', 'woman technologist = ONE unit');
add('\u{1F3F3}️‍\u{1F308}', 'rainbow flag (ZWJ + VS-16) = ONE unit');
add('\u{1F680}‍\u{1F680}', 'ZWJ between two emoji that do NOT form an RGI sequence — REJECTED (V7-2: it renders as nothing and would hash differently while looking identical)');

// Subdivision tags — the Scotland flag they named explicitly
add(toStr('1f3f4-e0067-e0062-e0073-e0063-e0074-e007f'), 'SCOTLAND subdivision flag = ONE unit (7 codepoints)');
add(toStr('1f3f4-e0067-e0062-e0065-e006e-e0067-e007f'), 'ENGLAND subdivision flag = ONE unit');
add(toStr('1f3f4-e0067-e0062-e0077-e006c-e0073-e007f'), 'WALES subdivision flag = ONE unit');
add(toStr('1f3f4-e0067-e0062-e0078-e0078-e0078-e007f'), 'a FAKE subdivision (gb-xxx) — not RGI, rejected');

// Keycaps
add('5️⃣', 'keycap 5 = ONE unit');
add('#️⃣', 'keycap # = ONE unit — NOTE the uriSuffix percent-encodes it');
add('5', 'a bare ASCII digit with no keycap mark — REJECTED');
add('#', 'a bare # with no keycap mark — REJECTED');
add('1️⃣2️⃣3️⃣', 'three keycaps = THREE units');

// Skin tones — REJECTED, not collapsed
add('\u{1F44D}\u{1F3FD}', 'skin-toned thumbs up — REJECTED (policy 1)');
add('\u{1F44D}', 'neutral thumbs up — accepted');
add('\u{1F468}\u{1F3FF}‍\u{1F4BB}', 'skin tone inside a ZWJ sequence — REJECTED');

// Confusables (blocked look-alikes with a designated survivor)
add('\u{1F641}', 'slightly frowning — BLOCKED, survivor U+1F615');
add('\u{1F615}', 'confused face — the survivor, accepted');
add('♥', 'black heart suit — BLOCKED, survivor U+2764');
add('\u{1F603}', 'smiling open mouth — BLOCKED, survivor U+1F606');

// Invisibles / format characters
add('\u{1F680}​\u{1F319}', 'zero-width space injected — REJECTED');
add('\u{1F680}︎', 'VS-15 text presentation — REJECTED');
add('\u{1F680}‮\u{1F319}', 'RTL override — REJECTED');

// Non-emoji
add('paypal', 'ASCII word — REJECTED (and the chain refuses it independently, exit 462)');
add('аррӏе', 'Cyrillic homograph of "apple" — REJECTED');
add('emoji', 'our own zone label as a name — REJECTED');

// Bounds
add('\u{1F680}'.repeat(MAX_EMOJI_COUNT), `${MAX_EMOJI_COUNT} units — the maximum`);
add('\u{1F680}'.repeat(MAX_EMOJI_COUNT + 1), `${MAX_EMOJI_COUNT + 1} units — over the cap, REJECTED`);
add('', 'empty — REJECTED');

// ---------------------------------------------------------------------------
// 2. A DETERMINISTIC SPREAD ACROSS THE WHOLE FROZEN TABLE
//    Stride so every block is hit, without emitting all 2055.
// ---------------------------------------------------------------------------
for (let i = 0; i < UNITS.length; i += 37) {
  add(UNITS[i], `frozen-table unit #${i}`);
}
// multi-unit combinations across the table
for (let len = 2; len <= MAX_EMOJI_COUNT; len++) {
  for (let start = 0; start < UNITS.length; start += 401) {
    const parts: string[] = [];
    for (let k = 0; k < len; k++) parts.push(UNITS[(start + k * 313) % UNITS.length]);
    const joined = parts.join('');
    if (Buffer.byteLength(joined, 'utf8') > MAX_NAME_BYTES) continue;
    add(joined, `generated ${len}-unit name`);
  }
}

const payload = {
  $schema: 'emoji-ns conformance vectors v1',
  generatedFrom: {
    normalizer: 'wrappers/normalization.ts',
    frozenTable: 'wrappers/emoji-table.json',
    // R14-8. THIS WAS THE WRONG HASH, AND IT MATCHED NOTHING.
    //
    // `raw.sha256` does not exist on wrappers/emoji-table.json — the file carries
    // `_comment / unicodeSource / counts / codepoints / sequences` and nothing
    // else — so this always fell through to the re-serialisation, which hashes a
    // JSON round-trip rather than the frozen artifact. It reported `2df5d869…`
    // while the file itself hashes to `ee0cd211…`, so the one number an
    // integrator would use to prove "I am reading the namespace the chain
    // committed to" matched neither the chain nor the disk.
    //
    // `frozenTableFingerprint()` is the function `policyHash()` itself folds in,
    // over the raw bytes of the file. Quote the source of truth; do not re-derive.
    tableSha256: frozenTableFingerprint().sha256,
    codepoints: raw.codepoints.length,
    sequences: raw.sequences.length,
    // R14-8. The BEHAVIOURAL half of the on-chain commitment. The table above is
    // an INPUT to the normalizer; this is a digest over what the normalizer
    // ANSWERS on a fixed vector set, which is what actually decides a name's hash.
    // A client that reproduces `behaviour.sha256` has proved rule-equivalence,
    // not merely that it loaded the same table.
    behaviour: behaviourWitness(),
    // The exact value SetNormalizationPolicy publishes for this build, so vectors,
    // wrapper and chain can be reconciled from one file.
    policyHash: '0x' + policyHash().toString(16).padStart(64, '0'),
  },
  rules: {
    maxNameBytes: MAX_NAME_BYTES,
    maxEmojiCount: MAX_EMOJI_COUNT,
    vs16: 'CANONICAL FORM BEARS VS-16. Strip every U+FE0F, then re-insert after each codepoint that is Emoji but not Emoji_Presentation. Do NOT simply strip.',
    skinTone: 'REJECT (not collapse). U+1F3FB..U+1F3FF anywhere in the name.',
    vs15: 'REJECT U+FE0E.',
    zwj: 'ZWJ sequences are ONE unit, but ONLY if the whole cluster is RGI. A non-RGI ZWJ join is REJECTED.',
    unitRule: 'A unit is one RGI emoji (\\p{RGI_Emoji}), not one Extended_Pictographic codepoint.',
    confusables: 'A fixed set of look-alikes is REJECTED; each class has one designated survivor. See BLOCKED_GROUPS.',
    tier: 'tier == unit count. This selects the price AND is re-derived on-chain; a mismatch is refused with exit 456.',
    uri: "The NFT metadata suffix percent-encodes '#' and '?'; '/' and '\\\\' are refused outright (R9-3/R9-4).",
  },
  onChainOracles: {
    checkName: 'checkName(rawName: cell, emojiCount: int) -> units, or throws 440/450/451/456/457/462/463. THE authoritative answer.',
    emojiUnitsOf: 'emojiUnitsOf(rawName: cell) -> unit count (segmenter only, no namespace floor).',
  },
  count: vectors.length,
  vectors,
};
process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
