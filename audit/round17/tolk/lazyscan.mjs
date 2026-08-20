// R17 / Tolk angle. Static scan: for every `lazy Union.fromSlice(...)` match arm,
// which declared fields of the matched struct are actually READ on that arm?
// Tolk's `lazy` loads fields on demand and IGNORES UnpackOptions.assertEndAfterReading
// (stdlib common.tolk:457), so an unread field is neither loaded nor validated.
import { readFileSync } from 'fs';

const FILES = [
  'contracts/emoji_registrar_v4.tolk',
  'contracts/emoji_nft_collection.tolk',
  'contracts/emoji_nft_item.tolk',
  'contracts/emoji_resolver_v2.tolk',
  'contracts/dns_parent.tolk',
  'contracts/dns_probe.tolk',
  'contracts/mock_registrar.tolk',
];

// strip line comments so `// msg.foo` in prose does not count as a read
function decomment(src) {
  return src.split('\n').map(l => {
    const i = l.indexOf('//');
    return i === -1 ? l : l.slice(0, i);
  }).join('\n');
}

function parseStructs(src) {
  const out = new Map();
  const re = /struct\s*(?:\((0x[0-9a-fA-F]+)\)\s*)?([A-Za-z_]\w*)\s*\{/g;
  let m;
  while ((m = re.exec(src))) {
    const [, opcode, name] = m;
    // balanced-brace body
    let d = 1, j = re.lastIndex;
    for (; j < src.length && d > 0; j++) {
      if (src[j] === '{') d++;
      else if (src[j] === '}') d--;
    }
    const body = src.slice(re.lastIndex, j - 1);
    const fields = [];
    for (const line of body.split(/\n|;/)) {
      const f = line.match(/^\s*(?:private\s+|readonly\s+)*([A-Za-z_]\w*)\s*:\s*([^=]+?)\s*(?:=.*)?$/);
      if (f && !/^(fun|get|struct|const|type)$/.test(f[1])) fields.push({ name: f[1], type: f[2].trim() });
    }
    out.set(name, { opcode, fields });
  }
  return out;
}

// find `match (msg) { Arm => { ... } ... }` inside onInternalMessage
function parseMatchArms(src, lazyVar) {
  const mi = src.indexOf(`match (${lazyVar})`);
  if (mi === -1) return [];
  const open = src.indexOf('{', mi);
  let d = 1, j = open + 1;
  for (; j < src.length && d > 0; j++) {
    if (src[j] === '{') d++;
    else if (src[j] === '}') d--;
  }
  const body = src.slice(open + 1, j - 1);
  // arms at depth 0 of `body`
  const arms = [];
  let k = 0, depth = 0, armStart = 0, armName = null;
  while (k < body.length) {
    const ch = body[k];
    if (depth === 0) {
      const mm = /^\s*([A-Za-z_]\w*|else)\s*=>\s*\{/.exec(body.slice(k));
      if (mm) {
        armName = mm[1];
        k += mm[0].length;
        depth = 1;
        armStart = k;
        continue;
      }
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0 && armName) {
        arms.push({ name: armName, body: body.slice(armStart, k) });
        armName = null;
      }
    }
    k++;
  }
  return arms;
}

let rows = [];
for (const file of FILES) {
  const raw = readFileSync(file, 'utf8');
  const src = decomment(raw);
  const structs = parseStructs(src);
  const lz = src.match(/val\s+(\w+)\s*=\s*lazy\s+(\w+)\.fromSlice/);
  if (!lz) { console.log(`${file}: no lazy fromSlice`); continue; }
  const [, lazyVar] = lz;
  const arms = parseMatchArms(src, lazyVar);
  console.log(`\n### ${file}  (lazy var \`${lazyVar}\`, ${arms.length} arms)`);
  for (const arm of arms) {
    if (arm.name === 'else') continue;
    const st = structs.get(arm.name);
    if (!st) { console.log(`  !! arm ${arm.name}: struct not found`); continue; }
    const read = new Set();
    const re = new RegExp(`\\b${lazyVar}\\.(\\w+)`, 'g');
    let mm;
    while ((mm = re.exec(arm.body))) read.add(mm[1]);
    // also count `msg` passed whole to a helper (conservative: mark all read)
    const wholePass = new RegExp(`[(,]\\s*${lazyVar}\\s*[,)]`).test(arm.body);
    const unread = st.fields.filter(f => !read.has(f.name)).map(f => `${f.name}:${f.type}`);
    if (unread.length || wholePass) {
      rows.push({ file, arm, opcode: st.opcode, unread, wholePass });
      console.log(`  ${arm.name.padEnd(26)} ${String(st.opcode).padEnd(12)} declared=${st.fields.length} unread=[${unread.join(', ')}]${wholePass ? '  (WHOLE-MSG PASSED TO HELPER)' : ''}`);
    } else {
      console.log(`  ${arm.name.padEnd(26)} ${String(st.opcode).padEnd(12)} declared=${st.fields.length} unread=[]  all fields read`);
    }
  }
}
