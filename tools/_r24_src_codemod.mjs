// R24-1: append `boundSender` to srcSign / srcAttestationHash / srcAttestationCell /
// srcAttestationDomainCell in audit/round17/signer/*.
import ts from 'typescript';
import fs from 'fs';
import path from 'path';

const WRITE = process.argv.includes('--write');
const roots = process.argv.slice(2).filter(a => !a.startsWith('--'));
const files = [];
for (const r of roots) files.push(r);

// arg index at which boundSender goes (append at end)
const TARGETS = new Set(['srcSign', 'srcAttestationHash', 'srcAttestationCell', 'srcAttestationDomainCell']);

let done = 0; const unknown = [];
function ancestors(n) { const a = []; for (let p = n.parent; p; p = p.parent) a.push(p); return a; }
function propOf(obj, name) {
    if (!obj || !ts.isObjectLiteralExpression(obj)) return null;
    for (const p of obj.properties) {
        if (ts.isPropertyAssignment(p) && p.name.getText() === name) return p.initializer;
        if (ts.isShorthandPropertyAssignment(p) && p.name.getText() === name) return p.name;
    }
    return null;
}

for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const edits = [];
    const visit = (node) => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && TARGETS.has(node.expression.text)) {
            let sender = null;
            for (const a of ancestors(node)) {
                if (!ts.isCallExpression(a)) continue;
                const callee = a.expression;
                if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'send') {
                    const o = callee.expression.getText(sf);
                    if (o !== 'bc' && !o.endsWith('.bc')) { sender = `${o}.address`; break; }
                }
                if (ts.isIdentifier(callee) && (callee.text === 'reveal' || callee.text === 'register')) {
                    const w = propOf(a.arguments[1], 'who');
                    if (w) { sender = `${w.getText(sf)}.address`; break; }
                    if (callee.text === 'register' && a.arguments[3]) {
                        sender = `${a.arguments[3].getText(sf)}.address`; break;
                    }
                }
                if (ts.isIdentifier(callee) && callee.text === 'drive' && a.arguments.length >= 2) {
                    sender = a.arguments[1].getText(sf); break;
                }
                if (ts.isIdentifier(callee) && callee.text === 'internal') {
                    const f = propOf(a.arguments[0], 'from');
                    if (f) { sender = f.getText(sf); break; }
                }
            }
            if (!sender) {
                // `const sig = srcSign(...)` — find where the variable is spent.
                const decl = ancestors(node).find(a => ts.isVariableDeclaration(a));
                if (decl && ts.isIdentifier(decl.name)) {
                    const nm = decl.name.text;
                    const scope = ancestors(node).find(a => ts.isBlock(a) || ts.isSourceFile(a));
                    let found = null;
                    const v2 = (n) => {
                        if (found) return;
                        if (ts.isIdentifier(n) && n.text === nm && n !== decl.name && n.pos > decl.end) {
                            for (const a of ancestors(n)) {
                                if (!ts.isCallExpression(a)) continue;
                                const c2 = a.expression;
                                if (ts.isPropertyAccessExpression(c2) && c2.name.text === 'send') {
                                    const o = c2.expression.getText(sf);
                                    if (o !== 'bc' && !o.endsWith('.bc')) { found = `${o}.address`; break; }
                                }
                                if (ts.isIdentifier(c2) && (c2.text === 'reveal' || c2.text === 'register')) {
                                    const w = propOf(a.arguments[1], 'who');
                                    if (w) { found = `${w.getText(sf)}.address`; break; }
                                }
                                if (ts.isIdentifier(c2) && c2.text === 'drive' && a.arguments.length >= 2) {
                                    found = a.arguments[1].getText(sf); break;
                                }
                            }
                            if (found) return;
                        }
                        ts.forEachChild(n, v2);
                    };
                    if (scope) v2(scope);
                    if (found) sender = found;
                }
            }
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            if (!sender) unknown.push(`${file}:${line + 1}: ${text.split('\n')[line].trim().slice(0, 110)}`);
            else {
                const last = node.arguments[node.arguments.length - 1];
                edits.push({ pos: last.getEnd(), text: `, ${sender}` });
                done++;
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    if (edits.length && WRITE) {
        edits.sort((a, b) => b.pos - a.pos);
        let out = text;
        for (const e of edits) out = out.slice(0, e.pos) + e.text + out.slice(e.pos);
        fs.writeFileSync(file, out);
    }
}
console.log(`done=${done} unknown=${unknown.length}`);
for (const u of unknown) console.log('  ??', u);
