import { readFileSync } from 'fs';
const f = process.argv[2];
const filt = process.argv[3];
const s = JSON.parse(readFileSync(f, 'utf8'));
const rows = [];
for (const run of s.runs || []) for (const r of run.results || []) {
  const loc = (r.locations || [])[0]?.logicalLocations?.[0] || {};
  rows.push({
    rule: r.ruleId, msg: (r.message?.text || '').slice(0, 110),
    inst: loc.properties?.inst, name: loc.fullyQualifiedName || loc.decoratedName,
    cell: loc.properties?.position?.cellHashHex?.slice(0, 8), off: loc.properties?.position?.offset,
  });
}
const sel = filt ? rows.filter(r => (r.rule || '').includes(filt) || (r.msg || '').includes(filt)) : rows;
const agg = {};
for (const r of sel) { const k = `${r.rule} | ${r.inst} | ${r.msg}`; (agg[k] ||= { n: 0, at: new Set() }); agg[k].n++; agg[k].at.add(`${r.cell}+${r.off}`); }
console.log(`${f}: ${rows.length} results, ${sel.length} selected, ${Object.keys(agg).length} distinct`);
for (const [k, v] of Object.entries(agg).sort((a, b) => b[1].n - a[1].n))
  console.log(`  ${String(v.n).padStart(4)}  ${k}\n         sites: ${[...v.at].slice(0, 6).join(' ')}`);
