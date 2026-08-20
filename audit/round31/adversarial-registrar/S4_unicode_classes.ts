// R31 S4 — enumerate the invisible/mark family from UNICODE's own classes,
// intersected with the on-chain namespace floor (isNamespaceCodepoint), rather
// than from any witness codepoint.
import { namespaceCodepoints } from './_h';
const floor = namespaceCodepoints();
const test = (re: RegExp, cp: number) => re.test(String.fromCodePoint(cp));
const props: [string, RegExp][] = [];
for (const p of ['Default_Ignorable_Code_Point', 'Emoji_Modifier', 'Emoji_Component',
                 'Emoji_Presentation', 'Variation_Selector', 'Join_Control',
                 'Bidi_Control', 'White_Space', 'Emoji']) {
    try { props.push([p, new RegExp(`\\p{${p}}`, 'u')]); }
    catch { console.log('  (host regex does not support \\p{' + p + '})'); }
}
for (const gc of ['Mn', 'Me', 'Mc', 'Cf', 'Cc', 'Co', 'Cs']) {
    props.push(['gc=' + gc, new RegExp(`\\p{General_Category=${gc}}`, 'u')]);
}
console.log('namespace floor size:', floor.length);
for (const [name, re] of props) {
    const hits = floor.filter(cp => test(re, cp));
    if (name === 'Emoji' || name === 'Emoji_Presentation') { console.log(`${name.padEnd(30)} ${hits.length}`); continue; }
    console.log(`${name.padEnd(30)} ${hits.length}` +
        (hits.length && hits.length <= 24 ? '   ' + hits.map(c => c.toString(16)).join(' ') : ''));
}
// the set the chain's own segmenter calls "continuer"
const isCont = (n: number) => n === 0x200D || n === 0xFE0F || n === 0x20E3
    || (n >= 0xE0020 && n <= 0xE007F) || (n >= 0x1F3FB && n <= 0x1F3FF);
const contInFloor = floor.filter(isCont);
console.log('segmenter continuers admitted by the floor:', contInFloor.length,
            contInFloor.map(c => c.toString(16)).join(' '));
// Emoji && !Emoji_Presentation — the codepoints that REQUIRE a VS-16 in RGI
const needVs = floor.filter(cp => test(/\p{Emoji}/u, cp) && !test(/\p{Emoji_Presentation}/u, cp));
console.log('floor codepoints that are Emoji && !Emoji_Presentation (VS-16 REQUIRED):', needVs.length);
const noVs = floor.filter(cp => test(/\p{Emoji_Presentation}/u, cp));
console.log('floor codepoints that are Emoji_Presentation (VS-16 FORBIDDEN in RGI):', noVs.length);
const notEmoji = floor.filter(cp => !test(/\p{Emoji}/u, cp));
console.log('floor codepoints that are not \\p{Emoji} at all:', notEmoji.length);
