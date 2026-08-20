// Faithful TypeScript transcriptions of the TWO segmentation loops in
// contracts/emoji_registrar_v4.tolk, used only to PREDICT so the sweep can be
// narrowed. Every prediction that matters is confirmed against the compiled
// bytecode; `verifyModel` in S3 measures the transcription against the chain.
export const ERR = {
    BAD_EMOJI_COUNT: 412, TOO_MANY_EMOJI: 435, SKIN_TONE: 440, CONFUSABLE: 450,
    TOO_LONG: 451, COUNT_MISMATCH: 456, NOT_UTF8: 457, BAD_CONTENT: 460,
    NOT_EMOJI_CP: 462, BARE_KEYCAP: 463, BAD_VS: 471,
};

import { isNamespaceCodepoint } from './_h';

// ERR_BAD_VARIATION_SELECTOR — read from the contract at 464? resolved in S3.
export let ERR_BAD_VARIATION_SELECTOR = 471;   // contract line 944
export function setBadVs(n: number) { ERR_BAD_VARIATION_SELECTOR = n; }

const MAX_NAME_BYTES = 110;
const MAX_EMOJI_COUNT = 7;
const URI_CELL_BITS_X_MAX = 1016 * 3;   // URI_CELL_BITS * URI_MAX_CELLS, contract lines 241-242

/** Transcription of `checkCanonicalName` (minus the hash binding). */
export function modelCheckCanonical(buf: Buffer, emojiCount: number): number {
    if (buf.length > MAX_NAME_BYTES) return ERR.TOO_LONG;
    let b1 = 0, b2 = 0, b3 = 0;
    let pending = 0, cp = 0, cpMin = 0, units = 0;
    let prevWasZwj = false, prevWasVs16 = false, riOpen = false, keycapOwed = false;
    let tagOpen = false, tagLen = 0, tagAcc = 0;
    for (const b of buf) {
        if (b1 === 0xF0 && b2 === 0x9F && b3 === 0x8F && b >= 0xBB && b <= 0xBF) return ERR.SKIN_TONE;
        if (b1 === 0xF0 && b2 === 0x9F) {
            if (b3 === 0x95 && b >= 0x91 && b <= 0xA7) return ERR.CONFUSABLE;
            if (b3 === 0x8C && b >= 0x96 && b <= 0x98) return ERR.CONFUSABLE;
            if (b3 === 0x97 && b === 0xB8) return ERR.CONFUSABLE;
            if (b3 === 0x98 && (b === 0x80 || b === 0x83 || b === 0x84 || b === 0x8C
                || b === 0x90 || b === 0x91 || b === 0x97 || b === 0x99 || b === 0x9A
                || b === 0x9F || (b >= 0xA6 && b <= 0xA7) || b === 0xAB || b === 0xAF
                || b === 0xB2 || b === 0xB6)) return ERR.CONFUSABLE;
            if (b3 === 0x91 && b === 0xBF) return ERR.CONFUSABLE;
            if (b3 === 0x92 && b === 0x9E) return ERR.CONFUSABLE;
            if (b3 === 0x93 && (b === 0x82 || b === 0xA5)) return ERR.CONFUSABLE;
            if (b3 === 0x94 && b === 0x82) return ERR.CONFUSABLE;
            if (b3 === 0x96 && (b === 0x90 || b === 0x96)) return ERR.CONFUSABLE;
            if (b3 === 0xAB && (b === 0xA2 || b === 0xA4)) return ERR.CONFUSABLE;
            if (b3 === 0x99 && b === 0x81) return ERR.CONFUSABLE;
            if (b3 === 0xA9 && (b === 0xB5 || b === 0xB6)) return ERR.CONFUSABLE;
        }
        if (b2 === 0xE2 && ((b3 === 0x99 && b === 0xA5) || (b3 === 0x98 && b === 0xB9)
            || (b3 === 0x97 && b >= 0xBB && b <= 0xBE)
            || (b3 === 0x96 && (b === 0xAA || b === 0xAB)))) return ERR.CONFUSABLE;
        b1 = b2; b2 = b3; b3 = b;

        let complete = false;
        if (pending === 0) {
            if (b < 0x80) { cp = b; complete = true; cpMin = 0; }
            else if (b < 0xC0) return ERR.NOT_UTF8;
            else if (b < 0xE0) { pending = 1; cp = b & 0x1F; cpMin = 0x80; }
            else if (b < 0xF0) { pending = 2; cp = b & 0x0F; cpMin = 0x800; }
            else if (b < 0xF8) { pending = 3; cp = b & 0x07; cpMin = 0x10000; }
            else return ERR.NOT_UTF8;
        } else {
            if ((b & 0xC0) !== 0x80) return ERR.NOT_UTF8;
            cp = (cp << 6) | (b & 0x3F);
            pending -= 1;
            complete = pending === 0;
        }
        if (complete) {
            if (cp < cpMin) return ERR.NOT_UTF8;
            if (cp >= 0xD800 && cp <= 0xDFFF) return ERR.NOT_UTF8;
            if (cp > 0x10FFFF) return ERR.NOT_UTF8;
        }
        if (complete) {
            if (!isNamespaceCodepoint(cp)) return ERR.NOT_EMOJI_CP;
            const isZwj = cp === 0x200D;
            const isRi = cp >= 0x1F1E6 && cp <= 0x1F1FF;
            // ---- R30-1, the patch under review ----
            const isContinuerCp = isZwj || cp === 0xFE0F || cp === 0x20E3
                || (cp >= 0xE0020 && cp <= 0xE007F) || (cp >= 0x1F3FB && cp <= 0x1F3FF);
            if (prevWasZwj && isContinuerCp) return ERR.NOT_EMOJI_CP;
            // ---------------------------------------
            let newUnit = true;
            if (prevWasZwj) newUnit = false;
            else if (isZwj || cp === 0xFE0F || cp === 0x20E3
                || (cp >= 0xE0020 && cp <= 0xE007F) || (cp >= 0x1F3FB && cp <= 0x1F3FF)) newUnit = false;
            else if (isRi && riOpen) newUnit = false;

            if (newUnit && keycapOwed) return ERR.BARE_KEYCAP;
            if (cp === 0x20E3) {
                if (!keycapOwed) return ERR.BARE_KEYCAP;
                keycapOwed = false;
            }
            if (newUnit) keycapOwed = cp < 0x80;

            if (cp >= 0xE0020 && cp <= 0xE007F) {
                if (!tagOpen) return ERR.NOT_EMOJI_CP;
                if (cp === 0xE007F) {
                    if (tagLen !== 5) return ERR.NOT_EMOJI_CP;
                    if (tagAcc !== 0x6762736374 && tagAcc !== 0x6762656E67 && tagAcc !== 0x6762776C73)
                        return ERR.NOT_EMOJI_CP;
                    tagOpen = false; tagLen = 0; tagAcc = 0;
                } else {
                    tagLen += 1;
                    if (tagLen > 5) return ERR.NOT_EMOJI_CP;
                    tagAcc = tagAcc * 256 + (cp - 0xE0000);
                }
            } else {
                if (tagLen !== 0) return ERR.NOT_EMOJI_CP;
                tagOpen = cp === 0x1F3F4;
            }

            if (cp === 0xFE0F) {
                if (units === 0) return ERR_BAD_VARIATION_SELECTOR;
                if (prevWasVs16) return ERR_BAD_VARIATION_SELECTOR;
            }

            if (newUnit) units += 1;
            prevWasZwj = isZwj;
            prevWasVs16 = cp === 0xFE0F;
            riOpen = isRi ? !riOpen : false;
        }
    }
    if (pending !== 0) return ERR.NOT_UTF8;
    if (keycapOwed) return ERR.BARE_KEYCAP;
    if (prevWasZwj) return ERR.NOT_EMOJI_CP;
    if (tagLen !== 0) return ERR.NOT_EMOJI_CP;
    if (units !== emojiCount) return ERR.COUNT_MISMATCH;
    return 0;
}

/** Transcription of the `checkName` GET METHOD (walk + R14B1-8 bounds). */
export function modelCheckName(s: string, emojiCount: number): number {
    const buf = Buffer.from(s, 'utf8');
    const e = modelCheckCanonical(buf, emojiCount);
    if (e !== 0) return e;
    if (emojiCount < 1) return ERR.BAD_EMOJI_COUNT;
    if (emojiCount > MAX_EMOJI_COUNT) return ERR.TOO_MANY_EMOJI;
    let encodedBits = 0;
    for (const ub of buf) encodedBits += (ub === 0x23 || ub === 0x3F || ub >= 0x80) ? 24 : 8;
    if (encodedBits > URI_CELL_BITS_X_MAX) return ERR.BAD_CONTENT;
    return 0;
}

/** Transcription of the `emojiUnitsOf` GET METHOD. Returns units, or -code on throw. */
export function modelUnitsOf(s: string): number {
    const buf = Buffer.from(s, 'utf8');
    let pending = 0, cp = 0, cpMin = 0, units = 0;
    let prevWasZwj = false, riOpen = false;
    for (const b of buf) {
        let complete = false;
        if (pending === 0) {
            if (b < 0x80) { cp = b; complete = true; cpMin = 0; }
            else if (b < 0xC0) return -ERR.NOT_UTF8;
            else if (b < 0xE0) { pending = 1; cp = b & 0x1F; cpMin = 0x80; }
            else if (b < 0xF0) { pending = 2; cp = b & 0x0F; cpMin = 0x800; }
            else if (b < 0xF8) { pending = 3; cp = b & 0x07; cpMin = 0x10000; }
            else return -ERR.NOT_UTF8;
        } else {
            if ((b & 0xC0) !== 0x80) return -ERR.NOT_UTF8;
            cp = (cp << 6) | (b & 0x3F);
            pending -= 1;
            complete = pending === 0;
        }
        if (complete) {
            if (cp < cpMin) return -ERR.NOT_UTF8;
            if (cp >= 0xD800 && cp <= 0xDFFF) return -ERR.NOT_UTF8;
            if (cp > 0x10FFFF) return -ERR.NOT_UTF8;
            const isZwj = cp === 0x200D;
            const isRi = cp >= 0x1F1E6 && cp <= 0x1F1FF;
            let newUnit = true;
            if (prevWasZwj) newUnit = false;
            else if (isZwj || cp === 0xFE0F || cp === 0x20E3
                || (cp >= 0xE0020 && cp <= 0xE007F) || (cp >= 0x1F3FB && cp <= 0x1F3FF)) newUnit = false;
            else if (isRi && riOpen) newUnit = false;
            if (newUnit) units += 1;
            prevWasZwj = isZwj;
            riOpen = isRi ? !riOpen : false;
        }
    }
    if (pending !== 0) return -ERR.NOT_UTF8;
    return units;
}
