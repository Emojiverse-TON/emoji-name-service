/**
 * Extract the message struct layouts DIRECTLY out of the Tolk sources and build
 * a decoder from them, so a wrapper body can be round-tripped against the
 * declaration the contract actually compiles — not against a second
 * transcription of it (which is exactly the drift verify-scan.mjs was written
 * to avoid on the byte scan).
 */
import { readFileSync } from 'fs';
import { Cell, Slice, Address } from '@ton/core';

export interface Field { name: string; type: string }
export interface StructDef { tag: number; name: string; fields: Field[]; file: string }

const FILES = [
    'contracts/emoji_registrar_v4.tolk',
    'contracts/emoji_nft_collection.tolk',
    'contracts/emoji_nft_item.tolk',
    'contracts/emoji_resolver_v2.tolk',
    // R21-I7: added so `registerStubBody` — the one exported wrapper builder that
    // was not round-tripped against anything — has a struct to be checked against.
    // It is a test-only contract, but the wrapper ships a builder for it and the
    // "all N body builders" claim is about the wrapper's exports.
    'contracts/mock_registrar.tolk',
];

/** Structs WITHOUT an opcode tag (used as `Cell<X>` payloads). */
const PLAIN_RE = /struct\s+(\w+)\s*\{([\s\S]*?)\n?\}/g;
const TAGGED_RE = /struct\s+\((0x[0-9a-fA-F]+)\)\s+(\w+)\s*\{([\s\S]*?)\n?\}/g;

function parseFields(body: string): Field[] {
    const out: Field[] = [];
    // handles both `field: T` per line and the one-line `{ queryId: uint64 }` form
    for (const raw of body.replace(/;/g, '\n').split('\n')) {
        const line = raw.split('//')[0].trim();
        if (!line || !line.includes(':')) continue;
        const i = line.indexOf(':');
        const name = line.slice(0, i).trim();
        const type = line.slice(i + 1).trim().replace(/[,}]\s*$/, '').trim();
        if (!/^[A-Za-z_]\w*$/.test(name)) continue;
        out.push({ name, type });
    }
    return out;
}

export function loadStructs(root = '.'): { tagged: Map<string, StructDef>; plain: Map<string, Field[]> } {
    const tagged = new Map<string, StructDef>();
    const plain = new Map<string, Field[]>();
    for (const f of FILES) {
        const src = readFileSync(`${root}/${f}`, 'utf8');
        for (const m of src.matchAll(TAGGED_RE)) {
            const def: StructDef = {
                tag: Number(m[1]), name: m[2], fields: parseFields(m[3]), file: f,
            };
            tagged.set(`${f}:${def.name}`, def);
        }
        for (const m of src.matchAll(PLAIN_RE)) {
            // skip the tagged ones (they also match PLAIN_RE without the tag part)
            if (src.slice(Math.max(0, m.index! - 12), m.index! + 8).includes('(0x')) continue;
            plain.set(m[1], parseFields(m[2]));
        }
    }
    return { tagged, plain };
}

export type Decoded = Record<string, any>;

/** Decode a slice against a field list. Throws if the layout does not fit. */
export function decodeFields(s: Slice, fields: Field[], plain: Map<string, Field[]>): Decoded {
    const out: Decoded = {};
    for (const f of fields) {
        const t = f.type;
        let m: RegExpMatchArray | null;
        if ((m = t.match(/^uint(\d+)$/))) {
            const n = Number(m[1]);
            out[f.name] = n > 32 ? s.loadUintBig(n) : s.loadUint(n);
        } else if ((m = t.match(/^int(\d+)$/))) {
            out[f.name] = s.loadIntBig(Number(m[1]));
        } else if ((m = t.match(/^bits(\d+)$/))) {
            out[f.name] = s.loadBits(Number(m[1]));
        } else if (t === 'coins') {
            out[f.name] = s.loadCoins();
        } else if (t === 'bool') {
            out[f.name] = s.loadBit();
        } else if (t === 'address') {
            out[f.name] = s.loadAddress();
        } else if (t === 'address?') {
            out[f.name] = s.loadMaybeAddress();
        } else if (t === 'cell') {
            out[f.name] = s.loadRef();
        } else if (t === 'cell?') {
            out[f.name] = s.loadMaybeRef();
        } else if ((m = t.match(/^Cell<(\w+)>$/))) {
            const inner = s.loadRef();
            const idef = plain.get(m[1]);
            out[f.name] = idef ? decodeFields(inner.beginParse(), idef, plain) : inner;
        } else if (t === 'RemainingBitsAndRefs') {
            out[f.name] = { bits: s.remainingBits, refs: s.remainingRefs };
            s.skip(s.remainingBits);
            while (s.remainingRefs) s.loadRef();
        } else {
            throw new Error(`unsupported field type ${t} (${f.name})`);
        }
    }
    return out;
}

/** Parse a wrapper-built body against a struct and assert exact consumption. */
export function roundTrip(body: Cell, def: StructDef, plain: Map<string, Field[]>) {
    const s = body.beginParse();
    const op = s.loadUint(32);
    if (op !== def.tag) throw new Error(`opcode ${op.toString(16)} != struct tag ${def.tag.toString(16)}`);
    const fields = decodeFields(s, def.fields, plain);
    return { fields, leftoverBits: s.remainingBits, leftoverRefs: s.remainingRefs };
}
