/**
 * segment-reference.ts — the EXACT algorithm the registrar runs in TVM.
 *
 * V7-28b. Kept here as an independently-readable reference so the Tolk
 * implementation can be diffed against it and so the exhaustive equivalence
 * test has something to compare to. Operates on UTF-8 BYTES, like the contract.
 */
export function segmentUnits(bytes: Uint8Array): number | null {
    let units = 0;
    let pending = 0;
    let cp = 0;
    let prevWasZwj = false;
    let riOpen = false;

    for (const b of bytes) {
        if (pending === 0) {
            if (b < 0x80) { cp = b; }
            else if (b < 0xc0) { return null; }                 // stray continuation
            else if (b < 0xe0) { pending = 1; cp = b & 0x1f; continue; }
            else if (b < 0xf0) { pending = 2; cp = b & 0x0f; continue; }
            else if (b < 0xf8) { pending = 3; cp = b & 0x07; continue; }
            else { return null; }                               // 5-byte form, illegal
        } else {
            if ((b & 0xc0) !== 0x80) return null;               // truncated sequence
            cp = (cp << 6) | (b & 0x3f);
            pending -= 1;
            if (pending !== 0) continue;
        }

        // --- one complete codepoint in `cp` ---
        const isVs16 = cp === 0xfe0f;
        const isZwj = cp === 0x200d;
        const isKeycap = cp === 0x20e3;
        const isTag = cp >= 0xe0020 && cp <= 0xe007f;
        const isSkin = cp >= 0x1f3fb && cp <= 0x1f3ff;
        const isRi = cp >= 0x1f1e6 && cp <= 0x1f1ff;

        let newUnit: boolean;
        if (prevWasZwj) newUnit = false;                        // ZWJ joins what follows
        else if (isVs16 || isZwj || isKeycap || isTag || isSkin) newUnit = false;
        else if (isRi && riOpen) newUnit = false;                // closes a flag pair
        else newUnit = true;

        if (newUnit) units += 1;
        prevWasZwj = isZwj;
        riOpen = isRi ? !riOpen : false;
    }
    if (pending !== 0) return null;                             // truncated at the end
    return units;
}
