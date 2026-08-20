// R21 · REGRESSION-INTEGRITY — structural scan for tests that CANNOT FAIL.
//
// Heuristics, each of which produced at least one real finding on this tree:
//
//   T1  tautology            expect(<literal>).toBe(<same literal>)
//   T2  empty-loop-body      a for/while whose body contains every `expect` in
//                            the test, so a zero-trip loop asserts nothing
//   T3  conditional-expect   an `expect` whose only reachable path is inside an
//                            `if`, so a false condition asserts nothing
//   T4  floating-await       `await <sendX>(...)` on its own line with no
//                            assertion anywhere afterwards in the it() body
//   T5  swallowing-catch     try { ... } catch { /* nothing */ }
//   T6  exit-0-only          THE R16 NEAR-MISS SHAPE. An `it()` whose only
//                            success assertions are `exitCode == 0` (or
//                            `success: true`) on a PAID PERMISSIONLESS op, with
//                            no state assertion. `refundAndStop` returns compute
//                            exit 0, so a refusal reads as a success.
//
// Output is file:line so every hit can be verified by hand — these are LEADS,
// not verdicts. Every finding reported in the round was spot-verified.
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';

const REPO = '/home/claude/emojins/emoji-ns-backend';
const ROOTS = process.argv.slice(2).length ? process.argv.slice(2) : ['tests', 'audit'];

function walk(d, out = []) {
  for (const e of readdirSync(d)) {
    const p = join(d, e);
    if (e === 'node_modules') continue;
    const s = statSync(p);
    if (s.isDirectory()) walk(p, out);
    else if (e.endsWith('.spec.ts')) out.push(p);
  }
  return out;
}

// Ops that are PAID and PERMISSIONLESS on this contract family: a refusal on any
// of them is `refundAndStop`, which yields compute exit 0.
const PAID_OPS = /\b(placeBid|sendBid|bid|reveal|commit|register|renew|settle|setRecord|transfer|adopt|mint|sweep|claim)\b/i;

// What counts as "this code can fail". `expect(...)` is the common form, but this
// tree also asserts by THROWING — R13FourContractDivergence's checkInvariants()
// raises `new Error('INVARIANT BROKEN ...')` through a local fail() closure and
// never calls expect once. Counting only `expect` accuses that entire fuzz of
// being assertion-free, which is false.
const ASSERTS = /\bexpect\s*\(|\bthrow\s+new\s+Error\b|\bassert\w*\s*\(/;

const hits = [];
const add = (kind, file, line, note) =>
  hits.push({ kind, file: relative(REPO, file), line, note });

function lineOf(src, idx) { return src.slice(0, idx).split('\n').length; }

// Split a source file into it()/test() bodies with balanced braces.
function itBodies(src) {
  const out = [];
  const re = /\b(it|test)(\.\w+)?\s*\(\s*(['"`])([\s\S]*?)\3\s*,\s*(async\s*)?\(/g;
  let m;
  while ((m = re.exec(src))) {
    let i = src.indexOf('{', re.lastIndex);
    if (i < 0) continue;
    let depth = 0, j = i;
    for (; j < src.length; j++) {
      const c = src[j];
      if (c === '{') depth++;
      else if (c === '}') { depth--; if (!depth) break; }
    }
    out.push({ name: m[4], start: i, end: j, body: src.slice(i, j + 1), line: lineOf(src, m.index) });
  }
  return out;
}

// Strip strings and comments so brace/keyword scanning is not fooled by text.
function decomment(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, m => ' '.repeat(m.length))
          .replace(/\/\/[^\n]*/g, m => ' '.repeat(m.length));
}

// Names of module-level helpers in this file that THEMSELVES contain `expect`.
// A test body that calls one of these does assert — delegating the assertion to
// a helper is normal style, not a hole. Without this the scan reports the
// entire model-comparison family (assertMatchesModel, fuzzOneName, ...) as
// assertion-free, which is wrong.
// Resolution is TRANSITIVE: fuzzOneName() has no `expect` of its own, it calls
// checkInvariants() which does. One level of resolution reports the whole R13
// divergence fuzz as assertion-free, which is a false accusation.
function assertingHelpers(src) {
  const bodies = new Map();
  const names = new Set();
  const re = /(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+(\w+)|(?:^|\n)\s*(?:const|let)\s+(\w+)\s*[:=][^=]*=>/g;
  let m;
  while ((m = re.exec(src))) {
    const name = m[1] || m[2];
    // Skip PAST the parameter list before looking for the body brace — a typed
    // parameter (`opts: { tier: number }`) contains a `{` that is not the body,
    // and taking it silently truncates the helper to nothing.
    let p = src.indexOf('(', m.index);
    if (p < 0) continue;
    let pd = 0, q = p;
    for (; q < src.length; q++) {
      if (src[q] === '(') pd++;
      else if (src[q] === ')') { pd--; if (!pd) break; }
    }
    let i = src.indexOf('{', q);
    if (i < 0) continue;
    let d = 0, j = i;
    for (; j < src.length && j < i + 40000; j++) {
      if (src[j] === '{') d++;
      else if (src[j] === '}') { d--; if (!d) break; }
    }
    const body = src.slice(i, j);
    bodies.set(name, body);
    if (ASSERTS.test(body)) names.add(name);
  }
  // fixpoint: a helper that calls an asserting helper is itself asserting
  for (let changed = true; changed;) {
    changed = false;
    for (const [n, body] of bodies) {
      if (names.has(n)) continue;
      for (const a of names) {
        if (a !== n && new RegExp(`\\b${a}\\s*\\(`).test(body)) { names.add(n); changed = true; break; }
      }
    }
  }
  return names;
}

for (const file of ROOTS.flatMap(r => walk(join(REPO, r)))) {
  const raw = readFileSync(file, 'utf8');
  const src = decomment(raw);
  const helpers = assertingHelpers(src);

  // ---- T1 tautology
  for (const m of raw.matchAll(/expect\(\s*(true|false|0|1|null|undefined)\s*\)\s*\.\s*toBe\(\s*(true|false|0|1|null|undefined)\s*\)/g))
    if (m[1] === m[2]) add('T1-tautology', file, lineOf(raw, m.index), m[0]);
  // expect(x).toBe(x) with the same identifier on both sides
  for (const m of raw.matchAll(/expect\(\s*([A-Za-z_$][\w$.]*)\s*\)\s*\.\s*toBe\(\s*([A-Za-z_$][\w$.]*)\s*\)/g))
    if (m[1] === m[2]) add('T1-tautology', file, lineOf(raw, m.index), m[0]);

  // ---- T5 swallowing catch
  for (const m of src.matchAll(/catch\s*(\([^)]*\))?\s*\{\s*\}/g))
    add('T5-swallow', file, lineOf(src, m.index), 'catch with empty body');

  for (const b of itBodies(src)) {
    const body = b.body;
    const rawBody = raw.slice(b.start, b.end + 1);
    const expects = [...body.matchAll(/\bexpect\s*\(/g)].map(m => m.index);

    // ---- no assertion at all in an it() that awaits something
    if (!expects.length) {
      const delegated = [...helpers].filter(h => new RegExp(`\\b${h}\\s*\\(`).test(body));
      if (/\bawait\b/.test(body) && !delegated.length && !ASSERTS.test(body))
        add('T4-no-assertion', file, b.line,
            `it('${b.name}') awaits, logs, and NEVER asserts — cannot fail`);
      continue;
    }

    // ---- T2 every expect lives inside a loop body
    const loops = [...body.matchAll(/\b(for|while)\s*\(/g)].map(m => {
      let i = body.indexOf('{', m.index);
      if (i < 0) return null;
      let d = 0, j = i;
      for (; j < body.length; j++) {
        if (body[j] === '{') d++;
        else if (body[j] === '}') { d--; if (!d) break; }
      }
      return { s: i, e: j, head: body.slice(m.index, i) };
    }).filter(Boolean);
    if (loops.length) {
      const inLoop = e => loops.some(l => e > l.s && e < l.e);
      // A loop over an INLINE ARRAY LITERAL (`for (const x of [a, b, c])`) has a
      // trip count you can read off the page, so it is not a hazard. The hazard
      // is a loop whose trip count is computed: a `.filter(...)`, a variable
      // bound, an `Object.keys`, a collection built earlier in the test.
      const risky = loops.filter(l => {
        const h = l.head;
        if (/of\s*\[/.test(h)) return false;           // inline array literal
        if (/\b(let|var)\s+\w+\s*=\s*0\s*;\s*\w+\s*<\s*\d+/.test(h)) return false; // i < <literal>
        return true;
      });
      // The defence against a zero-trip loop is a TRIP-COUNT ASSERTION: either
      // `expect(xs.length)...` before the loop, or a counter incremented inside
      // it and asserted after. A loop-only test that has one is fine.
      const guarded = /expect\s*\(\s*[\w$.[\]()]*\.length\s*\)|\bexpect\s*\(\s*(n|count|seen|hits|checked|tested|ran)\w*\s*\)|toHaveLength\s*\(/i.test(body);
      if (expects.every(inLoop) && !guarded && expects.some(e => risky.some(l => e > l.s && e < l.e)))
        add('T2-loop-only', file, b.line,
            `it('${b.name}') — every expect is inside a loop with a COMPUTED trip count `
            + `(${risky.map(l => l.head.replace(/\s+/g, ' ').trim().slice(0, 60)).join(' | ')}) and NO trip-count assertion`);
    }

    // ---- T3 every expect lives inside an if
    const ifs = [...body.matchAll(/\bif\s*\(/g)].map(m => {
      let i = body.indexOf('{', m.index);
      if (i < 0) return null;
      let d = 0, j = i;
      for (; j < body.length; j++) {
        if (body[j] === '{') d++;
        else if (body[j] === '}') { d--; if (!d) break; }
      }
      return { s: i, e: j };
    }).filter(Boolean);
    if (ifs.length) {
      const inIf = e => ifs.some(l => e > l.s && e < l.e);
      if (expects.every(inIf))
        add('T3-if-only', file, b.line,
            `it('${b.name}') — every expect is inside an if; a false condition asserts nothing`);
    }

    // ---- T6 THE R16 NEAR-MISS SHAPE
    // Success assertions that are satisfied by refundAndStop (compute exit 0).
    const exitOnly = [...rawBody.matchAll(/exitCode\s*\)?\s*\.?\s*(toBe|===|==)\s*\(?\s*0/g)].length
                   + [...rawBody.matchAll(/success:\s*true/g)].length;
    // State assertions that a refusal would break.
    const stateAsserts = [...rawBody.matchAll(
      /\.(toBeGreaterThan|toBeLessThan|toBeGreaterThanOrEqual|toBeLessThanOrEqual)\s*\(|toEqual\s*\(|toMatchObject|totalEscrowed|freeBalance|getBalance|highBid|balance/g)].length;
    if (exitOnly > 0 && stateAsserts === 0 && PAID_OPS.test(rawBody))
      add('T6-exit0-only', file, b.line,
          `it('${b.name}') — ${exitOnly} exit-0 success assertion(s) on a paid op, 0 state assertions`);
  }
}

const order = ['T6-exit0-only', 'T2-loop-only', 'T3-if-only', 'T4-no-assertion', 'T1-tautology', 'T5-swallow'];
hits.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.file.localeCompare(b.file) || a.line - b.line);
for (const h of hits) console.log(`${h.kind}\t${h.file}:${h.line}\t${h.note}`);
console.error(`\n${hits.length} leads across ${ROOTS.join(',')}`);
for (const k of order) {
  const n = hits.filter(h => h.kind === k).length;
  if (n) console.error(`  ${k}  ${n}`);
}
