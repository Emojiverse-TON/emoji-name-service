import { deployRegistrar, SHIPPED, PREPATCH, callCheckName, callUnits, hex } from './_h';
import { normalizeEmojiName } from '../../../wrappers/normalization';
const C = (n:number)=>String.fromCodePoint(n);
async function main() {
  const A = await deployRegistrar(SHIPPED());
  const rows: [string,string,number][] = [
    ['R30-1 witness  🚀🌙 ZWJ VS16', '\u{1F680}\u{1F319}\u{200D}\u{FE0F}', 2],
    ['SAME HARM, 1 cp shorter 🚀🌙+VS16', '\u{1F680}\u{1F319}\u{FE0F}', 2],
    ['🚀 + VS16 (MYTHIC tier)', '\u{1F680}\u{FE0F}', 1],
    ['VS16 woven 🚀 VS16 🌙', '\u{1F680}\u{FE0F}\u{1F319}', 2],
    ['DOUBLE weave 🚀 VS16 🌙 VS16', '\u{1F680}\u{FE0F}\u{1F319}\u{FE0F}', 2],
    ['bare ❤ (VS-16 MISSING)', '\u{2764}', 1],
    ['bare ✔ (VS-16 MISSING)', '\u{2714}', 1],
    ['bare 🏳 (VS-16 MISSING)', '\u{1F3F3}', 1],
    ['rainbow w/o VS16 1F3F3 200D 1F308', '\u{1F3F3}\u{200D}\u{1F308}', 1],
    ['VS16 opening the name', '\u{FE0F}\u{1F680}', 1],
    ['🚀 VS16 VS16', '\u{1F680}\u{FE0F}\u{FE0F}', 1],
    ['❤️‍🔥 genuine', '\u{2764}\u{FE0F}\u{200D}\u{1F525}', 1],
    ['👁️‍🗨️ genuine', '\u{1F441}\u{FE0F}\u{200D}\u{1F5E8}\u{FE0F}', 1],
    ['🏴gbeng genuine', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}', 1],
    ['🇺 ZWJ 🇸', '\u{1F1FA}\u{200D}\u{1F1F8}', 1],
    ['0 ZWJ 20E3', '\u{0030}\u{200D}\u{20E3}', 1],
    ['0 FE0F ZWJ 20E3', '\u{0030}\u{FE0F}\u{200D}\u{20E3}', 1],
  ];
  for (const [label, s, k] of rows) {
    const a = await callCheckName(A, s, k);
    const u = await callUnits(A, s);
    const n = normalizeEmojiName(s);
    console.log(`${label.padEnd(36)} [${hex(s).padEnd(40)}] chain=${String(a.exit).padEnd(4)} units=${u.value} norm=${n.ok ? ('OK/'+n.emojiCount+(n.canonical!==s?' CANON≠INPUT '+hex(n.canonical):'')) : n.reason}`);
  }
}
main();
