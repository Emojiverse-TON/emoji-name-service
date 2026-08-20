// R17 "name -> hash -> index -> resolution" angle — corpus builder.
// Additive only; nothing under contracts/, wrappers/, tests/, scripts/ is touched.
import { readFileSync } from 'fs';
import { createHash } from 'crypto';

const ROOT = new URL('../../../', import.meta.url).pathname;

export interface FrozenTable {
    counts: { codepoints: number; sequences: number };
    codepoints: string[];   // "U+1f600"
    sequences: string[];    // "1f1e6-1f1e8"
}

export function frozen(): FrozenTable {
    return JSON.parse(readFileSync(ROOT + 'wrappers/emoji-table.json', 'utf-8'));
}

/** "U+1f600" -> "\u{1F600}"; "1f1e6-1f1e8" -> the two-codepoint string. */
export const fromHexSeq = (s: string) =>
    s.replace(/^U\+/, '').split('-').map(h => String.fromCodePoint(parseInt(h, 16))).join('');

export const hex = (s: string) =>
    [...s].map(c => c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')).join(' ');

export const bytesHex = (s: string) => Buffer.from(s, 'utf-8').toString('hex').toUpperCase();

/** sha256 over the raw UTF-8 bytes — the one convention the whole system uses. */
export const sha = (s: string | Buffer): bigint =>
    BigInt('0x' + createHash('sha256')
        .update(typeof s === 'string' ? Buffer.from(s, 'utf-8') : s).digest('hex'));

/**
 * THE CORPUS. Every unit in the frozen table, in the RAW spelling the table
 * records (which is NOT necessarily the canonical spelling — VS-16 is applied by
 * the normalizer, and the table stores what the normalizer produced).
 */
export function corpusUnits(): string[] {
    const t = frozen();
    return [...t.codepoints.map(fromHexSeq), ...t.sequences.map(fromHexSeq)];
}

export function conformanceVectors(): any[] {
    return JSON.parse(readFileSync(ROOT + 'conformance-vectors.json', 'utf-8')).vectors;
}

export const B = (b: bigint) => '0x' + b.toString(16).padStart(64, '0');
