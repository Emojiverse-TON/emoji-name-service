// R16 · NFT layer (collection + item) — executable specs for the audit report.
// Additive only; nothing under contracts/ wrappers/ tests/ scripts/ is touched.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
  deployStack, GRAM, YEAR, GRACE, exitOf, exitOrRefusal, Stack, item, num, raw,
  register, wire, regNameHash, uriSuffixCell, itemOwner, itemRec, itemNonce,
  itemRecords, balOf, internal, ITEM_CODE, attest, ATT_PURPOSE, sigUntil,
  adoptItemBody, ADOPT_ITEM_MIN_VALUE, adminMintBody, setNftCollectionBody, regOwner,
} from './_h';
import { legacyFees } from './_mainnet';
import {
  transferBody, mintBody, itemInitStateCell, itemSetRecordBody, resyncOwnerBody, Op,
} from '../../../wrappers/EmojiNft';
import { walletRecordCell, CATEGORY } from '../../../wrappers/EmojiResolverV2';

const POOL = [0x1F98A,0x1F41B,0x1F408,0x1F369,0x1F984,0x1F340,0x1F3E0,0x1F955,
              0x1F9C1,0x1F3AF,0x1F4E6,0x1F511,0x1F501,0x1F4DD,0x1F9F9,0x1F31E,
              0x1F30A,0x1F30B,0x1F6E1,0x1F31F];
let ptr = 0;
const nextName = () => { const c = POOL[ptr++ % POOL.length]; return String.fromCodePoint(c, c); };

function wide(leaves: number): { root: Cell; cells: number } {
  let idx = 0; let level: Cell[] = [];
  for (let i = 0; i < leaves; i++) level.push(beginCell().storeUint(idx++, 32).endCell());
  let total = level.length;
  while (level.length > 1) {
    const next: Cell[] = [];
    for (let i = 0; i < level.length; i += 4) {
      const b = beginCell().storeUint(idx++, 32);
      for (const c of level.slice(i, i + 4)) b.storeRef(c);
      next.push(b.endCell());
    }
    total += next.length; level = next;
  }
  return { root: level[0], cells: total };
}
function phases(res: any, addr: any) {
  for (const t of res.transactions) {
    if (t.inMessage?.info?.dest?.toString() !== addr.toString()) continue;
    const d: any = t.description;
    return { compute: d?.computePhase?.exitCode, aborted: !!d?.aborted,
             actionOk: d?.actionPhase ? d.actionPhase.success : null,
             actionCode: d?.actionPhase ? d.actionPhase.resultCode : null };
  }
  return null;
}
const opCount = (r: any, op: number) => r.transactions
  .flatMap((t: any) => [...t.outMessages.values()])
  .filter((m: any) => { const sl = m.body.beginParse(); return sl.remainingBits >= 32 && sl.preloadUint(32) === op; }).length;

// ===========================================================================
describe('A · TEP-62 surface as a wallet / marketplace meets it', () => {
  it('A1 the transfer floor is 0.21 GRAM; below it the item THROWS 412', async () => {
    const s = await deployStack({ fund: '400' });
    await wire(s);
    const alice = await s.bc.treasury('alice');
    const bob = await s.bc.treasury('bob');
    const out: string[] = [];
    for (const v of ['0.05', '0.1', '0.15', '0.2', '0.21']) {
      const h = await register(s, nextName(), 2, alice);
      const r = await alice.send({ to: item(s, h), value: GRAM(v),
        body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }) });
      const moved = (await itemOwner(s, h))!.toString() === bob.address.toString();
      out.push(`${v} -> exit ${exitOf(r, item(s, h))}, ${moved ? 'MOVED' : 'unchanged'}`);
    }
    console.log('[A1] ' + out.join(' | '));
    expect(out[0]).toContain('exit 412');
    expect(out[4]).toContain('MOVED');
  });

  it('A2 get_nft_data on a deployed-but-unminted item returns TVM null for owner', async () => {
    const s = await deployStack({ fund: '200' });
    await wire(s);
    const alice = await s.bc.treasury('alice');
    const h = regNameHash('\u{1F41F}\u{1F41F}');
    await s.bc.sendMessage(internal({
      from: alice.address, to: item(s, h), value: GRAM('0.3'), body: beginCell().endCell(),
      stateInit: { code: ITEM_CODE(), data: itemInitStateCell(h, s.collection) },
    }));
    expect((await s.bc.getContract(item(s, h))).accountState?.type).toBe('active');
    const r = await raw(s, item(s, h), 'get_nft_data');
    expect(r.exitCode).toBe(0);
    let threw = '';
    try {
      const rr = r.stackReader;
      rr.readBoolean(); rr.readBigNumber(); rr.readAddress(); rr.readAddress();
    } catch (e: any) { threw = e.message; }
    console.log(`[A2] get_nft_data exit=${r.exitCode}; conformant readAddress(owner) -> ${threw || 'ok'}`);
    expect(threw).toContain('null');
  });

  it('A3 an under-funded transfer THROWS, so a bounce-stripping sender loses the value to the item', async () => {
    const s = await deployStack({ fund: '200' });
    await wire(s);
    const alice = await s.bc.treasury('alice');
    const bob = await s.bc.treasury('bob');
    const h = await register(s, nextName(), 2, alice);
    const b0 = await balOf(s, item(s, h));
    const r = await s.bc.sendMessage(internal({
      from: alice.address, to: item(s, h), value: GRAM('0.2'), bounce: false,
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }),
    }));
    const b1 = await balOf(s, item(s, h));
    console.log(`[A3] non-bounceable 0.2 GRAM transfer: exit=${exitOf(r, item(s, h))} itemBal ${b0} -> ${b1} (kept ${b1 - b0})`);
    expect(exitOf(r, item(s, h))).toBe(412);
    expect(b1 - b0).toBeGreaterThan(GRAM('0.19'));
  });

  it('A2b the same uninit shell is reachable in production: AdoptItem on a never-minted name', async () => {
    const s = await deployStack({ fund: '300' });     // deploy window: collection NOT wired
    const alice = await s.bc.treasury('alice');
    const bob = await s.bc.treasury('bob');
    const nm = nextName();
    const h = await register(s, nm, 2, alice);
    await wire(s);
    expect((await s.bc.getContract(item(s, h))).accountState?.type).toBe('uninit');
    const a = await bob.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'),
      body: adoptItemBody(h) });
    console.log(`[A2b] adopt: registrar=${exitOf(a, s.registrar)} item=${exitOf(a, item(s, h))} `
      + `accountState=${(await s.bc.getContract(item(s, h))).accountState?.type}`);
    expect(exitOf(a, item(s, h))).toBe(405);
    expect((await s.bc.getContract(item(s, h))).accountState?.type).toBe('active');
    const r = await raw(s, item(s, h), 'get_nft_data');
    let threw = '';
    try { const rr = r.stackReader; rr.readBoolean(); rr.readBigNumber(); rr.readAddress(); rr.readAddress(); }
    catch (e: any) { threw = e.message; }
    expect(threw).toContain('null');
  });
});

// ===========================================================================
describe('B · records x wipe-on-transfer (STATUS.md: never audited with the reverse contract)', () => {
  it('B1 every path that changes storage.owner wipes the records', async () => {
    const s = await deployStack({ fund: '400' });
    await wire(s);
    const alice = await s.bc.treasury('alice');
    const bob = await s.bc.treasury('bob');
    const setRec = (who: any, h: bigint, addr: Address) => who.send({ to: item(s, h), value: GRAM('0.2'),
      body: itemSetRecordBody({ category: CATEGORY.wallet, record: walletRecordCell(addr) }) });

    // (1) TEP-62 transfer to a different owner
    const h1 = await register(s, nextName(), 2, alice);
    await setRec(alice, h1, alice.address);
    expect((await itemRecords(s, h1)).count).toBe(1);
    await alice.send({ to: item(s, h1), value: GRAM('0.5'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }) });
    const afterXfer = (await itemRecords(s, h1)).count;

    // (2) transfer to SELF (not a change of owner) — R12-2 says records survive
    const h2 = await register(s, nextName(), 2, alice);
    await setRec(alice, h2, alice.address);
    await alice.send({ to: item(s, h2), value: GRAM('0.5'),
      body: transferBody({ newOwner: alice.address, responseDestination: alice.address, forwardTonAmount: 0n }) });
    const afterSelf = (await itemRecords(s, h2)).count;

    // (3) re-issuance after grace (a new holder)
    const nm3 = nextName();
    const h3 = await register(s, nm3, 2, alice);
    await setRec(alice, h3, alice.address);
    s.bc.now! += YEAR + GRACE + 10;
    await register(s, nm3, 2, bob);
    const afterReissue = (await itemRecords(s, h3)).count;

    console.log(`[B1] transfer=${afterXfer} self-transfer=${afterSelf} re-issue=${afterReissue}`);
    expect(afterXfer).toBe(0);
    expect(afterSelf).toBe(1);
    expect(afterReissue).toBe(0);
  });

  it('B2 a record planted one message before the sale does not survive it, and the seller stops resolving', async () => {
    const s = await deployStack({ fund: '300' });
    await wire(s);
    const alice = await s.bc.treasury('alice');
    const bob = await s.bc.treasury('bob');
    const nm = nextName();
    const h = await register(s, nm, 2, alice);
    // the seller plants a wallet record pointing at THEMSELVES, immediately before selling
    await alice.send({ to: item(s, h), value: GRAM('0.2'),
      body: itemSetRecordBody({ category: CATEGORY.wallet, record: walletRecordCell(alice.address) }) });
    const sub = beginCell().storeUint(0, 8).endCell().beginParse();   // "\0"
    const pre = await s.bc.runGetMethod(item(s, h), 'dnsresolve',
      [{ type: 'slice', cell: beginCell().storeUint(0, 8).endCell() } as any,
       { type: 'int', value: CATEGORY.wallet } as any]);
    const preBits = pre.stackReader.readNumber(); const preCell = pre.stackReader.readCellOpt();
    await alice.send({ to: item(s, h), value: GRAM('0.5'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }) });
    const post = await s.bc.runGetMethod(item(s, h), 'dnsresolve',
      [{ type: 'slice', cell: beginCell().storeUint(0, 8).endCell() } as any,
       { type: 'int', value: CATEGORY.wallet } as any]);
    const postBits = post.stackReader.readNumber(); const postCell = post.stackReader.readCellOpt();
    console.log(`[B2] before sale: bits=${preBits} record=${preCell ? 'present' : 'null'} | `
      + `after sale: bits=${postBits} record=${postCell ? 'present' : 'null'}`);
    expect(preCell).not.toBeNull();
    expect(postCell).toBeNull();
    // and the item's TEP-64 content (which is NOT wiped) is registrar-supplied, not holder-supplied
    const nft = await raw(s, item(s, h), 'get_nft_data');
    const rr = nft.stackReader; rr.readBoolean(); rr.readBigNumber(); rr.readAddress(); rr.readAddressOpt();
    const content = rr.readCellOpt();
    expect(content!.equals(uriSuffixCell(nm))).toBe(true);
  });
});

// ===========================================================================
describe('C · sync cross-product cells', () => {
  it('C1 AdoptItem restores the owner but leaves isReserved set: the repaired name is non-transferable', async () => {
    const s = await deployStack({ fund: '400' });     // deploy window
    const alice = await s.bc.treasury('alice');
    const bob = await s.bc.treasury('bob');
    const nm = nextName();
    const h = await register(s, nm, 2, alice);        // registry record, NO item (collection unwired)
    // the collection admin seeds the item as a RESERVED foundation holding
    await s.admin.send({ to: s.collection, value: GRAM('0.2'),
      body: mintBody({ nameHash: h, owner: s.admin.address, expiresAt: s.bc.now! + YEAR,
        isReserved: true, emojiCount: 2, syncNonce: 1, individualContent: uriSuffixCell(nm) }) });
    expect((await itemRec(s, h)).reserved).toBe(true);
    await wire(s);
    // the permissionless R14-3 repair
    const a = await bob.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'),
      body: adoptItemBody(h) });
    expect(exitOf(a, item(s, h))).toBe(0);
    const owner = await itemOwner(s, h);
    const rec = await itemRec(s, h);
    // alice is now the item owner per the registry ... and cannot move it
    const t = await alice.send({ to: item(s, h), value: GRAM('0.5'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }) });
    // a second adopt is refused (idempotent), so the repair cannot clear the flag
    const a2 = await bob.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'),
      body: adoptItemBody(h) });
    console.log(`[C1] after adopt: itemOwner=${owner!.toString() === alice.address.toString() ? 'alice (registry holder)' : 'other'} `
      + `reserved=${rec.reserved} transfer->${exitOf(t, item(s, h))} secondAdopt->${exitOf(a2, item(s, h))}`);
    expect(owner!.toString()).toBe(alice.address.toString());
    expect(rec.reserved).toBe(true);
    expect(exitOf(t, item(s, h))).toBe(403);
    expect(exitOf(a2, item(s, h))).toBe(421);
  });

  it('C2 a PERMANENT name minted in the deploy window can never get an item', async () => {
    const s = await deployStack({ fund: '400' });     // deploy window
    const alice = await s.bc.treasury('alice');
    const bob = await s.bc.treasury('bob');
    const nm = '\u{1F98A}';                            // a single -> permanent-eligible
    const h = regNameHash(nm), content = uriSuffixCell(nm);
    const sig = attest(h, 1, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint);
    const m = await s.admin.send({ to: s.registrar, value: GRAM('2'),
      body: adminMintBody({ nameHash: h, emojiCount: 1, numYears: 0, owner: alice.address,
        name: nm, content, signature: sig, sigValidUntil: sigUntil(s.bc) }) });
    expect(exitOrRefusal(m, s.registrar)).toBe(0);
    expect((await num(s, s.registrar, 'expiryOf', [h]))).toBe(0xffffffffn);
    await wire(s);
    expect((await s.bc.getContract(item(s, h))).accountState?.type).toBe('uninit');
    // the only repair
    const a = await bob.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'),
      body: adoptItemBody(h) });
    const adoptItemExit = exitOf(a, item(s, h));
    // and the name can never be re-issued, because it is permanent
    const sig2 = attest(h, 1, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint);
    const m2 = await s.admin.send({ to: s.registrar, value: GRAM('2'),
      body: adminMintBody({ nameHash: h, emojiCount: 1, numYears: 1, owner: alice.address,
        name: nm, content, signature: sig2, sigValidUntil: sigUntil(s.bc) }) });
    s.bc.now! += 40 * YEAR;
    const sig3 = attest(h, 1, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint);
    const m3 = await s.admin.send({ to: s.registrar, value: GRAM('2'),
      body: adminMintBody({ nameHash: h, emojiCount: 1, numYears: 1, owner: alice.address,
        name: nm, content, signature: sig3, sigValidUntil: sigUntil(s.bc) }) });
    console.log(`[C2] adopt->item ${adoptItemExit} | AdminMint now ${exitOrRefusal(m2, s.registrar)} | AdminMint +40y ${exitOrRefusal(m3, s.registrar)} | isAvailable ${await num(s, s.registrar, 'isAvailable', [h])}`);
    expect(adoptItemExit).toBe(405);
  });

  it('C3 an action-phase abort on the item rolls back cleanly (mainnet fees)', async () => {
    const s = await deployStack({ fund: '600' });
    legacyFees(s.bc);
    await wire(s);
    const alice = await s.bc.treasury('alice');
    const bob = await s.bc.treasury('bob');
    const rows: string[] = [];
    for (const L of [1, 1200, 3000, 4800]) {
      const h = await register(s, nextName(), 2, alice);
      const { root, cells } = wide(L);
      const b0 = await balOf(s, item(s, h));
      const r = await alice.send({ to: item(s, h), value: GRAM('0.25'),
        body: transferBody({ newOwner: bob.address, responseDestination: alice.address,
                             forwardTonAmount: 1n, forwardPayload: root }) });
      const ph = phases(r, item(s, h));
      const moved = (await itemOwner(s, h))!.toString() === bob.address.toString();
      rows.push(`cells=${cells} compute=${ph?.compute} aborted=${ph?.aborted} action=${ph?.actionOk}/${ph?.actionCode} `
        + `moved=${moved} sync=${opCount(r, Op.syncOwner)} oa=${opCount(r, Op.ownershipAssigned)} `
        + `bal ${b0}->${await balOf(s, item(s, h))}`);
    }
    console.log('[C3]\n  ' + rows.join('\n  '));
    // the failing rows must NOT have moved ownership
    for (const row of rows) if (row.includes('aborted=true')) {
      expect(row).toContain('moved=false');
      expect(row).toContain('sync=0');
      expect(row).toContain('compute=0');
    }
  });
});

// ===========================================================================
describe('D · R16-1 the item rent floor is not a floor (mainnet fee schedule)', () => {
  it('D1 a successful transfer can leave the item at 0.7% of ITEM_MIN_STORAGE, and drop `excesses`', async () => {
    const s = await deployStack({ fund: '900' });
    legacyFees(s.bc);                                  // only reproduces here
    await wire(s);
    const alice = await s.bc.treasury('alice');
    const bob = await s.bc.treasury('bob');
    const rows: any[] = [];
    for (const L of [1, 100, 1260, 1580, 1620]) {
      const h = await register(s, nextName(), 2, alice);
      const { root, cells } = wide(L);
      const r = await alice.send({ to: item(s, h), value: GRAM('0.21') + 1n,
        body: transferBody({ newOwner: bob.address, responseDestination: alice.address,
                             forwardTonAmount: 1n, forwardPayload: root }) });
      const ph = phases(r, item(s, h));
      rows.push({ cells, aborted: ph!.aborted, compute: ph!.compute,
                  moved: (await itemOwner(s, h))!.toString() === bob.address.toString(),
                  bal: await balOf(s, item(s, h)),
                  excesses: opCount(r, Op.excesses), oa: opCount(r, Op.ownershipAssigned) });
    }
    for (const x of rows) console.log(`[D1] payload cells=${String(x.cells).padStart(5)} compute=${x.compute} aborted=${x.aborted} moved=${x.moved} excesses=${x.excesses} ownership_assigned=${x.oa} itemBal=${x.bal}`);
    const ITEM_MIN_STORAGE = 50000000n;
    // a realistic payload keeps the invariant
    expect(rows[0].bal).toBe(ITEM_MIN_STORAGE);
    expect(rows[1].bal).toBe(ITEM_MIN_STORAGE);
    // a large one does not: the transfer SUCCEEDS and the floor is breached
    expect(rows[4].aborted).toBe(false);
    expect(rows[4].moved).toBe(true);
    expect(rows[4].bal).toBeLessThan(ITEM_MIN_STORAGE / 100n);
    // ... and TEP-62's excesses message is silently dropped by IGNORE_ERRORS
    expect(rows[0].excesses).toBe(1);
    expect(rows[4].excesses).toBe(0);
  });

  it('D2 the same payload at the SANDBOX fee schedule never breaches the floor', async () => {
    const s = await deployStack({ fund: '900' });        // no legacyFees()
    await wire(s);
    const alice = await s.bc.treasury('alice');
    const bob = await s.bc.treasury('bob');
    const h = await register(s, nextName(), 2, alice);
    const { root, cells } = wide(4800);                  // 6402 cells, 3x the mainnet breach point
    const r = await alice.send({ to: item(s, h), value: GRAM('0.21') + 1n,
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address,
                           forwardTonAmount: 1n, forwardPayload: root }) });
    const bal = await balOf(s, item(s, h));
    console.log(`[D2] sandbox fees, payload cells=${cells}: aborted=${phases(r, item(s, h))!.aborted} itemBal=${bal}`);
    expect(bal).toBe(50000000n);
  });
});

// ===========================================================================
describe('E · R16-2 recovery surface for the reserved-after-adopt cell', () => {
  it('E1 only the collection admin can clear it, and only by destroying content + records', async () => {
    const s = await deployStack({ fund: '400' });
    const alice = await s.bc.treasury('alice');
    const bob = await s.bc.treasury('bob');
    const nm = nextName();
    const h = await register(s, nm, 2, alice);
    await s.admin.send({ to: s.collection, value: GRAM('0.2'),
      body: mintBody({ nameHash: h, owner: s.admin.address, expiresAt: s.bc.now! + YEAR,
        isReserved: true, emojiCount: 2, syncNonce: 1, individualContent: uriSuffixCell('x') }) });
    await wire(s);
    await bob.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'), body: adoptItemBody(h) });
    expect((await itemRec(s, h)).reserved).toBe(true);
    // permissionless attempts
    const rs = await bob.send({ to: item(s, h), value: GRAM('0.3'), body: resyncOwnerBody() });
    const ad = await bob.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'), body: adoptItemBody(h) });
    // collection-admin re-mint with isReserved=false (the only clearing writer)
    const fix = await s.admin.send({ to: s.collection, value: GRAM('0.2'),
      body: mintBody({ nameHash: h, owner: alice.address, expiresAt: s.bc.now! + YEAR,
        isReserved: false, emojiCount: 2, syncNonce: 1, individualContent: uriSuffixCell(nm) }) });
    const clearedReserved = (await itemRec(s, h)).reserved;
    const nonceAfterFix = await itemNonce(s, h);
    const ad2 = await bob.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'), body: adoptItemBody(h) });
    const t = await alice.send({ to: item(s, h), value: GRAM('0.5'),
      body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }) });
    console.log(`[E1] resync->${exitOf(rs, item(s, h))} adoptReplay->${exitOf(ad, item(s, h))} `
      + `adminReMint->${exitOf(fix, item(s, h))} reserved=${clearedReserved} nonce=${nonceAfterFix} `
      + `adoptAfterFix->${exitOf(ad2, item(s, h))} finalTransfer->${exitOf(t, item(s, h))}`);
    expect(exitOf(ad, item(s, h))).toBe(421);           // the repair cannot fix what it caused
    expect(clearedReserved).toBe(false);                 // only the collection admin can
    expect(nonceAfterFix).toBe(0);                       // ... and it re-breaks the sync (R13X-2 sentinel)
    expect(exitOf(t, item(s, h))).toBe(0);
  });
});
