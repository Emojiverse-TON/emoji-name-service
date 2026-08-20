// R9SegmenterFuzz.spec.ts — novel adversarial fuzzing of the on-chain UTF-8
// decoder + emoji segmenter (checkName / emojiUnitsOf), beyond the "floor rejects
// nothing legal" coverage in R9NamespaceFloor.
//
// The contract's stated invariant (R9-2, skin-tone, confusables) is that the
// byte-level namespace checks hold EVEN IF THE SIGNER IS COMPROMISED. So these
// batteries feed the chain raw bytes an honest signer would never produce and ask:
// does the chain still refuse everything that isn't a canonical emoji name?
//
//   A. overlong / malformed UTF-8 (the novel one) — must be REFUSED
//   B. invisible / format / homograph codepoints — must be REFUSED
//   C. randomized differential agreement vs the off-chain normalizer
import { describe, it, expect, beforeAll } from 'vitest';
import { beginCell, Cell } from '@ton/core';
import { deployStack, Stack } from './_fixture';
import { nameCell, regNameHash } from '../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName } from '../wrappers/normalization';

let s: Stack;
beforeAll(async () => { s = await deployStack(); });

/** ask the shipped bytecode: exit 0 = accepted at tier `count`, else the throw code */
async function check(raw: Cell, count: number): Promise<number> {
  try {
    const r = await s.bc.runGetMethod(s.registrar, 'checkName',
      [{ type: 'cell', cell: raw } as any, { type: 'int', value: BigInt(count) } as any]);
    return r.exitCode;
  } catch (e: any) {
    const m = /exit_code: (-?\d+)/.exec(e.message ?? '');
    return e.exitCode ?? (m ? +m[1] : -999);
  }
}
const cellOf = (bytes: number[]) => beginCell().storeBuffer(Buffer.from(bytes)).endCell();
const u = (cp: number) => [...Buffer.from(String.fromCodePoint(cp), 'utf8')]; // canonical UTF-8

// ===========================================================================
// A. OVERLONG / MALFORMED UTF-8 — an honest signer never emits these; the chain
//    must refuse them, or two byte-strings can render as the same name.
// ===========================================================================
describe('A. the UTF-8 decoder refuses overlong and malformed forms', () => {
  // overlong encodings of the ONE ASCII codepoint the namespace admits inside a
  // keycap ('#', U+0023). Canonical is one byte 0x23; these are the same
  // codepoint spelled long. If any is accepted, #️⃣ has a second byte-spelling.
  const KEYCAP_TAIL = [...u(0xFE0F), ...u(0x20E3)]; // ️⃣
  it('overlong 2-byte # (C0 A3) inside a keycap is refused', async () => {
    expect(await check(cellOf([0xC0, 0xA3, ...KEYCAP_TAIL]), 1)).not.toBe(0);
  });
  it('overlong 3-byte # (E0 80 A3) inside a keycap is refused', async () => {
    expect(await check(cellOf([0xE0, 0x80, 0xA3, ...KEYCAP_TAIL]), 1)).not.toBe(0);
  });
  it('overlong 4-byte # (F0 80 80 A3) inside a keycap is refused', async () => {
    expect(await check(cellOf([0xF0, 0x80, 0x80, 0xA3, ...KEYCAP_TAIL]), 1)).not.toBe(0);
  });
  it('overlong 2-byte * (C0 AA) inside a keycap is refused', async () => {
    expect(await check(cellOf([0xC0, 0xAA, ...KEYCAP_TAIL]), 1)).not.toBe(0);
  });
  it('the C0 / C1 lead bytes (only ever overlong) are refused', async () => {
    expect(await check(cellOf([0xC0, 0x80, ...u(0x1F680)]), 2)).not.toBe(0);
    expect(await check(cellOf([0xC1, 0xBF, ...u(0x1F680)]), 2)).not.toBe(0);
  });
  it('overlong ZWJ (F0 80 A0 8D = U+200D spelled long) cannot fabricate a joiner', async () => {
    // 🚀 <overlong ZWJ> 🚀 — a canonical ZWJ here would join into 1 unit; the
    // overlong form must be refused so it can neither join nor pass as 2 units.
    expect(await check(cellOf([...u(0x1F680), 0xF0, 0x80, 0xA0, 0x8D, ...u(0x1F680)]), 2)).not.toBe(0);
    expect(await check(cellOf([...u(0x1F680), 0xF0, 0x80, 0xA0, 0x8D, ...u(0x1F680)]), 1)).not.toBe(0);
  });
  it('genuinely malformed forms are refused (control battery)', async () => {
    expect(await check(cellOf([0x80, ...u(0x1F680)]), 1)).not.toBe(0);       // stray continuation
    expect(await check(cellOf([...u(0x1F680), 0xF0, 0x9F]), 1)).not.toBe(0); // truncated 4-byte
    expect(await check(cellOf([0xF8, 0x88, 0x80, 0x80, 0x80]), 1)).not.toBe(0); // 5-byte form
    expect(await check(cellOf([0xED, 0xA0, 0x80]), 1)).not.toBe(0);          // UTF-16 surrogate
  });
  it('the canonical spelling of #️⃣ IS accepted (proves the refusals above are about form, not the name)', async () => {
    const n = normalizeEmojiName('#️⃣');
    expect(n.ok).toBe(true);
    expect(await check(nameCell(n.canonical), 1)).toBe(0);
  });
});

// ===========================================================================
// B. INVISIBLE / FORMAT / HOMOGRAPH codepoints — a name is what you SEE, so
//    anything that renders blank or reorders must be refused by the floor.
// ===========================================================================
describe('B. invisible and format codepoints are refused by the floor', () => {
  const INVISIBLES: [number, string][] = [
    [0x200B, 'ZWSP'], [0x200C, 'ZWNJ'], [0x2060, 'word joiner'], [0xFEFF, 'BOM'],
    [0x00AD, 'soft hyphen'], [0x180E, 'Mongolian vowel sep'], [0x2061, 'function app'],
    [0x202A, 'LRE'], [0x202B, 'RLE'], [0x202D, 'LRO'], [0x202E, 'RLO'], [0x200E, 'LRM'], [0x200F, 'RLM'],
    [0x2066, 'LRI'], [0x2067, 'RLI'], [0x2068, 'FSI'], [0x2069, 'PDI'],
    [0x034F, 'combining grapheme joiner'], [0x115F, 'hangul choseong filler'],
    [0x3164, 'hangul filler'], [0xFFA0, 'halfwidth hangul filler'], [0x17B4, 'khmer inherent AQ'],
    [0xFE0E, 'VS-15 text presentation'], [0x2063, 'invisible separator'],
  ];
  it('each invisible, standalone and embedded next to a real emoji, is refused', async () => {
    const bad: string[] = [];
    for (const [cp, label] of INVISIBLES) {
      // standalone (claim 1 unit) and embedded after 🚀 (claim 2)
      if (await check(cellOf(u(cp)), 1) === 0) bad.push(`${label} standalone`);
      if (await check(cellOf([...u(0x1F680), ...u(cp)]), 2) === 0) bad.push(`${label} embedded`);
    }
    expect(bad, `accepted invisibles: ${bad.join(', ')}`).toEqual([]);
  });
});

// ===========================================================================
// C. RANDOMIZED DIFFERENTIAL AGREEMENT — off-chain normalizer vs on-chain rule.
//    For any adversarial string: off-chain OK(count N) ⟺ on-chain checkName==0,
//    and off-chain reject ⟹ on-chain refuses the same canonical/raw bytes.
// ===========================================================================
describe('C. on-chain rule agrees with the off-chain normalizer on adversarial input', () => {
  // an alphabet mixing real units with the things that break segmenters
  const ALPHABET = ['🚀','🌙','❤️','👨‍👩‍👧','🇺🇸','5️⃣','#️⃣','👍🏽','😀','🙁',
                    '‍','️','​','⃣','1','︎','🏳️‍🌈','🕵️‍♂️'];
  // deterministic PRNG (no Math.random in this environment for reproducibility)
  let seed = 0x9e3779b9;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };

  it('500 random adversarial strings: no disagreement', async () => {
    // R21-I5 REACHABILITY. `expect(disagreements).toEqual([])` is satisfied by a
    // walk that compared nothing at all, and this fuzz has two arms that must BOTH
    // be exercised for the differential to mean anything: the accept arm (off-chain
    // OK → chain must accept, and must refuse a tier lie) and the reject arm
    // (off-chain refuses → chain must refuse the same bytes). A normalizer change
    // that refused every generated string would silence the accept arm entirely and
    // this test would still be green — the precondition-disarm shape mutation P4
    // proved R7Invariants was vulnerable to. So both arms are counted and asserted.
    const disagreements: string[] = [];
    let accepted = 0, rejected = 0, tierLiesProbed = 0;
    for (let i = 0; i < 500; i++) {
      const len = 1 + Math.floor(rnd() * 6);
      let str = '';
      for (let k = 0; k < len; k++) str += ALPHABET[Math.floor(rnd() * ALPHABET.length)];
      const norm = normalizeEmojiName(str);
      const esc = escape(str);
      if (norm.ok) {
        accepted++;
        // off-chain accepts → chain must accept the canonical at that exact tier...
        const good = await check(nameCell(norm.canonical), norm.emojiCount);
        if (good !== 0) { disagreements.push(`OK off-chain (n=${norm.emojiCount}) but chain=${good}: ${esc}`); continue; }
        // ...and must REFUSE a lie about the tier (count off by one)
        const lie = await check(nameCell(norm.canonical), norm.emojiCount + 1);
        tierLiesProbed++;
        if (lie === 0) disagreements.push(`chain accepted a tier lie for: ${esc}`);
      } else {
        rejected++;
        // off-chain rejects → chain must refuse the same bytes (try the raw input,
        // claiming a plausible tier). We can only pass a well-formed JS string here,
        // so this catches any name the normalizer rejects but the chain would mint.
        const raw = beginCell().storeBuffer(Buffer.from(str, 'utf8')).endCell();
        const units = Math.max(1, [...str].length);
        const got = await check(raw, Math.min(units, 7));
        if (got === 0) disagreements.push(`REJECTED off-chain (${norm.reason}) but chain accepted: ${esc}`);
      }
    }
    expect(disagreements.slice(0, 20), `${disagreements.length} disagreements`).toEqual([]);
    // R21-I5 reachability: the walk must have reached BOTH sides of the differential.
    // eslint-disable-next-line no-console
    console.log(`  [C] 500 strings: ${accepted} accepted off-chain (${tierLiesProbed} tier lies `
              + `probed on-chain), ${rejected} rejected off-chain and re-driven raw`);
    expect(accepted + rejected, 'the generator produced nothing').toBe(500);
    expect(accepted, 'the ACCEPT arm never fired: no name was driven onto the chain, so '
        + '"no disagreement" was measured over refusals only').toBeGreaterThan(20);
    expect(tierLiesProbed, 'no tier lie was ever probed').toBeGreaterThan(20);
    expect(rejected, 'the REJECT arm never fired: the adversarial alphabet stopped producing '
        + 'anything the normalizer refuses, so the fuzz no longer tests the floor').toBeGreaterThan(20);
  }, 240_000);
});
