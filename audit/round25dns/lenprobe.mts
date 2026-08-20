import { normalizeEmojiName, MAX_NAME_BYTES } from '../../wrappers/normalization';
import { parseEmojiName, MAX_LABEL_BYTES, assertTonapiSafe } from '../../integration/tonapi/emojiNames';
import table from '../../wrappers/emoji-table.json' with { type: 'json' };

const t: any = table;
const dec = (spec: string) => spec.split('-').map(h => String.fromCodePoint(parseInt(h,16))).join('');
const all: string[] = [...t.sequences.map(dec), ...t.codepoints.map((c:string)=>String.fromCodePoint(parseInt(c.slice(2),16)))];
const B = (s: string) => Buffer.byteLength(s, 'utf8');
const canon = new Map<number, string>();
for (const s of all) { const n = normalizeEmojiName(s); if (!n.ok) continue;
  const b = B(n.canonical); if (!canon.has(b)) canon.set(b, n.canonical); }
console.log('legal canonical cluster byte sizes:', [...canon.keys()].sort((a,b)=>a-b).join(','));

function build(target: number, maxK = 7): string | null {
  const sizes = [...canon.keys()].sort((a,b)=>b-a); const memo = new Set<string>();
  function rec(rem: number, k: number, acc: string[]): string[] | null {
    if (rem === 0) return acc; if (k === 0 || rem < 0) return null;
    const key = `${rem}|${k}`; if (memo.has(key)) return null; memo.add(key);
    for (const sz of sizes) { if (sz > rem) continue;
      const r = rec(rem - sz, k - 1, [...acc, canon.get(sz)!]); if (r) return r; }
    return null; }
  const r = rec(target, maxK, []); return r ? r.join('') : null;
}

for (const target of [108,109,110,111,112]) {
  const name = build(target);
  if (!name) { console.log(`${target}: no <=7-cluster construction`); continue; }
  const n = normalizeEmojiName(name);
  let off = '';
  try { const p = parseEmojiName(name); off = `ACCEPT labelBytes=${p.labelBytes} canonBytes=${p.canonicalBytes}`;
        try { assertTonapiSafe(p); off += ' tonapiSafe=OK'; } catch(e:any){ off += ` tonapiSafe=${e.code}`; } }
  catch (e: any) { off = `REJECT ${e.code}`; }
  const clusters = [...new Intl.Segmenter('en',{granularity:'grapheme'}).segment(name)].length;
  console.log(`\ntarget=${target} realBytes=${B(name)} clusters=${clusters}`);
  console.log('  name             :', name);
  console.log('  hex              :', Buffer.from(name,'utf8').toString('hex'));
  console.log('  normalization.ts :', n.ok ? `ok emojiCount=${n.emojiCount}` : `REJECT ${n.reason}`);
  console.log('  emojiNames.ts    :', off);
}
console.log('\nMAX_NAME_BYTES(normalization.ts)=',MAX_NAME_BYTES,' MAX_LABEL_BYTES(emojiNames.ts)=',MAX_LABEL_BYTES);
