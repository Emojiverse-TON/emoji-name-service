// DnsResolveFuzz.spec.ts — the client-facing surface, exhausted.
//
// TSA round 8 reported 59 `cell-underflow` results across the collection and the
// resolver. Most are artifacts of symbolic message bodies shorter than a parser
// expects. But `dnsresolve` is the ONE surface an untrusted party calls directly,
// and an uncaught underflow there is an exception on a wallet's send screen
// rather than a clean miss — the R8-9 class.
//
// So the TSA result is corroborated here rather than argued: only exit 0 or
// throw 70 (byte-misalignment, exactly what the reference root does) may ever
// escape, and resolved_bits may never exceed the query length.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell } from '@ton/core';
import { deployStack, GRAM, Stack } from './_fixture';
import { setNftCollectionBody, addResolverBody } from '../wrappers/EmojiRegistrarV4';
import { setResolverBody , announceMinterBody } from '../wrappers/EmojiNft';
import { CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';

let s: Stack;
beforeAll(async () => {
    s = await deployStack();
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(s.resolver) });
});

describe('dnsresolve survives hostile input on every zone contract', () => {
    it.each([['collection'], ['resolver']])('%s: only exit 0 or throw 70, bits never exceed n', async (which) => {
        const addr: Address = which === 'collection' ? s.collection : s.resolver;
        let seed = 1234567;
        const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
        const seen = new Set<string>();
        // R21-I5 REACHABILITY. The final `seen` assertion already requires that BOTH
        // outcomes were observed, which is stronger than most fuzz guards in this
        // repo — but it says nothing about how many queries actually reached the
        // get-method, and the resolved_bits invariant (the one an over-claiming
        // parser would break) is only asserted on the exit-0 path. Count both.
        let driven = 0, resolvedBitsChecked = 0;
        for (let i = 0; i < 250; i++) {
            const bits = Math.floor(rnd() * 1023);
            const b = beginCell();
            for (let k = 0; k < bits; k++) b.storeBit(rnd() > 0.5);
            const refs = Math.floor(rnd() * 3);
            for (let r = 0; r < refs && b.refs < 4; r++) b.storeRef(beginCell().storeUint(0xdead, 16).endCell());
            const cat = rnd() > 0.5 ? CATEGORY_WALLET : BigInt(Math.floor(rnd() * 1e9));
            driven++;
            try {
                const res = await s.bc.runGetMethod(addr, 'dnsresolve', [
                    { type: 'slice', cell: b.endCell() } as any, { type: 'int', value: cat } as any]);
                seen.add(`exit${res.exitCode}`);
                expect(Number((res.stack[0] as any).value),
                    `resolved_bits exceeded the ${bits}-bit query`).toBeLessThanOrEqual(bits);
                resolvedBitsChecked++;
            } catch (e: any) {
                seen.add(`throw${e.exitCode ?? '?'}`);
            }
        }
        // exit 9 is TVM cell underflow. It must never appear here.
        expect([...seen].sort()).toEqual(['exit0', 'throw70']);
        // R21-I5: and the walk really did drive the surface. A zero-trip loop, or a
        // run where every query threw, would leave the resolved_bits invariant —
        // the over-claim property this file exists for — completely unmeasured.
        expect(driven, 'the fuzz loop did not run').toBe(250);
        expect(resolvedBitsChecked, 'every query threw, so resolved_bits was never '
            + 'compared against the query length on a single answer').toBeGreaterThan(10);
    });
});
