// R31 S8 — ORDER OF EVALUATION.
//
// R30-1 sits after `isNamespaceCodepoint` and BEFORE the keycap rule (R9-2 /
// R14B1-6), the tag-run rule (R26-1b) and the VS-16 rule (R17-29). A `return`
// cannot make anything pass that did not pass before — but it CAN change which
// code an integrator sees, and it CAN pre-empt a more specific diagnosis.
//
// Two questions, both measured against both compiled builds:
//   1. is {accepted by SHIPPED} a subset of {accepted by PRE}?  (must be yes)
//   2. for how many inputs does the ERROR CODE change, and from what to what?
//   3. which of the five clauses in `isContinuerCp` is ever the FIRST refusal?
import { writeFileSync } from 'fs';
import { deployRegistrar, SHIPPED, PREPATCH, callCheckName, callUnits, hex } from './_h';
import { modelUnitsOf } from './_model';

const ALPHABET = [
    0x1F680, 0x1F319, 0x2764, 0xFE0F, 0x200D, 0x20E3, 0x0030, 0x0023,
    0x1F1FA, 0x1F1F8, 0x1F3F4, 0xE0067, 0xE0062, 0xE0065, 0xE006E, 0xE007F,
    0x1F3FB, 0x1F3FF, 0x1F468, 0x1F469, 0x1F467, 0x00A9, 0x1F3F3, 0x1F308,
];

async function main() {
    const A = await deployRegistrar(SHIPPED());
    const B = await deployRegistrar(PREPATCH());

    // exhaustive over length 1..3 in the alphabet, then random length 4..6
    const inputs: string[] = [];
    const cp = (n: number) => String.fromCodePoint(n);
    for (const a of ALPHABET) inputs.push(cp(a));
    for (const a of ALPHABET) for (const b of ALPHABET) inputs.push(cp(a) + cp(b));
    let x = 987654321;
    const rnd = () => (x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let i = 0; i < 6000; i++) {
        const n = 3 + Math.floor(rnd() * 4);
        let s = '';
        for (let j = 0; j < n; j++) s += cp(ALPHABET[Math.floor(rnd() * ALPHABET.length)]);
        inputs.push(s);
    }
    const uniq = [...new Set(inputs)];
    console.log(`differential corpus: ${uniq.length} strings over a ${ALPHABET.length}-codepoint alphabet`);

    let newlyAccepted = 0, newlyRefused = 0, sameVerdict = 0;
    const churn: Record<string, number> = {};
    const churnEx: Record<string, string> = {};
    for (const s of uniq) {
        const k = Math.max(1, modelUnitsOf(s));
        const a = await callCheckName(A, s, k);
        const b = await callCheckName(B, s, k);
        if (a.exit === b.exit) { sameVerdict++; continue; }
        if (a.exit === 0 && b.exit !== 0) { newlyAccepted++; console.log('!!! NEWLY ACCEPTED', hex(s), b.exit, '->', a.exit); }
        else if (b.exit === 0) newlyRefused++;
        const key = `${b.exit} -> ${a.exit}`;
        churn[key] = (churn[key] ?? 0) + 1;
        if (!churnEx[key]) churnEx[key] = hex(s);
    }
    console.log(`  identical verdict: ${sameVerdict}`);
    console.log(`  NEWLY ACCEPTED by the patch (must be 0): ${newlyAccepted}`);
    console.log(`  newly refused (0 -> 462): ${newlyRefused}`);
    console.log('  error-code churn (pre -> post), with one example each:');
    for (const [k, v] of Object.entries(churn).sort((p, q) => q[1] - p[1]))
        console.log(`    ${k.padEnd(14)} ${String(v).padStart(6)}   e.g. [${churnEx[k]}]`);

    // which clause ever fires FIRST?
    console.log('\nwhich of the five isContinuerCp clauses is ever the FIRST refusal?');
    const CLAUSE: [string, string, number][] = [
        ['ZWJ after ZWJ', '\u{1F680}\u{200D}\u{200D}\u{1F319}', 1],
        ['VS-16 after ZWJ', '\u{1F680}\u{1F319}\u{200D}\u{FE0F}', 2],
        ['U+20E3 after ZWJ', '\u{0030}\u{200D}\u{20E3}', 1],
        ['tag char after ZWJ', '\u{1F3F4}\u{200D}\u{E0067}', 1],
        ['skin tone after ZWJ', '\u{1F680}\u{200D}\u{1F3FB}', 1],
    ];
    for (const [label, s, k] of CLAUSE) {
        const a = await callCheckName(A, s, k);
        const b = await callCheckName(B, s, k);
        const verdict = a.exit === b.exit
            ? (b.exit === 0 ? 'both accept — clause NOT reached' : `both refuse ${b.exit} — clause REDUNDANT (another rule already caught it)`)
            : `pre=${b.exit} post=${a.exit} — clause LOAD-BEARING`;
        console.log(`  ${label.padEnd(22)} [${hex(s).padEnd(26)}] ${verdict}`);
    }

    writeFileSync('audit/round31/adversarial-registrar/_out_S8.json',
        JSON.stringify({ corpus: uniq.length, sameVerdict, newlyAccepted, newlyRefused, churn, churnEx }, null, 2));
}
main();
