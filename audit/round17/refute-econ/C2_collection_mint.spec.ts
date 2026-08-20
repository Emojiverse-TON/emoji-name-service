// R17 REFUTE — Candidate 2: "the collection's admin Mint writes the DNS index
// with no name policy at all".
//
// Re-derived independently. The decisive questions are NOT "does it mint" (it
// plainly does) but (a) is the collection admin a SEPARATE principal from the
// registrar admin in the shipped plan, (b) does resolution reach it through the
// launch wiring with an unmodified client, (c) would any real client notice the
// registry disagreeing, (d) is registrar AdminMint a sufficient substitute.
import { describe, it, expect } from 'vitest';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { createHash } from 'crypto';
import { econStack, EconStack, GRAM, regNameHash, nameCell, uriSuffixCell, exitTo } from '../econ/_e17';
import { ITEM_CODE } from '../econ/_e17';
import { mintBody, itemAddress, itemSetRecordBody , announceMinterBody } from '../../../wrappers/EmojiNft';
import { walletRecordCell, CATEGORY_WALLET as CAT_W } from '../../../wrappers/EmojiResolverV2';
import { adminMintBody, signAttestationV2, ATT_PURPOSE, setNftCollectionBody } from '../../../wrappers/EmojiRegistrarV4';

const CATEGORY_WALLET = BigInt('0x' + createHash('sha256').update('wallet').digest('hex'));
const sha256b = (b: Buffer) => BigInt('0x' + createHash('sha256').update(b).digest('hex'));

interface Ans { bits: number; tag: number; addr: string | null; threw?: number }
async function dnsresolve(s: EconStack, at: Address, q: Buffer, category = CATEGORY_WALLET): Promise<Ans> {
    try {
        const r = await s.bc.runGetMethod(at, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(q).endCell() } as any,
            { type: 'int', value: category } as any]);
        if (r.exitCode !== 0) return { bits: -1, tag: 0, addr: null, threw: r.exitCode };
        const e: any = r.stack[1];
        const rec: Cell | null = e?.type === 'cell' ? e.cell : null;
        let tag = 0; let addr: string | null = null;
        if (rec) {
            const p = rec.beginParse();
            if (p.remainingBits >= 16) tag = p.loadUint(16);
            if (p.remainingBits >= 267) addr = p.loadAddress().toString();
        }
        return { bits: Number((r.stack[0] as any).value), tag, addr };
    } catch (e: any) { return { bits: -1, tag: 0, addr: null, threw: e.exitCode ?? -1 }; }
}

describe('C2 — collection admin Mint', () => {

    it('C2.1 the SHIPPED plan gives registrar and collection THE SAME admin', async () => {
        // read the real plan builder rather than paraphrasing it
        const { buildDeployPlan } = await import('../../../scripts/deployPlan');
        const { Cell: C } = await import('@ton/core');
        const { readFileSync } = await import('fs');
        const ROOT = new URL('../../../', import.meta.url).pathname;
        const code = (n: string) => C.fromBase64(readFileSync(`${ROOT}build/${n}.boc.b64`, 'utf-8'));
        const adminAddr = new Address(0, Buffer.alloc(32, 0xAB));
        const plan = buildDeployPlan({ admin: adminAddr, signerPublicKey: Buffer.alloc(32, 3), code } as any);
        console.log('\nplan.admin           =', plan.admin.toString());
        console.log('plan.config.admin    =', plan.config.admin);
        console.log('feeDestination       =', plan.config.feeDestination);
        console.log('royalty.destination  =', plan.config.royalty.destination);
        console.log('wiring:', plan.wiring.map((w: any) => w.label).join(' | '));
        // CollectionStorage { vanitySalt:uint64, admin, minter, ... } — see
        // wrappers/EmojiNft.ts collectionStorageCell.
        const cs = plan.collectionStorage.beginParse();
        cs.loadUintBig(64);                    // vanitySalt
        const colAdmin = cs.loadAddress();
        const colMinter = cs.loadAddress();
        console.log('collectionStorage.admin  =', colAdmin.toString());
        console.log('collectionStorage.minter =', colMinter.toString(), '(== registrar?',
                    colMinter.equals(plan.registrar), ')');
        expect(colAdmin.equals(plan.admin)).toBe(true);
        console.log('\n=> ONE principal. LAUNCH_READINESS step 7 hands all three contracts to the SAME multisig.');
    });

    it('C2.2 admin Mint really does write the index for names the registrar refuses', async () => {
        const s = await econStack();
        // launch wiring
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });

        const probes: { label: string; raw: string }[] = [
            { label: 'skin tone 👍🏽',      raw: '\u{1F44D}\u{1F3FD}' },
            { label: 'blocked confusable ♥', raw: '\u{2665}' },
            { label: 'ASCII paypal',        raw: 'paypal' },
            { label: 'Cyrillic аррӏе',      raw: 'аррӏе' },
        ];
        const rows: string[] = ['| name | registrar AdminMint | collection admin Mint | item exists |', '|---|---|---|---|'];
        for (const p of probes) {
            const h = regNameHash(p.raw);
            // (d) does the registrar's own admin door refuse it?
            const until = (s.bc.now as number) + 1800;
            const content = uriSuffixCell('note');
            const sig = signAttestationV2(h, 1, content, s.signer.secretKey, until, s.registrar, s.admin.address, 0n,
                                          ATT_PURPOSE.adminMint);
            const ra = await s.admin.send({ to: s.registrar, value: GRAM('2'),
                body: adminMintBody({ nameHash: h, emojiCount: 1, numYears: 1, sigValidUntil: until,
                                      owner: s.admin.address, rawName: nameCell(p.raw), content, signature: sig }) });
            const regExit = exitTo(ra, s.registrar);

            // the collection door
            const rc = await s.admin.send({ to: s.collection, value: GRAM('0.5'),
                body: mintBody({ nameHash: h, owner: s.admin.address,
                                 expiresAt: (s.bc.now as number) + 86400 * 365, isReserved: false,
                                 emojiCount: 1, individualContent: uriSuffixCell('x') }) });
            const colExit = exitTo(rc, s.collection);
            const item = itemAddress(ITEM_CODE(), h, s.collection);
            const exists = (await s.bc.getContract(item)).accountState?.type === 'active';
            rows.push(`| ${p.label} | ${regExit} | ${colExit} | ${exists} |`);
        }
        console.log('\n' + rows.join('\n'));
        console.log('\n(registrar codes: 440 skin tone, 450 confusable, 462 not-emoji)');
    });

    it('C2.3 END TO END through the SHIPPED wiring: does an unmodified client reach it?', async () => {
        const s = await econStack();
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const attacker = await s.bc.treasury('attacker', { balance: toNano('1000') });

        const label = Buffer.from('paypal', 'utf-8');
        const h = sha256b(label);
        await s.admin.send({ to: s.collection, value: GRAM('0.5'),
            body: mintBody({ nameHash: h, owner: attacker.address,
                             expiresAt: (s.bc.now as number) + 86400 * 365, isReserved: false,
                             emojiCount: 1, individualContent: uriSuffixCell('paypal') }) });
        const item = itemAddress(ITEM_CODE(), h, s.collection);

        // the walk a wallet actually performs after `.ton` delegates emojiverse -> COLLECTION
        const hop1 = await dnsresolve(s, s.collection, Buffer.from('\0paypal\0', 'binary'));
        console.log('\ncollection dnsresolve("\\0paypal\\0") ->', JSON.stringify(hop1));
        console.log('expected item address                 =', item.toString());
        expect(hop1.addr).toBe(item.toString());
        expect(hop1.tag).toBe(0xba93);      // dns_next_resolver

        // the holder writes a wallet record on the item
        const r = await attacker.send({ to: item, value: GRAM('0.1'),
            body: itemSetRecordBody({ category: CAT_W, record: walletRecordCell(attacker.address) }) });
        console.log('SetRecord exit', exitTo(r, item));
        const hop2 = await dnsresolve(s, item, Buffer.from('\0', 'binary'));
        console.log('item dnsresolve("\\0") ->', JSON.stringify(hop2));
        console.log('attacker wallet       =', attacker.address.toString());
        expect(hop2.addr).toBe(attacker.address.toString());

        // (c) what does the REGISTRAR say about the same name?
        const avail = await s.bc.runGetMethod(s.registrar, 'isAvailable', [{ type: 'int', value: h } as any]);
        const isReg = await s.bc.runGetMethod(s.registrar, 'isRegistered', [{ type: 'int', value: h } as any]);
        let ownerErr = 0;
        try { await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]); }
        catch (e: any) { ownerErr = e.exitCode ?? -1; }
        console.log('\nregistrar isAvailable =', avail.stackReader.readBoolean(),
                    ' isRegistered =', isReg.stackReader.readBoolean(),
                    ' ownerOf exit =', ownerErr);
        console.log('=> the RESOLUTION WALK never touches the registrar, so no client sees the disagreement.');

        // ...but the collision the registry allows: can a normal buyer still buy it?
        console.log('\nregistrar still says the name is buyable; a Reveal would mint ONTO the same item.');
    });
});
