// R19 T0 — the nine item states, built and characterised.
//
// Every other spec in this directory reuses `build19()`. This one proves the
// states are actually the states they claim to be, so a later PASS cannot be a
// PASS against the wrong fixture.
import { describe, it, expect, beforeAll } from 'vitest';
import { build19, C19, get, short, g } from './_c19';

describe('R19 T0 — the nine item states', () => {
    let c: C19;
    beforeAll(async () => { c = await build19(); }, 900000);

    it('each state is the state it claims to be', async () => {
        const rows: string[] = [];
        for (const id of c.order) {
            const st = c.states[id];
            const nd = await get(c.bc, st.addr, 'get_nft_data');
            const nr = await get(c.bc, st.addr, 'get_name_record');
            const tier = await get(c.bc, st.addr, 'get_tier');
            const bal = (await c.bc.getContract(st.addr)).balance;
            const init = nd.ok ? Number((nd.stack![0] as any).value) : NaN;
            const expiresAt = nr.ok ? Number((nr.stack![0] as any).value) : NaN;
            const reserved = nr.ok ? Number((nr.stack![1] as any).value) : NaN;
            const inGrace = nr.ok ? Number((nr.stack![2] as any).value) : NaN;
            const nonce = tier.ok ? Number((tier.stack![1] as any).value) : NaN;
            rows.push([
                id.padEnd(12), st.name.padEnd(5),
                `init=${init}`.padEnd(8),
                `expiry=${expiresAt}`.padEnd(18),
                `resv=${reserved}`.padEnd(8),
                `grace=${inGrace}`.padEnd(9),
                `nonce=${nonce}`.padEnd(9),
                `bal=${g(bal)}`,
            ].join(' '));
        }
        console.log('\n  now = ' + c.bc.now);
        rows.forEach(r => console.log('  ' + r));

        const nr = async (id: string) => {
            const r = await get(c.bc, c.states[id].addr, 'get_name_record');
            return { expiresAt: Number((r.stack![0] as any).value),
                     reserved: Number((r.stack![1] as any).value),
                     inGrace: Number((r.stack![2] as any).value) };
        };
        const nd = async (id: string) => {
            const r = await get(c.bc, c.states[id].addr, 'get_nft_data');
            return Number((r.stack![0] as any).value);
        };

        // live, owned
        for (const id of ['minted', 'transferred', 'adopted', 'reserved', 'permanent']) {
            expect(await nd(id), `${id} init`).toBe(-1);
            expect((await nr(id)).inGrace, `${id} inGrace`).toBe(-1);
        }
        // shell: deployed, uninitialised
        expect(await nd('shell')).toBe(0);
        // reserved flag
        expect((await nr('reserved')).reserved).toBe(-1);
        expect((await nr('reserved')).expiresAt).toBe(0);
        // permanent
        expect((await nr('permanent')).expiresAt).toBe(0xFFFFFFFF);
        // expiry states
        const e = await nr('expired'), ig = await nr('ingrace'), lp = await nr('lapsed');
        expect(e.expiresAt, 'expired term is in the past').toBeLessThan(c.bc.now!);
        expect(e.inGrace, 'expired is still inside grace').toBe(-1);
        expect(ig.expiresAt).toBeLessThan(c.bc.now!);
        expect(ig.inGrace, 'ingrace is inside grace').toBe(-1);
        expect(lp.inGrace, 'lapsed is OUTSIDE grace').toBe(0);
        console.log(`\n  expired: ${c.bc.now! - e.expiresAt}s past term (grace day ${Math.floor((c.bc.now! - e.expiresAt) / 86400)})`);
        console.log(`  ingrace: ${c.bc.now! - ig.expiresAt}s past term (grace day ${Math.floor((c.bc.now! - ig.expiresAt) / 86400)})`);
        console.log(`  lapsed : ${c.bc.now! - lp.expiresAt}s past term — beyond grace`);
    });
});
