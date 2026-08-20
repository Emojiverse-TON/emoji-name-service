/**
 * An INDEPENDENT TypeScript mirror of contracts/emoji_registrar_v4.tolk's
 * `checkCanonicalName` + `isNamespaceCodepoint`, transcribed from the Tolk
 * source (lines 930-1283) and from nothing else. Used to (a) reproduce R16's
 * mirror claim without reusing R16's mirror, and (b) sweep millions of names
 * off-chain after proving the mirror equals the chain on a large sample.
 */
export const ERR = {
    SKIN: 440, CONFUSABLE: 450, TOO_LONG: 451, COUNT: 456,
    UTF8: 457, BYTES: 439, NOT_EMOJI: 462, KEYCAP: 463, OK: 0,
} as const;

const MAX_NAME_BYTES = 111;

/** contracts/emoji_registrar_v4.tolk:930-982 */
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

/** contracts/emoji_registrar_v4.tolk:984-1283. Returns {err, units}. */
export function checkCanonicalName(bytes: Uint8Array, emojiCount: number): { err: number; units: number } {
    if (bytes.length > MAX_NAME_BYTES) return { err: ERR.TOO_LONG, units: -1 };
    let b1 = 0, b2 = 0, b3 = 0;
    let pending = 0, cp = 0, cpMin = 0, units = 0;
    let prevWasZwj = false, riOpen = false, keycapOwed = false;

    for (const b of bytes) {
        // skin tones: F0 9F 8F BB..BF
        if (b1 === 0xf0 && b2 === 0x9f && b3 === 0x8f && b >= 0xbb && b <= 0xbf)
            return { err: ERR.SKIN, units: -1 };
        if (b1 === 0xf0 && b2 === 0x9f) {
            if (b3 === 0x95 && b >= 0x91 && b <= 0xa7) return { err: ERR.CONFUSABLE, units: -1 };
            if (b3 === 0x8c && b >= 0x96 && b <= 0x98) return { err: ERR.CONFUSABLE, units: -1 };
            if (b3 === 0x97 && b === 0xb8) return { err: ERR.CONFUSABLE, units: -1 };
            if (b3 === 0x98 && (b === 0x80 || b === 0x83 || b === 0x84 || b === 0x8c
                || b === 0x90 || b === 0x91 || b === 0x97 || b === 0x99 || b === 0x9a
                || b === 0x9f || (b >= 0xa6 && b <= 0xa7) || b === 0xab || b === 0xaf
                || b === 0xb2 || b === 0xb6)) return { err: ERR.CONFUSABLE, units: -1 };
            if (b3 === 0x91 && b === 0xbf) return { err: ERR.CONFUSABLE, units: -1 };
            if (b3 === 0x92 && b === 0x9e) return { err: ERR.CONFUSABLE, units: -1 };
            if (b3 === 0x93 && (b === 0x82 || b === 0xa5)) return { err: ERR.CONFUSABLE, units: -1 };
            if (b3 === 0x94 && b === 0x82) return { err: ERR.CONFUSABLE, units: -1 };
            if (b3 === 0x96 && (b === 0x90 || b === 0x96)) return { err: ERR.CONFUSABLE, units: -1 };
            if (b3 === 0xab && (b === 0xa2 || b === 0xa4)) return { err: ERR.CONFUSABLE, units: -1 };
            if (b3 === 0x99 && b === 0x81) return { err: ERR.CONFUSABLE, units: -1 };
            if (b3 === 0xa9 && (b === 0xb5 || b === 0xb6)) return { err: ERR.CONFUSABLE, units: -1 };
        }
        if (b2 === 0xe2 && ((b3 === 0x99 && b === 0xa5) || (b3 === 0x98 && b === 0xb9)
            || (b3 === 0x97 && b >= 0xbb && b <= 0xbe)
            || (b3 === 0x96 && (b === 0xaa || b === 0xab))))
            return { err: ERR.CONFUSABLE, units: -1 };
        b1 = b2; b2 = b3; b3 = b;

        let complete = false;
        if (pending === 0) {
            if (b < 0x80) { cp = b; complete = true; cpMin = 0; }
            else if (b < 0xc0) return { err: ERR.UTF8, units: -1 };
            else if (b < 0xe0) { pending = 1; cp = b & 0x1f; cpMin = 0x80; }
            else if (b < 0xf0) { pending = 2; cp = b & 0x0f; cpMin = 0x800; }
            else if (b < 0xf8) { pending = 3; cp = b & 0x07; cpMin = 0x10000; }
            else return { err: ERR.UTF8, units: -1 };
        } else {
            if ((b & 0xc0) !== 0x80) return { err: ERR.UTF8, units: -1 };
            cp = (cp << 6) | (b & 0x3f);
            pending -= 1;
            complete = pending === 0;
        }
        if (complete) {
            if (cp < cpMin) return { err: ERR.UTF8, units: -1 };
            if (cp >= 0xd800 && cp <= 0xdfff) return { err: ERR.UTF8, units: -1 };
            if (cp > 0x10ffff) return { err: ERR.UTF8, units: -1 };
            if (!isNamespaceCodepoint(cp)) return { err: ERR.NOT_EMOJI, units: -1 };

            const isZwj = cp === 0x200d;
            const isRi = cp >= 0x1f1e6 && cp <= 0x1f1ff;
            let newUnit = true;
            if (prevWasZwj) newUnit = false;
            else if (isZwj || cp === 0xfe0f || cp === 0x20e3
                || (cp >= 0xe0020 && cp <= 0xe007f)
                || (cp >= 0x1f3fb && cp <= 0x1f3ff)) newUnit = false;
            else if (isRi && riOpen) newUnit = false;

            if (newUnit && keycapOwed) return { err: ERR.KEYCAP, units: -1 };
            if (cp === 0x20e3) {
                if (!keycapOwed) return { err: ERR.KEYCAP, units: -1 };
                keycapOwed = false;
            }
            if (newUnit) keycapOwed = cp < 0x80;
            if (newUnit) units += 1;
            prevWasZwj = isZwj;
            riOpen = isRi ? !riOpen : false;
        }
    }
    if (pending !== 0) return { err: ERR.UTF8, units: -1 };
    if (keycapOwed) return { err: ERR.KEYCAP, units: -1 };
    if (units !== emojiCount) return { err: ERR.COUNT, units };
    return { err: ERR.OK, units };
}

/** contracts/emoji_registrar_v4.tolk:4079-4142 — the published oracle. */
export function checkName(bytes: Uint8Array, emojiCount: number): number {
    const r = checkCanonicalName(bytes, emojiCount);
    if (r.err !== 0) return r.err;
    if (emojiCount < 1) return 412;
    if (emojiCount > 7) return 435;
    let encoded = 0;
    for (const b of bytes) encoded += (b === 0x23 || b === 0x3f) ? 24 : 8;
    if (encoded > 1023) return 460;
    return 0;
}
