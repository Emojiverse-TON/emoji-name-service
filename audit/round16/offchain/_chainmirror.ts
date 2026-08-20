/**
 * A LINE-BY-LINE TypeScript mirror of `checkCanonicalName` in
 * contracts/emoji_registrar_v4.tolk (the full function, not the reduced
 * `scripts/segment-reference.ts`). Used only to search for divergence
 * candidates fast; every hit is re-confirmed against the real contract via the
 * `checkName` get method.
 */
export const ERR = {
    NAME_BYTES_MISMATCH: 452,
    NAME_TOO_LONG: 451,
    SKIN_TONE_BLOCKED: 440,
    CONFUSABLE_VARIANT: 450,
    NAME_NOT_UTF8: 457,
    NOT_EMOJI_CODEPOINT: 462,
    BARE_KEYCAP_BASE: 463,
    EMOJI_COUNT_MISMATCH: 456,
};

const MAX_NAME_BYTES = 111;

export function isNamespaceCodepoint(cp: number): boolean {
    if (cp >= 0x1f000) {
        if (cp >= 0x1f300 && cp <= 0x1f550) return true;
        if (cp >= 0x1f56f && cp <= 0x1f64f) return true;
        if (cp >= 0x1f680 && cp <= 0x1f6fc) return true;
        if (cp >= 0x1f90c && cp <= 0x1f9ff) return true;
        if (cp >= 0x1fa70 && cp <= 0x1faf8) return true;
        if (cp >= 0x1f1e6 && cp <= 0x1f251) return true;
        if (cp >= 0x1f7e0 && cp <= 0x1f7f0) return true;
        if (cp >= 0x1f170 && cp <= 0x1f19a) return true;
        if (cp === 0x1f004 || cp === 0x1f0cf) return true;
        if (cp >= 0xe0062 && cp <= 0xe0063) return true;
        if (cp === 0xe0065 || cp === 0xe0067) return true;
        if (cp === 0xe006c || cp === 0xe006e) return true;
        if (cp >= 0xe0073 && cp <= 0xe0074) return true;
        if (cp === 0xe0077 || cp === 0xe007f) return true;
        return false;
    }
    if (cp >= 0x2000) {
        if (cp >= 0x2600 && cp <= 0x2764) return true;
        if (cp >= 0x2795 && cp <= 0x27bf) return true;
        if (cp >= 0x2194 && cp <= 0x21aa) return true;
        if (cp >= 0x231a && cp <= 0x2328) return true;
        if (cp >= 0x23e9 && cp <= 0x23fa) return true;
        if (cp >= 0x25b6 && cp <= 0x25c0) return true;
        if (cp >= 0x2b05 && cp <= 0x2b1c) return true;
        if (cp >= 0x2b50 && cp <= 0x2b55) return true;
        if (cp >= 0x2122 && cp <= 0x2139) return true;
        if (cp >= 0x203c && cp <= 0x2049) return true;
        if (cp >= 0x3030 && cp <= 0x303d) return true;
        if (cp >= 0x3297 && cp <= 0x3299) return true;
        if (cp === 0x200d) return true;
        if (cp === 0x20e3) return true;
        if (cp === 0x23cf) return true;
        if (cp === 0x24c2) return true;
        if (cp === 0x2934 || cp === 0x2935) return true;
        if (cp === 0xfe0f) return true;
        return false;
    }
    if (cp >= 0x30 && cp <= 0x39) return true;
    if (cp === 0x23 || cp === 0x2a) return true;
    if (cp === 0xa9 || cp === 0xae) return true;
    return false;
}

/** Returns 0 or the exact error code the chain returns. */
export function checkCanonicalName(bytes: Buffer, emojiCount: number): number {
    if (bytes.length * 8 > MAX_NAME_BYTES * 8) return ERR.NAME_TOO_LONG;

    let b1 = 0, b2 = 0, b3 = 0;
    let pending = 0, cp = 0, cpMin = 0, units = 0;
    let prevWasZwj = false, riOpen = false, keycapOwed = false;

    for (const b of bytes) {
        if (b1 === 0xf0 && b2 === 0x9f && b3 === 0x8f && b >= 0xbb && b <= 0xbf) {
            return ERR.SKIN_TONE_BLOCKED;
        }
        if (b1 === 0xf0 && b2 === 0x9f) {
            if (b3 === 0x95 && b >= 0x91 && b <= 0xa7) return ERR.CONFUSABLE_VARIANT;
            if (b3 === 0x8c && b >= 0x96 && b <= 0x98) return ERR.CONFUSABLE_VARIANT;
            if (b3 === 0x97 && b === 0xb8) return ERR.CONFUSABLE_VARIANT;
            if (b3 === 0x98 && (b === 0x80 || b === 0x83 || b === 0x84 || b === 0x8c
                || b === 0x90 || b === 0x91
                || b === 0x97 || b === 0x99 || b === 0x9a
                || b === 0x9f || (b >= 0xa6 && b <= 0xa7)
                || b === 0xab || b === 0xaf || b === 0xb2 || b === 0xb6)) {
                return ERR.CONFUSABLE_VARIANT;
            }
            if (b3 === 0x91 && b === 0xbf) return ERR.CONFUSABLE_VARIANT;
            if (b3 === 0x92 && b === 0x9e) return ERR.CONFUSABLE_VARIANT;
            if (b3 === 0x93 && (b === 0x82 || b === 0xa5)) return ERR.CONFUSABLE_VARIANT;
            if (b3 === 0x94 && b === 0x82) return ERR.CONFUSABLE_VARIANT;
            if (b3 === 0x96 && (b === 0x90 || b === 0x96)) return ERR.CONFUSABLE_VARIANT;
            if (b3 === 0xab && (b === 0xa2 || b === 0xa4)) return ERR.CONFUSABLE_VARIANT;
            if (b3 === 0x99 && b === 0x81) return ERR.CONFUSABLE_VARIANT;
            if (b3 === 0xa9 && (b === 0xb5 || b === 0xb6)) return ERR.CONFUSABLE_VARIANT;
        }
        if (b2 === 0xe2 && ((b3 === 0x99 && b === 0xa5) || (b3 === 0x98 && b === 0xb9)
            || (b3 === 0x97 && b >= 0xbb && b <= 0xbe)
            || (b3 === 0x96 && (b === 0xaa || b === 0xab)))) {
            return ERR.CONFUSABLE_VARIANT;
        }
        b1 = b2; b2 = b3; b3 = b;

        let complete = false;
        if (pending === 0) {
            if (b < 0x80) { cp = b; complete = true; cpMin = 0; }
            else if (b < 0xc0) return ERR.NAME_NOT_UTF8;
            else if (b < 0xe0) { pending = 1; cp = b & 0x1f; cpMin = 0x80; }
            else if (b < 0xf0) { pending = 2; cp = b & 0x0f; cpMin = 0x800; }
            else if (b < 0xf8) { pending = 3; cp = b & 0x07; cpMin = 0x10000; }
            else return ERR.NAME_NOT_UTF8;
        } else {
            if ((b & 0xc0) !== 0x80) return ERR.NAME_NOT_UTF8;
            cp = (cp << 6) | (b & 0x3f);
            pending -= 1;
            complete = pending === 0;
        }

        if (complete) {
            if (cp < cpMin) return ERR.NAME_NOT_UTF8;
            if (cp >= 0xd800 && cp <= 0xdfff) return ERR.NAME_NOT_UTF8;
            if (cp > 0x10ffff) return ERR.NAME_NOT_UTF8;

            if (!isNamespaceCodepoint(cp)) return ERR.NOT_EMOJI_CODEPOINT;

            const isZwj = cp === 0x200d;
            const isRi = cp >= 0x1f1e6 && cp <= 0x1f1ff;
            let newUnit = true;
            if (prevWasZwj) newUnit = false;
            else if (isZwj || cp === 0xfe0f || cp === 0x20e3
                || (cp >= 0xe0020 && cp <= 0xe007f)
                || (cp >= 0x1f3fb && cp <= 0x1f3ff)) newUnit = false;
            else if (isRi && riOpen) newUnit = false;

            if (newUnit && keycapOwed) return ERR.BARE_KEYCAP_BASE;
            if (cp === 0x20e3) {
                if (!keycapOwed) return ERR.BARE_KEYCAP_BASE;
                keycapOwed = false;
            }
            if (newUnit) keycapOwed = cp < 0x80;

            if (newUnit) units += 1;
            prevWasZwj = isZwj;
            riOpen = isRi ? !riOpen : false;
        }
    }
    if (pending !== 0) return ERR.NAME_NOT_UTF8;
    if (keycapOwed) return ERR.BARE_KEYCAP_BASE;
    if (units !== emojiCount) return ERR.EMOJI_COUNT_MISMATCH;
    return 0;
}
