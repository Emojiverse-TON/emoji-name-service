// R17 / Tolk angle. Every declared field width across all contracts, plus every
// site where a value is narrowed by an `as` cast or by serialization.
import { readFileSync } from 'fs';

const FILES = ['emoji_registrar_v4','emoji_resolver_v2','emoji_nft_collection','emoji_nft_item','dns_parent','dns_probe','mock_registrar'];
const decomment = s => s.split('\n').map(l => { const i = l.indexOf('//'); return i === -1 ? l : l.slice(0, i); }).join('\n');

const WIDTH = t => {
  const m = /^u?int(\d+)$/.exec(t); if (m) return { bits: +m[1], signed: !t.startsWith('u'), max: (t.startsWith('u') ? 2n ** BigInt(m[1]) - 1n : 2n ** BigInt(m[1] - 1) - 1n) };
  if (t === 'coins' || t === 'varuint16') return { bits: 'var<=124', signed: false, max: 2n ** 120n - 1n };
  if (t === 'varint16') return { bits: 'var<=124', signed: true, max: 2n ** 119n - 1n };
  if (t === 'bool') return { bits: 1, signed: false, max: 1n };
  if (t === 'int') return { bits: 257, signed: true, max: 2n ** 256n - 1n };
  return null;
};

console.log('| contract | struct | field | declared type | bits | max representable |');
console.log('|---|---|---|---|---|---|');
const numeric = [];
for (const f of FILES) {
  const src = decomment(readFileSync(`contracts/${f}.tolk`, 'utf8'));
  const re = /struct\s*(?:\((0x[0-9a-fA-F]+)\)\s*)?([A-Za-z_]\w*)\s*\{/g;
  let m;
  while ((m = re.exec(src))) {
    const name = m[2];
    let d = 1, j = re.lastIndex;
    for (; j < src.length && d > 0; j++) { if (src[j] === '{') d++; else if (src[j] === '}') d--; }
    for (const line of src.slice(re.lastIndex, j - 1).split(/\n|;/)) {
      const fm = line.match(/^\s*(?:private\s+|readonly\s+)*([A-Za-z_]\w*)\s*:\s*([^=]+?)\s*(?:=.*)?$/);
      if (!fm) continue;
      const w = WIDTH(fm[2].trim());
      if (!w) continue;
      if (w.bits === 1 || w.bits === 256) continue;   // bool / hash fields carry no arithmetic risk
      numeric.push({ f, name, field: fm[1], type: fm[2].trim(), w });
      console.log(`| ${f} | ${name} | ${fm[1]} | \`${fm[2].trim()}\` | ${w.bits} | ${w.max} |`);
    }
  }
}

console.log('\n\n## every `as uintN` / `as intN` / `as coins` narrowing cast in the sources');
for (const f of FILES) {
  const raw = readFileSync(`contracts/${f}.tolk`, 'utf8');
  raw.split('\n').forEach((l, i) => {
    if (/\bas\s+(u?int\d+|coins|varu?int16)\b/.test(l) && !l.trim().startsWith('//') && !l.trim().startsWith('*')) {
      console.log(`  ${f}:${i + 1}  ${l.trim()}`);
    }
  });
}

console.log('\n\n## subtractions that appear in a value/coins position (candidate negative-before-cast)');
for (const f of FILES) {
  const raw = readFileSync(`contracts/${f}.tolk`, 'utf8');
  raw.split('\n').forEach((l, i) => {
    const t = l.trim();
    if (t.startsWith('//') || t.startsWith('*')) return;
    if (/(value\s*:|amount\s*:|\bvalue\b\s*=|return)\s*[^;]*[\w)\]]\s*-\s*[\w(]/.test(t)) console.log(`  ${f}:${i + 1}  ${t}`);
  });
}
