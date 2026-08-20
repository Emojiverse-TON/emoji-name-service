/**
 * emoji-root-live.ts — resolve a name through a `.emoji` root on a LIVE network.
 *
 *   # is a client walking from the real root able to reach us at all?
 *   TON_ENDPOINT=http://localhost:8123/api/v2 npx tsx scripts/emoji-root-live.ts --config4
 *
 *   # walk a specific root (the .emoji root you deployed) and print every hop
 *   TON_ENDPOINT=... EMOJI_ROOT=<EQ…> npx tsx scripts/emoji-root-live.ts --resolve 🚀🌙.emoji
 *
 *   # walk the launch path for comparison
 *   TON_ENDPOINT=... EMOJI_ROOT=<EQ…> npx tsx scripts/emoji-root-live.ts --resolve 🚀🌙.emojiverse.ton
 *
 * WHAT THIS IS FOR
 * ----------------
 * `.emoji` is the crux of the project's value, so it needs to be demonstrable on
 * demand against a real node, not argued from a test suite. This script uses
 * `wrappers/tonDnsClient.ts` — the same generic TEP-81 walker written to be handed
 * to a wallet team — so a green run here is literally the integration working.
 *
 * `--config4` answers the question that decides the whole strategy: what does the
 * network's canonical DNS root actually answer for a `.emoji` name today? If it
 * returns 0, no stock client can reach us via the root, and the launch has to ride
 * on `.emojiverse.ton` (which needs no permission) while `.emoji` is pursued
 * separately. That is not a setback — it is the plan in docs/ROOT_STRATEGY.md, and
 * this makes it a measurement instead of an assumption.
 */
import { Cell, Address } from '@ton/core';
import { resolve, formatTrace, toInternalName, CATEGORY_WALLET_HEX } from '../wrappers/tonDnsClient';

const RAW = process.env.TON_ENDPOINT ?? 'http://localhost:8123/api/v2';
const BASE = RAW.replace(/\/(jsonRPC|jsonrpc)\/?$/, '').replace(/\/$/, '');
const API_KEY = process.env.TON_API_KEY;
const ROOT_OVERRIDE = process.env.EMOJI_ROOT;

const argv = process.argv.slice(2);
const WANT_CONFIG4 = argv.includes('--config4');
const rIdx = argv.indexOf('--resolve');
const NAME = rIdx >= 0 ? argv[rIdx + 1] : undefined;

const line = (s = '') => console.log(s);
const headers = API_KEY ? { 'X-API-Key': API_KEY } : {};

async function api(method: string, query = ''): Promise<any> {
    const r = await fetch(`${BASE}/${method}${query}`, { headers, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`${method} -> HTTP ${r.status}`);
    const j: any = await r.json();
    if (!j.ok) throw new Error(`${method} -> ${JSON.stringify(j).slice(0, 140)}`);
    return j.result;
}

/** runGetMethod is a POST endpoint, so it needs its own path rather than the
 *  GET helper above. */
async function runGet(address: string, method: string, stack: any[]) {
    const r = await fetch(`${BASE}/runGetMethod`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ address, method, stack }),
        signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) throw new Error(`runGetMethod -> HTTP ${r.status}`);
    const j: any = await r.json();
    if (!j.ok) throw new Error(`runGetMethod -> ${JSON.stringify(j).slice(0, 160)}`);
    if (j.result?.exit_code !== 0) throw new Error(`exit_code ${j.result?.exit_code}`);
    return j.result.stack as any[];
}

/** Decode one entry of the v2 API's stack representation. */
function stackNum(e: any): number {
    const v = Array.isArray(e) ? e[1] : e;
    if (typeof v === 'string') return Number(BigInt(v));
    if (v && typeof v === 'object' && v.number) return Number(BigInt(v.number));
    return Number(v);
}
function stackCell(e: any): Cell | null {
    const v = Array.isArray(e) ? e[1] : e;
    if (!v) return null;
    const b64 = typeof v === 'string' ? v : (v.bytes ?? v.object?.data?.b64 ?? v.b64);
    if (typeof b64 !== 'string' || b64.length === 0) return null;
    try { return Cell.fromBase64(b64); } catch { return null; }
}

const dnsCall = async (address: string, _method: string,
                       args: { subdomain: Buffer; category: bigint }) => {
    const { beginCell } = await import('@ton/core');
    const sub = beginCell().storeBuffer(args.subdomain).endCell();
    const stack = await runGet(address, 'dnsresolve', [
        ['tvm.Slice', sub.toBoc().toString('base64')],
        ['num', '0x' + args.category.toString(16)],
    ]);
    return { bits: stackNum(stack[0]), data: stackCell(stack[1]) };
};

line('=========================================================');
line(' .emoji RESOLUTION — against a live node');
line('=========================================================');
line(`  endpoint: ${BASE}`);
try {
    const mc = await api('getMasterchainInfo');
    line(`  masterchain seqno: ${mc?.last?.seqno}`);
} catch (e: any) {
    line(`  cannot reach the node: ${e.message}`);
    process.exit(1);
}
line();

// ------------------------------------------------------------------ config 4
if (WANT_CONFIG4 || !NAME) {
    line('--- CONFIG PARAM 4 — the network\'s canonical DNS root ---');
    let rootAddr: string | null = null;
    try {
        const p4: any = await api('getConfigParam', '?config_id=4');
        const cell = Cell.fromBase64(p4.config?.bytes ?? p4.bytes);
        const s = cell.beginParse();
        // ConfigParam 4 is a bare 256-bit hash in the masterchain (-1).
        const hash = s.loadUintBig(256);
        rootAddr = new Address(-1, Buffer.from(hash.toString(16).padStart(64, '0'), 'hex')).toString();
        line(`  root address: ${rootAddr}`);
    } catch (e: any) {
        line(`  could not read param 4: ${e.message}`);
    }

    if (rootAddr) {
        for (const tld of ['emoji', 'ton']) {
            const probe = `probe.${tld}`;
            try {
                const r = await dnsCall(rootAddr, 'dnsresolve',
                    { subdomain: toInternalName(probe), category: BigInt('0x' + CATEGORY_WALLET_HEX) });
                const verdict = r.bits === 0
                    ? 'returns 0 — this root does NOT serve this TLD'
                    : `returns ${r.bits} bits — this root DOES serve this TLD`;
                line(`  asked the root about "${probe}": ${verdict}`);
            } catch (e: any) {
                line(`  asked the root about "${probe}": threw (${String(e.message).slice(0, 60)})`);
            }
        }
        line();
        line('  READING THIS');
        line('  If `.ton` answers and `.emoji` returns 0, the network behaves exactly as');
        line('  documented: `.ton` is the only first-level domain. A stock client walking');
        line('  from config #4 cannot reach a `.emoji` name, and no contract change on our');
        line('  side alters that — it is a root-configuration fact.');
        line();
        line('  That is why the launch rides on `.emojiverse.ton`, which needs nobody\'s');
        line('  permission, and why `.emoji` is pursued as a separate governance track.');
        line('  Use --resolve against your own deployed root to prove the PROTOCOL side');
        line('  works today, which is the part you control and the part you demo.');
    }
    line();
}

// ------------------------------------------------------------------ resolve
if (NAME) {
    const tld = NAME.split('.').slice(-1)[0];
    let root = ROOT_OVERRIDE;
    if (!root) {
        line(`  EMOJI_ROOT is not set, so there is no root to start from.`);
        line();
        line('  For a `.emoji` walk you need a root that serves `emoji`. Deploy');
        line('  build/dns_parent.boc.b64 in MODE 3 with its nextResolver pointing at your');
        line('  resolver — that is a stand-in for a config-#4 entry and is enough to prove');
        line('  the protocol path. Then:');
        line();
        line(`      EMOJI_ROOT=<that address> npx tsx scripts/emoji-root-live.ts --resolve ${NAME}`);
        line();
        line('  Storage layout for dns_parent: admin(addr) nextResolver(addr) mode(uint8).');
        line('  Mode 3 = consume this root\'s own label, leave the \\0 separator. See');
        line('  contracts/dns_parent.tolk for why eating the separator breaks a chain.');
        process.exit(2);
    }
    line(`--- WALKING "${NAME}" (tld: .${tld}) from ${root} ---`);
    line();
    const res = await resolve(dnsCall, root, NAME);
    line(formatTrace(res));
    line();
    if (res.ok) {
        line('  PASS. A generic TEP-81 client — no emoji-specific code anywhere in');
        line('  wrappers/tonDnsClient.ts — resolved this name to an address through a real');
        line('  node. That is the integration, working. Hand that file to a wallet team.');
    } else {
        line('  FAILED. Read the trace above: the hop where resolved_bits goes to 0, or');
        line('  where the record is not what the next step needs, is the fault. Compare');
        line('  against `npx tsx scripts/p1-dns-walk.ts --sandbox`, which is known good.');
    }
    process.exit(res.ok ? 0 : 1);
}
