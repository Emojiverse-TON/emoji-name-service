// R17 REFUTATION PASS — CANDIDATE 4, addendum.
// C4-2 showed the REVEAL is net-zero cells and the COMMIT is what trips the
// ceiling. The strongest surviving version of "a buyer's payment is confiscated"
// would be a 150+ GRAM PlaceBid, because an auction entry GROWS when the first
// bidder attaches (highBidder goes from addr_none to a 267-bit address).
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, Dictionary } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
import {
    deployStack, GRAM, YEAR, legacyFees, num, bal, wire, exitOrRefusal, attest, sigUntil,
    ATT_PURPOSE, regNameHash, uriSuffixCell, phases, startAuctionBody, placeBidBody,
    settleAuctionBody,
} from '../bounce/_r17';

const J = (o: any) => JSON.stringify(o, (_k, v) => typeof v === 'bigint' ? v.toString() : v);
const SINGLE = '\u{1F680}';

function uniqueCells(roots: Cell[]): number {
    const seen = new Set<string>(); const stack = [...roots];
    while (stack.length) { const c = stack.pop()!; const k = c.hash().toString('hex');
        if (seen.has(k)) continue; seen.add(k); for (const r of c.refs) stack.push(r); }
    return seen.size;
}
async function stateCells(bc: Blockchain, a: Address) {
    const st: any = (await bc.getContract(a)).accountState;
    return st?.type === 'active' ? uniqueCells([st.state.code, st.state.data].filter(Boolean)) : -1;
}
const P43 = 168;
function setAccStateCells(bc: Blockchain, limit: number) {
    const root = Cell.fromBoc(Buffer.from(bc.config.toBoc()))[0];
    const d = Dictionary.loadDirect(Dictionary.Keys.Int(32), Dictionary.Values.Cell(), root);
    const old = d.get(43)!; const bits = old.beginParse().loadBits(old.bits.length);
    const b = beginCell();
    for (let i = 0; i < P43; i++) b.storeBit(bits.at(i));
    b.storeUint(limit, 32);
    for (let i = P43 + 32; i < bits.length; i++) b.storeBit(bits.at(i));
    d.set(43, b.endCell());
    bc.setConfig(beginCell().storeDictDirect(d).endCell());
}

describe('C4b — PlaceBid at the cell ceiling', () => {
    it('does a 150 GRAM first bid grow the state, and what happens at the ceiling?', async () => {
        for (const bounce of [true, false]) {
            const s = await deployStack();
            legacyFees(s.bc);
            await wire(s);
            const bidder = await s.bc.treasury('bidder');
            const h = regNameHash(SINGLE), content = uriSuffixCell(SINGLE), until = sigUntil(s.bc);
            const st = await s.admin.send({ to: s.registrar, value: GRAM('3'),
                body: startAuctionBody({ nameHash: h, emojiCount: 1, numYears: 1, name: SINGLE,
                    content, startBid: GRAM('150'), duration: 86400, sigValidUntil: until,
                    signature: attest(h, 1, content, s.signer.secretKey, until, s.registrar, s.admin.address, 0n,
                        ATT_PURPOSE.startAuction) }) });
            const c0 = await stateCells(s.bc, s.registrar);
            console.log(`\n  [bounce=${bounce}] StartAuction exit ${exitOrRefusal(st, s.registrar)}; ` +
                `state ${c0} cells (lot present, no bidder yet)`);

            // dry run: how many cells does the FIRST bid add?
            const probe = await deployStack();
            legacyFees(probe.bc);
            await wire(probe);
            const pb = await probe.bc.treasury('bidder');
            const u2 = sigUntil(probe.bc);
            await probe.admin.send({ to: probe.registrar, value: GRAM('3'),
                body: startAuctionBody({ nameHash: h, emojiCount: 1, numYears: 1, name: SINGLE,
                    content, startBid: GRAM('150'), duration: 86400, sigValidUntil: u2,
                    signature: attest(h, 1, content, probe.signer.secretKey, u2, probe.registrar, probe.admin.address, 0n,
                        ATT_PURPOSE.startAuction) }) });
            const p0 = await stateCells(probe.bc, probe.registrar);
            await pb.send({ to: probe.registrar, value: GRAM('150'), body: placeBidBody(h) });
            const p1 = await stateCells(probe.bc, probe.registrar);
            console.log(`    first bid cell delta (unconstrained probe): ${p0} -> ${p1} (+${p1 - p0})`);

            // now pin the ceiling AT the pre-bid state and bid for real
            setAccStateCells(s.bc, c0);
            const before = await bal(s.bc, bidder.address);
            const bid = await bidder.send({ to: s.registrar, value: GRAM('150'), bounce,
                body: placeBidBody(h) });
            const ph = phases(bid, s.registrar)[0];
            const bounced = bid.transactions.filter((t: any) => (t.inMessage?.info as any)?.bounced).length;
            const lost = before - (await bal(s.bc, bidder.address));
            console.log(`    PlaceBid 150 GRAM at ceiling ${c0}: ${J(ph)}`);
            console.log(`    bounced ${bounced}   bidder NET LOSS ${(Number(lost) / 1e9).toFixed(9)} GRAM`);
            const a = await s.bc.runGetMethod(s.registrar, 'auctionOf', [{ type: 'int', value: h } as any]);
            const hb = a.stackReader.readAddressOpt();
            console.log(`    auctionOf().highBidder now: ${hb ? hb.toString().slice(0, 10) + '…' : 'null'}`);
            expect(typeof ph.exit).toBe('number');
        }
    });
});
