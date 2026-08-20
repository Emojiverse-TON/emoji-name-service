/**
 * R30/S8 — the zone.json pin that zoneDescriptor.ts asks for and nothing had.
 *
 * `integration/tonapi/zoneDescriptor.ts:1706-1720` documents this check in prose
 * and says, verbatim: "THE PIN DOES NOT EXIST YET AND SHOULD ... That file is
 * outside `integration/` and was not editable in the round this shipped, which
 * is why the check lives here and the pin is written out rather than added."
 *
 * R30 edits `integration/zone.json` (a new `scanners` block, and a correction to
 * `nft.item._absentNote`), so the pin is worth having now for a reason beyond
 * tidiness: `zoneJsonProblems()` only compares a NAMED list of fields, so an
 * edit that adds or corrects anything outside that list is unchecked by
 * construction. Adding the pin means at least the checked fields are checked by
 * CI, and the run is the thing that proves the R30 edits did not disturb them.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { zoneJsonProblems } from '../../../integration/tonapi/zoneDescriptor';
import { log } from './_scan';

const ZONE_JSON = 'integration/zone.json';

describe('R30/S8 — integration/zone.json', () => {

    it('S8-1 — parses, and agrees with the TypeScript descriptor', () => {
        const raw = readFileSync(ZONE_JSON, 'utf-8');
        const j = JSON.parse(raw);
        const problems = zoneJsonProblems(j);
        log();
        for (const p of problems) log('  ' + p);
        log(`  ${problems.length} disagreement(s) with integration/tonapi/zoneDescriptor.ts`);
        expect(problems).toEqual([]);
    });

    it('S8-2 — preflight K-3 still reads zone.collection, not a nested one', () => {
        // scripts/preflightCore.ts:1343 pins the address with
        //   ['K-3', 'integration/zone.json', /"collection"\s*:\s*"([^"]*)"/]
        // i.e. the FIRST string-valued "collection" key in the file. Any block
        // added above `zone` — or any new `"collection": "<addr>"` inside a new
        // block — silently repoints that check at the wrong string.
        const raw = readFileSync(ZONE_JSON, 'utf-8');
        const m = raw.match(/"collection"\s*:\s*"([^"]*)"/);
        const j = JSON.parse(raw);
        log();
        log(`  K-3 regex first match : ${m?.[1]}`);
        log(`  zone.collection       : ${j.zone.collection}`);
        expect(m).not.toBeNull();
        expect(m![1]).toBe(j.zone.collection);
    });

    it('S8-3 — the R30 scanners block is present and self-describing', () => {
        const j = JSON.parse(readFileSync(ZONE_JSON, 'utf-8'));
        const s = j.scanners;
        expect(s).toBeTruthy();
        for (const k of ['toncenter', 'tonapi', 'tonscan', 'dton', 'gasCeilings', 'metadata']) {
            expect(Object.keys(s), `scanners.${k} missing`).toContain(k);
        }
        // The three facts a partner is most likely to act on.
        expect(s.toncenter.dnsEntries.verdict).toContain('NEVER WRITTEN');
        expect(s.gasCeilings.liteserver_runSmcMethod.gas).toBe(300000);
        expect(s.tonapi.dnsResolveGuard.reachableLabelBytes['emojiverse.ton']).toEqual([33, 37]);
        log();
        log('  scanners.' + Object.keys(s).filter((k) => !k.startsWith('_')).join(', scanners.'));
    });

    it('S8-4 — the corrected toncenter note no longer claims a symbol that does not exist', () => {
        const j = JSON.parse(readFileSync(ZONE_JSON, 'utf-8'));
        const note: string = j.nft.item._absentNote;
        log();
        log('  There is no `DetectInterface` symbol in toncenter/ton-index-worker.');
        log('  The classes are InterfacesDetector (InterfacesDetector.h:14),');
        log('  NftItemDetectorR and NftCollectionDetectorR (Tokens.h:67, :119).');
        log('  The old note named a non-existent symbol AND the wrong mechanism.');
        expect(note).toContain('R30 CORRECTION');
        expect(note).toContain('get_nft_data ALONE');
        expect(note).toContain('Tokens.cpp:190');
    });
});
