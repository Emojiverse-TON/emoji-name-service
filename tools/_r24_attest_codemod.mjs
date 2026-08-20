// R24-1 codemod: insert the required `boundSender` argument into every
// signAttestationV2 / attest / attestationHashV2 call site.
//
// Throwaway tool. Run:  node tools/_r24_attest_codemod.mjs [--write] <globs...>
import ts from 'typescript';
import fs from 'fs';
import path from 'path';

const WRITE = process.argv.includes('--write');
const roots = process.argv.slice(2).filter(a => !a.startsWith('--'));

const TARGETS = {
    signAttestationV2: 6,   // nameHash, count, content, sk, until, registrar, [SENDER]
    attest: 6,              // same shape (tests/_fixture re-export)
    attestationHashV2: 5,   // nameHash, count, content, until, registrar, [SENDER]
};

function walkFiles(dir, out = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== 'node_modules') walkFiles(p, out); }
        else if (e.name.endsWith('.ts')) out.push(p);
    }
    return out;
}

const files = [];
for (const r of roots) {
    if (fs.statSync(r).isDirectory()) walkFiles(r, files); else files.push(r);
}

const SKIP = new Set(['wrappers/EmojiRegistrarV4.ts', 'tests/_fixture.ts']);

let inserted = 0, unknown = [], guessed = [];

function ancestors(n) { const a = []; for (let p = n.parent; p; p = p.parent) a.push(p); return a; }

/** Find the ObjectLiteral property value text by name. */
function propText(obj, name) {
    if (!obj || !ts.isObjectLiteralExpression(obj)) return null;
    for (const p of obj.properties) {
        if (ts.isPropertyAssignment(p) && p.name.getText() === name) return p.initializer.getText();
        if (ts.isShorthandPropertyAssignment(p) && p.name.getText() === name) return name;
    }
    return null;
}

function senderFromCall(call) {
    const callee = call.expression;
    // X.send({ to, value, body })   -> X.address
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'send') {
        const obj = callee.expression.getText();
        if (obj === 'bc' || obj.endsWith('.bc')) return null;
        return `${obj}.address`;
    }
    // X.getSender() style helpers
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'sendMessage') return null;
    if (ts.isIdentifier(callee)) {
        // internal({ from, to, value, body })  -> from (already an Address)
        if (callee.text === 'internal') {
            const t = propText(call.arguments[0], 'from');
            return t ?? null;
        }
        // tests/_fixture send(bc, from, to, value, body)  -> from.address
        if (callee.text === 'send' && call.arguments.length >= 5) {
            return `${call.arguments[1].getText()}.address`;
        }
    }
    return null;
}

function inferSender(node) {
    for (const a of ancestors(node)) {
        if (ts.isCallExpression(a)) {
            const s = senderFromCall(a);
            if (s) return s;
        }
        if (ts.isFunctionDeclaration(a) || ts.isFunctionExpression(a) || ts.isArrowFunction(a)) break;
    }
    return null;
}

const SENDER_PARAMS = ['who', 'buyer', 'sender', 'payer', 'caller', 'wallet', 'from', 'by'];
/** Enclosing helper takes a sender parameter — use it. */
function inferViaParam(node) {
    for (const a of ancestors(node)) {
        if (ts.isFunctionDeclaration(a) || ts.isFunctionExpression(a) || ts.isArrowFunction(a)
            || ts.isMethodDeclaration(a)) {
            for (const nm of SENDER_PARAMS) {
                const p = a.parameters.find(x => ts.isIdentifier(x.name) && x.name.text === nm);
                if (!p) continue;
                const t = p.type?.getText() ?? '';
                if (/Address/.test(t) && !/SandboxContract|Treasury/.test(t)) return { s: nm, guess: true };
                return { s: `${nm}.address`, guess: true };
            }
        }
    }
    return null;
}

/** `const sig = attest(...)` — find where `sig` is used and infer from there. */
function inferViaVariable(node, sf) {
    const decl = ancestors(node).find(a => ts.isVariableDeclaration(a));
    if (!decl || !ts.isIdentifier(decl.name)) return null;
    const name = decl.name.text;
    const scope = ancestors(node).find(a =>
        ts.isBlock(a) || ts.isSourceFile(a) || ts.isFunctionDeclaration(a) ||
        ts.isArrowFunction(a) || ts.isFunctionExpression(a));
    if (!scope) return null;
    let found = null;
    const visit = (n) => {
        if (found) return;
        if (ts.isIdentifier(n) && n.text === name && n !== decl.name && n.pos > decl.end) {
            const s = inferSender(n);
            if (s) { found = s; return; }
        }
        ts.forEachChild(n, visit);
    };
    visit(scope);
    return found;
}

for (const file of files) {
    const rel = path.relative(process.cwd(), file);
    if (SKIP.has(rel)) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (!/signAttestationV2\(|\battest\(|attestationHashV2\(/.test(text)) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const edits = [];

    const visit = (node) => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
            && TARGETS[node.expression.text] !== undefined) {
            const idx = TARGETS[node.expression.text];
            const args = node.arguments;
            let sender = inferSender(node) ?? inferViaVariable(node, sf);
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            if (!sender) {
                const g = inferViaParam(node);
                if (g) {
                    sender = g.s;
                    guessed.push(`${rel}:${line + 1}: -> ${g.s}   | ${text.split('\n')[line].trim().slice(0, 100)}`);
                }
            }
            if (!sender) {
                unknown.push(`${rel}:${line + 1}: ${text.split('\n')[line].trim().slice(0, 120)}`);
            } else if (args.length < idx) {
                unknown.push(`${rel}:${line + 1}: TOO FEW ARGS (${args.length}) ${text.split('\n')[line].trim().slice(0, 100)}`);
            } else if (args.length === idx) {
                // append after the last arg
                const last = args[args.length - 1];
                edits.push({ pos: last.getEnd(), end: last.getEnd(), text: `, ${sender}` });
                inserted++;
            } else {
                const at = args[idx];
                edits.push({ pos: at.getStart(sf), end: at.getStart(sf), text: `${sender}, ` });
                inserted++;
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);

    if (edits.length && WRITE) {
        edits.sort((a, b) => b.pos - a.pos);
        let out = text;
        for (const e of edits) out = out.slice(0, e.pos) + e.text + out.slice(e.end);
        fs.writeFileSync(file, out);
    }
}

console.log(`inserted=${inserted} unknown=${unknown.length}`);
for (const u of unknown) console.log("  ??", u);
console.log(`guessed=${guessed.length}`);
for (const g of guessed) console.log("  ~~", g);
