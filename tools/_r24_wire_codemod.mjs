// R24-4 codemod: after every statement that STAGES the collection pointer with
// `setNftCollectionBody(X)`, append the acknowledgement step — the collection's
// own `announceMinterBody()` addressed to X.
//
// Throwaway tool. Run:  node tools/_r24_wire_codemod.mjs [--write] <dirs...>
import ts from 'typescript';
import fs from 'fs';
import path from 'path';

const WRITE = process.argv.includes('--write');
const roots = process.argv.slice(2).filter(a => !a.startsWith('--'));

function walkFiles(dir, out = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== 'node_modules') walkFiles(p, out); }
        else if (e.name.endsWith('.ts')) out.push(p);
    }
    return out;
}
const files = [];
for (const r of roots) { if (fs.statSync(r).isDirectory()) walkFiles(r, files); else files.push(r); }

const SKIP = new Set(['wrappers/EmojiRegistrarV4.ts', 'tests/_fixture.ts']);

let done = 0; const skipped = [];
function ancestors(n) { const a = []; for (let p = n.parent; p; p = p.parent) a.push(p); return a; }

function propOf(obj, name) {
    if (!obj || !ts.isObjectLiteralExpression(obj)) return null;
    for (const p of obj.properties)
        if (ts.isPropertyAssignment(p) && p.name.getText() === name) return p.initializer;
    return null;
}

for (const file of files) {
    const rel = path.relative(process.cwd(), file);
    if (SKIP.has(rel)) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (!text.includes('setNftCollectionBody(')) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const edits = [];
    let needImport = false;

    const visit = (node) => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
            && node.expression.text === 'setNftCollectionBody') {
            const col = node.arguments[0]?.getText(sf);
            const anc = ancestors(node);
            const stmt = anc.find(a => ts.isExpressionStatement(a) || ts.isVariableStatement(a));
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            const src = text.split('\n')[line].trim().slice(0, 110);
            // the sender of the STAGING message — reused as the collection admin
            let sender = null, value = null;
            for (const a of anc) {
                if (!ts.isCallExpression(a)) continue;
                const callee = a.expression;
                if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'send') {
                    const o = callee.expression.getText(sf);
                    if (o !== 'bc' && !o.endsWith('.bc')) {
                        sender = o;
                        const v = propOf(a.arguments[0], 'value');
                        if (v) value = v.getText(sf);
                        break;
                    }
                }
                if (ts.isIdentifier(callee) && callee.text === 'internal') {
                    const f = propOf(a.arguments[0], 'from');
                    if (f) { sender = { addr: f.getText(sf) }; break; }
                }
            }
            // Only wire a REAL collection pointer. `setNftCollectionBody(mallory.address)`
            // and friends are negative tests — a wrong/hostile pointer is exactly what
            // R24-4's handshake refuses, and announcing from it would be nonsense.
            const isCollection = /(^|\.)collection$/i.test(col) || /^col$/i.test(col);
            if (!isCollection) { skipped.push(`${rel}:${line + 1}: [not a collection: ${col}] ${src}`); }
            else if (!stmt || !col || !sender || typeof sender !== 'string' || !value) {
                skipped.push(`${rel}:${line + 1}: ${src}`);
            } else {
                // indentation of the statement
                const lineStart = sf.getLineStarts()[sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line];
                const indent = text.slice(lineStart, stmt.getStart(sf));
                const isAwait = /\bawait\b/.test(stmt.getText(sf));
                const add = `\n${indent}// R24-4: staging is only half the wiring — the collection must acknowledge.\n`
                    + `${indent}${isAwait ? 'await ' : ''}${sender}.send({ to: ${col}, value: ${value}, body: announceMinterBody() });`;
                edits.push({ pos: stmt.getEnd(), text: add });
                needImport = true;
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
        if (needImport && !/\bannounceMinterBody\b/.test(text)) {
            // extend an existing EmojiNft import, else add one next to the
            // EmojiRegistrarV4 import (same relative depth).
            const m = out.match(/import\s*\{([\s\S]*?)\}\s*from\s*'([^']*wrappers\/EmojiNft)'/);
            if (m) {
                out = out.replace(m[0], `import {${m[1]}, announceMinterBody } from '${m[2]}'`);
            } else {
                const r = out.match(/from\s*'([^']*)wrappers\/EmojiRegistrarV4'/);
                const prefix = r ? r[1] : '../';
                const anchor = out.match(/^import[^\n]*wrappers\/Emoji[^\n]*$/m);
                if (anchor) {
                    out = out.replace(anchor[0],
                        anchor[0] + `\nimport { announceMinterBody } from '${prefix}wrappers/EmojiNft';`);
                } else {
                    out = `import { announceMinterBody } from '${prefix}wrappers/EmojiNft';\n` + out;
                }
            }
        }
        fs.writeFileSync(file, out);
    }
}
console.log(`wired=${done} skipped=${skipped.length}`);
for (const s of skipped) console.log('  ??', s);
