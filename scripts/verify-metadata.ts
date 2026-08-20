/**
 * verify-metadata.ts — DOES THE FRONT END ANSWER THE URI THE CHAIN COMPOSED?
 *
 *   npx tsx scripts/verify-metadata.ts 🚀🌙
 *   BASE_OVERRIDE=http://localhost:3000 npx tsx scripts/verify-metadata.ts 🚀🌙
 *
 * Reads the URI out of the CHAIN — not out of a config file — by calling
 * `get_nft_content` on the deployed collection, then fetches it, then fetches the
 * image it names. Every failure mode this checks for is one that is invisible
 * until a marketplace shows a blank tile:
 *
 *   - commonContent never set, or set without a trailing slash
 *   - the metadata route 404s on percent-encoded emoji
 *   - the JSON's `image` field points somewhere that does not exist
 *   - a variant spelling serving a second copy instead of redirecting
 *   - CORS closed, so browser-side marketplace front ends silently get nothing
 *
 * Run it against localnet before mainnet, and against mainnet before announcing.
 */
import { readFileSync, existsSync } from 'node:fs';
import { Address } from '@ton/core';
import { TonClient } from '@ton/ton';
import { uriSuffixCell, encodeUriSuffix } from '../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName } from '../wrappers/normalization';
import { CANONICAL_ZONE } from '../integration/tonapi/emojiNames';

const DEP = process.env.OUT ?? 'deploy-localnet.json';
if (!existsSync(DEP)) { console.error(`\n  ✗ ${DEP} not found — deploy first\n`); process.exit(1); }
const D = JSON.parse(readFileSync(DEP, 'utf8'));
const client = new TonClient({ endpoint: (process.env.TON_ENDPOINT ?? D.endpoint).replace(/\/$/, '') + '/jsonRPC' });

const INPUT = process.argv[2];
if (!INPUT) { console.error('usage: npx tsx scripts/verify-metadata.ts <emoji-name>'); process.exit(1); }
const norm = normalizeEmojiName(INPUT);
if (!norm.ok) { console.error(`\n  ✗ "${INPUT}" is not a name — ${norm.reason}\n`); process.exit(1); }
const NAME = norm.canonical;

let bad = 0;
let warned = 0;
const ok = (label: string, pass: boolean, detail = '') => {
    console.log(`  ${pass ? '✓' : '✗'} ${label}${detail ? '  ' + detail : ''}`);
    if (!pass) bad++;
};
/**
 * R31-M2b. A SECOND SEVERITY, BECAUSE TWO OF THESE CHECKS ARE NOT BLOCKERS.
 *
 * `buttons` and the `Expires` attribute are the substitute for GetGems' DNS-domain
 * UI, which is gated on a hardcoded collection allowlist we can never join. They
 * matter — without `Expires` a rental name reads like a permanent JPEG on the one
 * surface most secondary buyers meet it on — but they are not TEP-64 required,
 * they break nothing if absent, and they live in metadata the operator serves and
 * can change at any time with no chain operation.
 *
 * Shipping them as FAIL made the gate say "do not launch" about something that
 * does not stop a launch, and a gate that cries wolf gets ignored on the day it
 * is right. FAIL now means "a marketplace shows a broken tile"; WARN means "fix
 * this, it is not holding you up".
 */
const should = (label: string, pass: boolean, detail = '') => {
    console.log(`  ${pass ? '✓' : '!'} ${label}${detail ? '  ' + detail : ''}`);
    if (!pass) warned++;
};

// ---------------------------------------------------------- 1. ask the chain
console.log(`\n  name  ${NAME}`);
const r = await client.runMethod(Address.parse(D.collection), 'get_nft_content', [
    { type: 'int', value: 0n } as any,
    { type: 'cell', cell: uriSuffixCell(NAME) } as any]);
const content = r.stack.readCell();
const p = content.beginParse();
const tag = p.loadUint(8);
ok('TEP-64 offchain tag is 0x01', tag === 0x01, '0x0' + tag.toString(16));
const prefix = p.loadBuffer(p.remainingBits / 8).toString('utf8');
const suffix = content.refs.length
    ? (() => { const t = content.refs[0].beginParse(); return t.loadBuffer(t.remainingBits / 8).toString('utf8'); })()
    : '';
let uri = prefix + suffix;
console.log(`  chain composed  ${uri}`);

ok('commonContent is set (not a placeholder)', !/example|PLACEHOLDER|localhost/i.test(prefix) || !!process.env.BASE_OVERRIDE,
   process.env.BASE_OVERRIDE ? '(overridden for local testing)' : prefix);
ok('commonContent ends in "/"', prefix.endsWith('/'), JSON.stringify(prefix.slice(-1)));
ok('the suffix carries no raw # or ?', !/[#?]/.test(suffix), JSON.stringify(suffix));
ok('the suffix matches the encoder', suffix === encodeUriSuffix(NAME).toString('utf8'));

if (process.env.BASE_OVERRIDE) {
    uri = process.env.BASE_OVERRIDE.replace(/\/$/, '') + '/item/' + suffix;
    console.log(`  testing instead ${uri}`);
}

// the request a real client makes
const wireUri = new URL(uri).href;
ok('no fragment or query leak on the wire', !new URL(uri).hash && !new URL(uri).search, wireUri);

// ---------------------------------------------------------- 2. fetch it
async function get(u: string, accept: string) {
    try {
        const res = await fetch(u, { headers: { accept, origin: 'https://getgems.io' }, redirect: 'follow',
                                    signal: AbortSignal.timeout(15000) });
        return { status: res.status, cors: res.headers.get('access-control-allow-origin'),
                 ctype: res.headers.get('content-type') ?? '', cache: res.headers.get('cache-control') ?? '',
                 body: res };
    } catch (e: any) { return { status: -1, cors: null, ctype: '', cache: '', err: e.message, body: null as any }; }
}

console.log('\n  ── metadata route ──');
const meta = await get(wireUri, 'application/json');
if (meta.status === -1) {
    ok('metadata route reachable', false, meta.err);
} else {
    ok('metadata route returns 200', meta.status === 200, 'HTTP ' + meta.status);
    ok('CORS is open', meta.cors === '*', String(meta.cors));
    ok('content-type is JSON', meta.ctype.includes('json'), meta.ctype);
    if (meta.status === 200) {
        let j: any = null;
        try { j = await meta.body.json(); } catch (e: any) { ok('body parses as JSON', false, e.message); }
        if (j) {
            // R31-M1. THE FQDN, NOT THE BARE LABEL — and this gate is why the
            // rule needed a second home. R30-M1 put the rule in
            // docs/VERCEL_NFT_PIPELINE.md and audit/round30/scanners/S7-3
            // demonstrated the finding, but THIS script — the one thing an
            // operator actually runs before opening registration — kept
            // asserting `j.name === NAME`. So the launch gate would have passed
            // a front end serving the bare label and FAILED a spec-correct one.
            // Measured on the live emojiverse.xyz on 2026-08-19: it serves
            // "🚀🌙", this assertion was green, and the defect S7-3 exists to
            // catch was invisible at the only point it could still be caught.
            //
            // Nothing downstream appends the zone: tonapi rewrites
            // Metadata["name"] to the full domain only when the collection IS
            // the .ton root, toncenter's get_ton_domain appends ".ton" inside
            // the same two-address gate, and tonscan and GetGems render
            // metadata.name verbatim. The bare label is ambiguous on every
            // marketplace card and trivially impersonated by any collection
            // minting the same string.
            const FQDN = `${NAME}.${CANONICAL_ZONE}`;
            ok('`name` is the FQDN, not the bare label', j.name === FQDN,
               `${JSON.stringify(j.name)}  (want ${JSON.stringify(FQDN)})`);
            ok('`description` carries the FQDN too',
               typeof j.description === 'string' && j.description.includes(FQDN),
               JSON.stringify(j.description));
            ok('`image` is present and absolute', typeof j.image === 'string' && /^https?:\/\//.test(j.image), j.image);
            ok('`attributes` present', Array.isArray(j.attributes), JSON.stringify(j.attributes?.length));

            // R31-M2. The GetGems DNS-domain UI is gated on a hardcoded
            // collection allowlist in BOTH open indexers, so we cannot qualify
            // for it by any contract change. These two fields are the workable
            // substitute and they are the whole mitigation — see R29/getgems.
            const attrNames = (j.attributes ?? []).map((a: any) => a?.trait_type);
            should('`Expires` attribute present (GetGems domain-UI substitute)',
               attrNames.includes('Expires'), JSON.stringify(attrNames));
            should('`buttons` present (GetGems domain-UI substitute)',
               Array.isArray(j.buttons) && j.buttons.length > 0,
               JSON.stringify(j.buttons));

            console.log('\n  ── image route ──');
            const img = await get(j.image, 'image/*');
            if (img.status === -1) ok('image reachable', false, img.err);
            else {
                ok('image returns 200', img.status === 200, 'HTTP ' + img.status);
                ok('image content-type is an image', img.ctype.startsWith('image/'), img.ctype);
                ok('image is cached long', /max-age=\d{6,}/.test(img.cache), img.cache);
                ok('image CORS is open', img.cors === '*', String(img.cors));
            }
        }
    }
}

// ---------------------------------------------------------- 3. canonicalisation
const variant = NAME.replace(/️/g, '');
if (variant !== NAME) {
    console.log('\n  ── variant spelling ──');
    const base = wireUri.slice(0, wireUri.lastIndexOf('/') + 1);
    const vres = await fetch(base + encodeURIComponent(variant), { redirect: 'manual' })
        .catch((e: any) => ({ status: -1, headers: { get: () => e.message } } as any));
    ok('a VS-16-stripped variant redirects (308) rather than serving a copy',
       vres.status === 308 || vres.status === 301, 'HTTP ' + vres.status);
}

// ---------------------------------------------------- 4. the collection route
// R31-M3. `collection.json` is fetched by every marketplace that renders a
// collection header, and NOTHING else in the launch gate touches it: preflight
// I-3 proves commonContent is not a placeholder and I-2 compares the chain's
// composed ITEM uri against the plan's own base. A 404 here is a collection
// with no name, no cover and no social links on GetGems and tonviewer, and it
// is invisible until someone looks. Measured on 2026-08-19: the live host
// served /item/<name> correctly and 404'd this.
console.log('\n  ── collection route ──');
const collUri: string = D.config?.collectionUri ?? D.collectionUri ?? '';
if (!collUri) {
    ok('deploy record carries config.collectionUri', false, 'absent from ' + DEP);
} else if (/example|PLACEHOLDER|localhost/i.test(collUri) && !process.env.BASE_OVERRIDE) {
    ok('collectionUri is not a placeholder', false, collUri);
} else {
    const c = await get(collUri, 'application/json');
    if (c.status === -1) { ok('collection.json reachable', false, c.err); }
    else {
        ok('collection.json returns 200', c.status === 200, collUri + '  HTTP ' + c.status);
        ok('collection.json CORS is open', c.cors === '*', String(c.cors));
        if (c.status === 200) {
            let cj: any = null;
            try { cj = await c.body.json(); } catch (e: any) { ok('collection.json parses', false, e.message); }
            if (cj) {
                ok('collection `name` present', typeof cj.name === 'string' && !!cj.name, JSON.stringify(cj.name));
                ok('collection `image` absolute', typeof cj.image === 'string' && /^https?:\/\//.test(cj.image), cj.image);
                // GetGems reads `external_link`; `external_url` is the OpenSea
                // spelling and GetGems ignores it. docs/collection.json shipped
                // the wrong one — see R29/getgems.
                ok('collection uses `external_link` (GetGems), not `external_url`',
                   typeof cj.external_link === 'string' && !cj.external_url,
                   `external_link=${JSON.stringify(cj.external_link)} external_url=${JSON.stringify(cj.external_url)}`);
            }
        }
    }
}

const warnNote = warned ? `  (${warned} advisory item(s) flagged with ! — worth fixing, not blocking.)\n` : '';
console.log(bad === 0
    ? `\n  ✓ chain and front end agree.\n${warnNote}`
    : `\n  ✗ ${bad} check(s) failed — a marketplace would show a broken tile.\n${warnNote}`);
process.exit(bad === 0 ? 0 : 1);
