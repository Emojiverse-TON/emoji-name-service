// tests/_swarm/authz3.spec.ts — round 3: randomized differential fuzz of the
// resolver's per-name authorization state against a TS model.
//
// Invariants under test (all authorization-shaped):
//   I1  only the address the registrar last bound may SetRecord
//   I2  name_owner() is non-null iff an entry exists AND is inside expiry+GRACE
//   I3  dnsresolve returns a record only while the name is resolvable
//   I4  the live category count never exceeds 8, and a legitimate owner is never
//       locked out below 8 (recordCount can neither over- nor under-count)
import { describe, it, expect } from 'vitest';
import { Address, beginCell } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { GRAM, YEAR, GRACE, exitOf, RES_CODE } from '../_fixture';
import {
    resolverStorageCell, resolverAddress, CATEGORY_WALLET,
    syncNameOwnerBody, updateNameExpiryBody, deleteNameBody, setRecordBody,
    walletRecordCell, subdomainCell,
} from '../../wrappers/EmojiResolverV2';
import { regNameHash } from '../../wrappers/EmojiRegistrarV4';

const NAME = '\u{1F680}\u{1F319}';
const h = regNameHash(NAME);
const cat = (i: number) => BigInt(i) + 7000n;

function rng(seed: number) {
    let x = seed >>> 0 || 1;
    return () => { x ^= x << 13; x >>>= 0; x ^= x >> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
}

describe('G · randomized differential fuzz of per-name authorization', () => {
    it('G1 20 seeds x 24 random ops keep every invariant', async () => {
        for (let seed = 1; seed <= 20; seed++) {
            const rnd = rng(seed * 7919);
            const bc = await Blockchain.create();
            bc.now = 1800000000;
            const admin = await bc.treasury('a');
            const reg = await bc.treasury('r');
            const w: SandboxContract<TreasuryContract>[] = [
                await bc.treasury('w0'), await bc.treasury('w1'), await bc.treasury('w2'),
            ];
            const cfg = { admin: admin.address, registrar: reg.address };
            const res = resolverAddress(RES_CODE(), cfg);
            await bc.sendMessage(internal({
                from: admin.address, to: res, value: GRAM('400'),
                body: beginCell().endCell(),
                stateInit: { code: RES_CODE(), data: resolverStorageCell(cfg) },
            }));

            // model
            let exists = false;
            let ownerIdx = -1;
            let expiresAt = 0;
            let cats = new Set<number>();
            const resolvable = () => exists && (expiresAt === 0 || bc.now! < expiresAt + GRACE);

            for (let step = 0; step < 24; step++) {
                const roll = rnd();
                if (roll < 0.2) {                       // SyncNameOwner
                    const oi = Math.floor(rnd() * 3);
                    const exp = bc.now! + Math.floor(rnd() * 4 * YEAR) - YEAR;
                    await reg.send({ to: res, value: GRAM('1'),
                        body: syncNameOwnerBody({ labelHash: h, newOwner: w[oi].address, expiresAt: exp }) });
                    if (!(exists && ownerIdx === oi)) cats = new Set();
                    exists = true; ownerIdx = oi; expiresAt = exp;
                } else if (roll < 0.3) {                // UpdateNameExpiry
                    const exp = bc.now! + Math.floor(rnd() * 4 * YEAR) - YEAR;
                    const e = exitOf(await reg.send({ to: res, value: GRAM('0.5'),
                        body: updateNameExpiryBody({ labelHash: h, newExpiresAt: exp }) }), res);
                    if (e === 0 && exists) expiresAt = exp;
                    if (exists && e !== 0) expect(e).toBe(408);
                } else if (roll < 0.35) {               // DeleteName
                    await reg.send({ to: res, value: GRAM('0.5'), body: deleteNameBody(h) });
                    exists = false; cats = new Set(); expiresAt = 0;
                } else if (roll < 0.45) {               // time passes
                    bc.now! += Math.floor(rnd() * YEAR);
                } else {                                // SetRecord by a random wallet
                    const si = Math.floor(rnd() * 3);
                    const c = Math.floor(rnd() * 11);
                    const del = rnd() < 0.3;
                    const e = exitOf(await w[si].send({ to: res, value: GRAM('0.3'),
                        body: setRecordBody({ labelHash: h, category: cat(c),
                            record: del ? null : walletRecordCell(w[si].address) }) }), res);
                    // I1 + I2: expected authorization outcome
                    let want: number;
                    if (!exists) want = 404;
                    else if (si !== ownerIdx) want = 403;
                    else if (!resolvable()) want = 406;
                    else if (!del && !cats.has(c) && cats.size >= 8) want = 407;
                    else want = 0;
                    expect(e, `seed ${seed} step ${step} setRecord`).toBe(want);
                    if (e === 0) { if (del) cats.delete(c); else cats.add(c); }
                }

                // I2 · name_owner
                const no = (await bc.runGetMethod(res, 'name_owner', [{ type: 'int', value: h } as any]))
                    .stackReader.readAddressOpt();
                if (resolvable()) {
                    expect(no?.toString(), `seed ${seed} step ${step} owner`).toBe(w[ownerIdx].address.toString());
                } else {
                    expect(no, `seed ${seed} step ${step} owner should be null`).toBeNull();
                }

                // I3 · dnsresolve honours the same window
                const dr = (await bc.runGetMethod(res, 'dnsresolve', [
                    { type: 'slice', cell: subdomainCell(NAME) } as any,
                    { type: 'int', value: cat(0) } as any,
                ])).stackReader;
                const bits = Number(dr.readBigNumber()); const val = dr.readCellOpt();
                if (!resolvable()) {
                    expect(bits, `seed ${seed} step ${step} bits`).toBe(0);
                    expect(val).toBeNull();
                } else {
                    expect(bits).toBeGreaterThan(0);
                    expect(val !== null, `seed ${seed} step ${step} cat0 presence`).toBe(cats.has(0));
                }
            }

            // I4 · the count the contract believes must equal the model's
            if (resolvable()) {
                const free = 8 - cats.size;
                let accepted = 0;
                for (let i = 20; i < 40; i++) {
                    const e = exitOf(await w[ownerIdx].send({ to: res, value: GRAM('0.3'),
                        body: setRecordBody({ labelHash: h, category: cat(i), record: walletRecordCell(w[ownerIdx].address) }) }), res);
                    if (e !== 0) { expect(e).toBe(407); break; }
                    accepted++;
                }
                expect(accepted, `seed ${seed}: recordCount desync (model free=${free})`).toBe(free);
            }
        }
    }, 300000);
});
