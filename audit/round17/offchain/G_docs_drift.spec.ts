// R17-OFFCHAIN-G. DOCS vs CODE, measured.
//
// Every quantitative or behavioural claim in README_BACKEND.md,
// docs/LAUNCH_READINESS.md, docs/FRONTEND_TOUCHPOINTS.md,
// docs/WALLET_INTEGRATION.md, docs/INTEGRATION_FLEXIBILITY.md, docs/PRICING.md
// and STATUS.md that can be checked against the code, checked against the code.
import { describe, it, expect } from 'vitest';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { readFileSync, readdirSync } from 'fs';
import { execSync } from 'child_process';
import {
    deployStack, GRAM, YEAR, ITEM_CODE, regNameHash, uriSuffixCell, register, wire, num,
} from './_states';
import { itemAddress, itemSetRecordBody } from '../../../wrappers/EmojiNft';
import {
    adminMintBody, adminImportBody, DEFAULT_AUCTION_DURATION, BID_EXTENSION,
    RENEWAL_PRICES, encodeUriSuffix,
} from '../../../wrappers/EmojiRegistrarV4';
import { attest, ATT_PURPOSE, sigUntil, exitOrRefusal, registerOps } from '../../../tests/_fixture';
import { BLOCKED_GROUPS, normalizeEmojiName } from '../../../wrappers/normalization';
import { BASE_FORMAT } from '../../../integration/emojiZone';
import { createHash } from 'crypto';

type Row = { doc: string; claim: string; truth: string; verdict: 'FALSE' | 'STALE' | 'true' };
const rows: Row[] = [];
const say = (doc: string, claim: string, truth: string, verdict: Row['verdict']) => {
    rows.push({ doc, claim, truth, verdict });
};
const g = (n: bigint) => (Number(n) / 1e9).toFixed(4);

describe('R17-OC-G — docs vs code', () => {
    it('static claims', () => {
        // ---- test counts -------------------------------------------------
        const suites = readdirSync('tests').filter(f => f.endsWith('.spec.ts'));
        const its = Number(execSync(`grep -hoa "\\bit(\\|\\btest(" tests/*.spec.ts | wc -l`).toString().trim());
        say('README_BACKEND.md:7', '"1,400 tests across 78 suites"',
            `${suites.length} suites, ${its} it()/test() call sites`, its >= 1400 ? 'true' : 'STALE');
        say('docs/LAUNCH_READINESS.md:2,48', '"745 tests green" / "745 sandbox tests across 52 suites"',
            `${suites.length} suites, ${its} it()/test() call sites`, 'STALE');
        say('docs/WALLET_INTEGRATION.md:129', '"the ~630 existing tests"',
            `${its}`, 'STALE');

        // ---- code hashes -------------------------------------------------
        const h = (n: string) => Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf8'))
            .hash().toString('hex').slice(0, 16).toUpperCase();
        // R24: re-published from a fresh `npm run build`. R24-1/2/3/4/5/6 moved
        // the registrar and R24-4's `AnnounceMinter` moved the collection; the
        // item and resolver are byte-identical, so no item ADDRESS moved.
        // R24 ROUND TWO moved the registrar again and ONLY the registrar
        // (AC1092413F566DA3 -> 684350F263ED6161): R24-7 deleted
        // `Auction.policyHash`, R24-5b moved the cell-headroom guard off `Reveal`
        // onto `StartAuction`, R24-6b made the permissionless `CancelAuction`
        // refund instead of confiscate, and R24-4b added `CancelNftCollection`.
        // R24-3's item sweep is comments only, which is why the item did not move.
        const pins: [string, string][] = [
            ['emoji_registrar_v4', '684350F263ED6161'], ['emoji_resolver_v2', '7BFE19CF5355A12E'],
            ['emoji_nft_collection', '83BF3A15E5CC2C9E'], ['emoji_nft_item', '4C003EEAD3783C52'],
        ];
        for (const [n, want] of pins)
            say('README_BACKEND.md:10-12 / LAUNCH_READINESS.md:14-19', `${n} = ${want}`,
                h(n), h(n) === want ? 'true' : 'FALSE');

        // ---- ops that do not exist ---------------------------------------
        const src = readFileSync('contracts/emoji_registrar_v4.tolk', 'utf8')
            + readFileSync('contracts/emoji_nft_collection.tolk', 'utf8')
            + readFileSync('contracts/emoji_resolver_v2.tolk', 'utf8')
            + readFileSync('wrappers/EmojiRegistrarV4.ts', 'utf8')
            + readFileSync('wrappers/EmojiNft.ts', 'utf8');
        for (const op of ['ReserveBatch', 'ReleaseReserved', 'LockMaxEmojiCount'])
            say('docs/LAUNCH_READINESS.md deploy sequence / MUST-decide list',
                `deploy step references \`${op}\``,
                src.includes(op) ? 'exists' : 'NO SUCH OP anywhere in contracts/ or wrappers/',
                src.includes(op) ? 'true' : 'FALSE');

        // ---- MAX_RESOLVERS -----------------------------------------------
        const maxRes = /const MAX_RESOLVERS: int = (\d+)/.exec(src)![1];
        say('docs/FRONTEND_TOUCHPOINTS.md:65', '"The resolver set is capped at **8** (ERR_TOO_MANY_RESOLVERS, 454)"',
            `MAX_RESOLVERS = ${maxRes} (error code 454 is right)`, maxRes === '8' ? 'true' : 'FALSE');

        // ---- version() ----------------------------------------------------
        const regVer = /const CONTRACT_VERSION[^=]*= *(\d+)/.exec(src)?.[1] ?? '?';
        const resVer = /get fun version\(\): int \{\s*return (\d+);/.exec(
            readFileSync('contracts/emoji_resolver_v2.tolk', 'utf8'))![1];
        const colVer = /get fun version\(\): int \{\s*return (\d+);/.exec(
            readFileSync('contracts/emoji_nft_collection.tolk', 'utf8'))![1];
        say('docs/INTEGRATION_FLEXIBILITY.md §6', '"version() on registrar (3), collection (2), resolver v2 (2)"',
            `registrar ${regVer}, collection ${colVer}, resolver ${resVer}`,
            resVer === '2' ? 'true' : 'FALSE');

        // ---- auction duration ---------------------------------------------
        const amin = /const AUCTION_MIN_DURATION: int = (\d+)/.exec(src)![1];
        const amax = /const AUCTION_MAX_DURATION: int = (\d+)/.exec(src)![1];
        say('docs/LAUNCH_READINESS.md "What is proven"', '"Singles by auction — 36h lots from first bid"',
            `bounds ${Number(amin) / 3600}h..${Number(amax) / 86400}d; wrapper DEFAULT_AUCTION_DURATION = ` +
            `${DEFAULT_AUCTION_DURATION / 3600}h; BID_EXTENSION = ${BID_EXTENSION / 3600}h`, 'FALSE');

        // ---- renewal price -------------------------------------------------
        say('docs/LAUNCH_READINESS.md MUST-decide #4',
            '"2-emoji renewal ... 3 GRAM ships unless changed now"',
            `RENEW_2 = ${g(RENEWAL_PRICES[2])} GRAM (3 GRAM is RENEW_4, the 4-emoji tier)`, 'FALSE');

        // ---- namespace size --------------------------------------------------
        const table = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
        say('integration/emojiZone.ts:18',
            '"must accept every one of the 728 canonical sequences and 1359 code points"',
            `frozen table: ${table.counts.sequences} sequences, ${table.counts.codepoints} codepoints`,
            (table.counts.sequences === 728 && table.counts.codepoints === 1359) ? 'true' : 'FALSE');
        say('docs/VERCEL_NFT_PIPELINE.md §5 collection.json',
            '"a frozen 2,055-unit namespace"',
            `${table.counts.sequences + table.counts.codepoints} units in the frozen table`,
            (table.counts.sequences + table.counts.codepoints) === 2055 ? 'true' : 'FALSE');

        // ---- blocked confusables ---------------------------------------------
        const blockedMembers = BLOCKED_GROUPS.reduce((n, g2) => n + g2.block.length, 0);
        const blockedAll = BLOCKED_GROUPS.reduce((n, g2) => n + g2.block.length + 1, 0);
        say('docs/LAUNCH_READINESS.md anti-spoof table',
            '"Imperceptible look-alikes — 63 emoji across 23 groups, exit 450"',
            `${BLOCKED_GROUPS.length} groups, ${blockedMembers} blocked members ` +
            `(${blockedAll} counting the survivors)`,
            (BLOCKED_GROUPS.length === 23 && blockedMembers === 63) ? 'true' : 'FALSE');
        say('docs/LAUNCH_READINESS.md SHOULD #7',
            '"the signer can enforce it by checking the 35 blocked emoji"',
            `${blockedMembers} blocked members`, blockedMembers === 35 ? 'true' : 'FALSE');

        // ---- VS-16 policy ------------------------------------------------------
        const star = normalizeEmojiName('⭐️⭐️'), heart = normalizeEmojiName('❤❤');
        say('docs/LAUNCH_READINESS.md anti-spoof table',
            '"VS-16 invisible variant | CLOSED — stripped, identical hashes"',
            `V7-25 canonicalises TO the VS-16-BEARING form: "❤❤" -> ` +
            JSON.stringify(heart.canonical) + ` (${[...heart.canonical].length} cps), ` +
            `"⭐️⭐️" -> ` + JSON.stringify(star.canonical) + ` (${[...star.canonical].length} cps)`,
            'FALSE');

        // ---- the published walk transcript ---------------------------------------
        say('docs/LAUNCH_READINESS.md "What is proven" walk transcript',
            '"\\0emoji\\0🚀🌙\\0 -> collection bits=0x30 (48) ... -> resolver"',
            'the R12 router consumes the WHOLE prefix: preflight F-2 measures bits=120 for ' +
            'that query and points at the ITEM. preflightCore.ts:296 says "bits=48 is a ' +
            'PRE-R12 build". The published proof transcript is a failing build today.', 'STALE');

        // ---- AddResolver -----------------------------------------------------------
        say('docs/INTEGRATION_FLEXIBILITY.md §2',
            '"acquiring a second root is: deploy a resolver under it -> AddResolver -> done"',
            'README_BACKEND.md:117 "Do not AddResolver." / LAUNCH_READINESS.md "AddResolver — NEVER." ' +
            '/ preflight D-1 is a FAIL when resolverCount() != 0', 'FALSE');
        say('docs/INTEGRATION_FLEXIBILITY.md §1 + invariant 3',
            '"map<uint256 category -> record cell> with no whitelist" / "Never whitelist record categories"',
            'R12 moved records to the ITEM: MAX_CATEGORIES_PER_NAME = 8, category 0 refused (417), ' +
            'dns_next_resolver category refused (422). Two categories are blacklisted and there is a cap.',
            'FALSE');
        say('docs/INTEGRATION_FLEXIBILITY.md §5b',
            '"royalty ... bounded by the numerator <= denominator invariant"',
            'SetRoyalty enforces a 30% ceiling (R7-6); assertDeployableCollection mirrors it',
            'FALSE');

        // ---- attestation preimage (R16-11, FIXED IN R24) -------------------------
        //
        // These two rows read 'FALSE' for seven rounds: §11 published a domain
        // cell with no `purpose` byte, so a third-party signer built from the
        // document produced a hash the chain refused with 402 on every path. R24
        // rewrote §11 against the real preimage — and had to, because R24-1 added
        // a second undocumented field (`boundSender`) to the same cell. The rows
        // are now DERIVED from the file rather than asserted from memory, so they
        // go back to 'FALSE' the moment §11 drifts again.
        const ft11 = readFileSync('docs/FRONTEND_TOUCHPOINTS.md', 'utf8');
        const preimageOk = ['0x454E5303', 'purpose:8', 'boundSender', 'normalizationPolicyHash:256']
            .every(t => ft11.includes(t));
        say('docs/FRONTEND_TOUCHPOINTS.md §11 preimage block',
            'H( nameHash:256 ‖ emojiCount:16 ‖ contentHash:256 ‖ sigValidUntil:64 ' +
            '^[ 0x454E5303:32 ‖ registrarAddress:267 ‖ normalizationPolicyHash:256 ‖ purpose:8 ' +
            '‖ boundSender:267 ] )',
            preimageOk
                ? 'matches contracts/emoji_registrar_v4.tolk attestationHash() field for field ' +
                  '(pinned end-to-end by audit/round17/signer/A_preimage.spec.ts A4)'
                : 'the §11 block no longer names every field the chain hashes — a signer built ' +
                  'from it produces a 402 on every path',
            preimageOk ? 'true' : 'FALSE');
        const callOk = ft11.includes('boundSender') && ft11.includes('ATT_PURPOSE');
        say('docs/FRONTEND_TOUCHPOINTS.md §11 wrapper call',
            '"attestationHashV2(nameHash, emojiCount, content, sigValidUntil, registrar, ' +
            'boundSender, policyHash, purpose)"',
            callOk
                ? 'both `boundSender` (required, R24-1) and ATT_PURPOSE (R14-1) are documented'
                : 'the doc omits a required argument, so a signer following it cannot sign at all',
            callOk ? 'true' : 'FALSE');

        // ---- item record error code ---------------------------------------------
        const itemSrc = readFileSync('contracts/emoji_nft_item.tolk', 'utf8');
        const tooBig = /const ERR_RECORD_TOO_BIG = (\d+)/.exec(itemSrc)![1];
        say('docs/WALLET_INTEGRATION.md:161',
            '"accepts an arbitrary cell? for any category, bounded only by size (405) and count (407)"',
            `size bound is ERR_RECORD_TOO_BIG = ${tooBig}; 405 is ERR_NOT_INIT. ` +
            `Also NOT "any category": 0 -> 417, dns_next_resolver -> 422.`, 'FALSE');

        // ---- the regex a wallet is asked to paste --------------------------------
        const DOC_RE = /^[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}\u{1F1E6}-\u{1F1FF}#*0-9]{1,111}$/u;
        const flag = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
        say('docs/WALLET_INTEGRATION.md:80',
            'baseFormat = /^[...\\u{1F1E6}-\\u{1F1FF}#*0-9]{1,111}$/u  (the row a wallet pastes)',
            `it omits the TAG range \\u{E0020}-\\u{E007F} that integration/emojiZone.ts has, so the ` +
            `three subdivision flags are FALSE-REJECTED: DOC_RE.test(🏴gbeng)=${DOC_RE.test(flag)} vs ` +
            `BASE_FORMAT.test=${BASE_FORMAT.test(flag)}. Quantifier is {1,111} vs the code's {1,80}.`,
            'FALSE');

        // ---- STATUS.md F-5 ----------------------------------------------------------
        say('STATUS.md "MUST do before mainnet" #3 / LAUNCH_READINESS SHOULD #6',
            '"F-5 — bind the registrar address into the attestation ... Until then: a distinct ' +
            'signer key per deployment"',
            'already shipped: attestationHashV2 stores the registrar address in the domain cell ' +
            'and signAttestationV2 THROWS without it (V7-29)', 'STALE');
        say('docs/LAUNCH_READINESS.md SHOULD #7',
            '"The `skeletons` map is present in storage and unused"',
            /skeletons/.test(src) ? 'a `skeletons` identifier exists' :
                'no `skeletons` map exists anywhere in the shipped contracts',
            /skeletons/.test(src) ? 'true' : 'FALSE');
    });

    it('claims that need the chain', async () => {
        const s = await deployStack({});
        await wire(s);
        const buyer = await s.bc.treasury('buyer');

        // --- PRICING.md "Maximum prepay is therefore 100 GRAM at Legendary, 7.5 at Common"
        console.log('\n  priceRegister(2, y) / priceRenew(2, y) ladder:');
        for (let y = 1n; y <= 11n; y++) {
            const pr = await num(s.bc, s.registrar, 'priceRegister', [2n, y]);
            const pn = await num(s.bc, s.registrar, 'priceRenew', [2n, y]);
            console.log(`    y=${String(y).padStart(2)}  priceRegister=${g(pr).padStart(10)}  priceRenew=${g(pn).padStart(10)}`);
        }
        const leg10 = await num(s.bc, s.registrar, 'priceRegister', [2n, 10n]);
        const com10 = await num(s.bc, s.registrar, 'priceRegister', [7n, 10n]);
        const leg5 = await num(s.bc, s.registrar, 'priceRegister', [2n, 5n]);
        const com5 = await num(s.bc, s.registrar, 'priceRegister', [7n, 5n]);
        const maxTerm = await num(s.bc, s.registrar, 'maxTotalTerm', []);
        say('docs/PRICING.md "Ten-year horizon"',
            '"Maximum prepay is therefore 100 GRAM at Legendary, 7.5 at Common"',
            `MAX_YEARS = 5, so one Register/Renew tops out at 5 years: ` +
            `priceRegister(2,5) = ${g(leg5)}, priceRegister(7,5) = ${g(com5)}. ` +
            `priceRegister(2,10) = ${g(leg10)} and priceRegister(7,10) = ${g(com10)} — the getter ` +
            `PRICING.md tells front ends to trust returns ZERO past year 5 ` +
            `(maxTotalTerm() = ${maxTerm} = ${Number(maxTerm) / 31536000}y, which is the CUMULATIVE cap, not the per-call one).`,
            'FALSE');

        // --- FRONTEND_TOUCHPOINTS "register = priceRegister(count, years) + 0.15 GRAM"
        console.log('\n  registerOpsBudget(nameBytes) at resolverCount()=0:');
        for (const n of ['🚀🌙', '🚀🌙🐶', '🚀🌙🐶🐱🦄🐸🐵',
                         '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'.repeat(4)]) {
            const bytes = Buffer.byteLength(n, 'utf8');
            const ops = await num(s.bc, s.registrar, 'registerOpsBudget', [BigInt(bytes)]);
            console.log(`    ${bytes.toString().padStart(3)} bytes -> ${g(ops)} GRAM`);
        }
        const ops7 = await num(s.bc, s.registrar, 'registerOpsBudget', [28n]);
        // R24-3: MAX_NAME_BYTES is 110, not 111 — the old derivation forgot
        // TEP-81's leading self byte, so a 111-byte name was registrable and
        // permanently unresolvable. 111 is therefore the FIRST out-of-range byte
        // count now, which is what `opsOver` probes.
        const opsMax = await num(s.bc, s.registrar, 'registerOpsBudget', [110n]);
        const opsOver = await num(s.bc, s.registrar, 'registerOpsBudget', [111n]);
        say('scripts/preflightCore.ts / getter contract',
            'registerOpsBudget(nameBytes) is the budget a front end quotes',
            `registerOpsBudget(111) = ${g(opsOver)} — out-of-range returns 0, the same shape ` +
            `V7-34/R10-3 fixed in priceRegister and priceRenew (benign: 451 blocks such a name anyway)`,
            'true');
        say('docs/FRONTEND_TOUCHPOINTS.md:56',
            '"register = priceRegister(count, years) + 0.15 GRAM + 0.04 x (resolverCount()-1)"',
            `registerOpsBudget is PER BYTE since R13-1: ${g(ops7)} GRAM at 28 bytes, ` +
            `${g(opsMax)} GRAM at MAX_NAME_BYTES=110 (R24-3). A front end using 0.15 underpays ` +
            `every name over ~${Math.round((0.15 - 0.09) / 0.002)} bytes and the reveal is refunded with 406.`,
            'FALSE');

        // --- README "AdminMint/AdminImport now require 0.444 GRAM minimum"
        const POOL = [...'\u{1F980}\u{1F438}\u{1F42C}\u{1F419}\u{1F41D}\u{1F41E}\u{1F41F}\u{1F420}\u{1F421}\u{1F422}\u{1F423}\u{1F424}'];
        let pi = 0;
        const probe = async (value: string) => {
            const nm = POOL[pi] + POOL[pi + 1]; pi += 2;
            const h = regNameHash(nm), c = uriSuffixCell(nm);
            const r = await s.admin.send({ to: s.registrar, value: GRAM(value),
                body: adminMintBody({ nameHash: h, emojiCount: 2, numYears: 1, owner: buyer.address,
                    name: nm, content: c,
                    signature: attest(h, 2, c, s.signer.secretKey, sigUntil(s.bc), s.registrar,
                                      s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
            return exitOrRefusal(r, s.registrar);
        };
        const results: string[] = [];
        for (const v of ['0.40', '0.443', '0.4435', '0.444', '0.45']) {
            results.push(`${v} -> exit ${await probe(v)}`);
        }
        console.log('\n  AdminMint value ladder:', results.join('  |  '));
        say('README_BACKEND.md:133', '"AdminMint/AdminImport now require 0.444 GRAM minimum"',
            results.join('; '), 'true');

        // --- item record cap
        const { h } = await register(s, '🐶🐱', 2, buyer);
        const item = itemAddress(ITEM_CODE(), h, s.collection);
        const cat = (n: string) => BigInt('0x' + createHash('sha256').update(n).digest('hex'));
        const cats = ['wallet', 'dns_next_resolver', 'site', 'storage', 'telegram', 'profile',
                      'avatar', 'x', 'y', 'z'];
        const outcomes: string[] = [];
        for (const c of cats) {
            const r = await buyer.send({ to: item, value: GRAM('0.15'),
                body: itemSetRecordBody({ category: cat(c),
                    record: beginCell().storeUint(0x9fd3, 16).storeAddress(buyer.address).storeUint(0, 8).endCell() }) });
            let e: any;
            for (const t of r.transactions)
                if (t.address?.toString(16).padStart(64, '0') === item.hash.toString('hex'))
                    e = (t.description as any)?.computePhase?.exitCode;
            outcomes.push(`${c}=${e}`);
        }
        const zero = await buyer.send({ to: item, value: GRAM('0.15'),
            body: itemSetRecordBody({ category: 0n, record: beginCell().storeUint(1, 16).endCell() }) });
        let ez: any;
        for (const t of zero.transactions)
            if (t.address?.toString(16).padStart(64, '0') === item.hash.toString('hex'))
                ez = (t.description as any)?.computePhase?.exitCode;
        console.log('\n  the 7 "committed conventions" + 2 more, written to the item:');
        console.log('   ', outcomes.join('  '), ' | category 0 =', ez);
        say('docs/INTEGRATION_FLEXIBILITY.md §1 "conventions now committed to"',
            'wallet / dns_next_resolver / site / storage / telegram / profile / avatar are the ' +
            'record categories a name carries',
            `measured on the item: ${outcomes.join(' ')} (422 = ERR_NEXT_RESOLVER_CAT, ` +
            `407 = cap of 8), category 0 -> ${ez}`, 'FALSE');
    });

    it('the table', () => {
        console.log('\n\n=== DOCS-vs-CODE DRIFT ===');
        for (const r of rows) {
            console.log(`\n  [${r.verdict}] ${r.doc}`);
            console.log(`     claim : ${r.claim}`);
            console.log(`     truth : ${r.truth}`);
        }
        const bad = rows.filter(r => r.verdict !== 'true');
        console.log(`\n  ${bad.length} of ${rows.length} checked claims are false or stale.`);
        expect(rows.length).toBeGreaterThan(20);
    });
});
