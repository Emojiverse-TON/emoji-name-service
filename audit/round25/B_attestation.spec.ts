// R25/B — R24-1's payer binding, end to end, plus the properties it must not
// have broken (gifting, purpose separation, MAX_SIG_WINDOW on all four doors).
import { describe, it, expect } from 'vitest';
import { Address, Cell, toNano } from '@ton/core';
import { deployStack, GRAM, Stack, exitOf, wireCollection, registerOps,
         ADMIN_PATH_VALUE, sigUntil } from '../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    adminMintBody, adminImportBody, startAuctionBody, signAttestationV2, ATT_PURPOSE,
} from '../../wrappers/EmojiRegistrarV4';

function rejectCode(r: any): number | undefined {
    let out: number | undefined;
    for (const t of r.transactions ?? []) {
        for (const m of (t.outMessages?.values?.() ?? [])) {
            const sl = (m as any).body?.beginParse?.();
            if (!sl || sl.remainingBits < 96) continue;
            if (sl.loadUint(32) !== 0x7e3a11c5) continue;
            sl.loadUint(64);
            out = sl.loadUint(32);
        }
    }
    return out;
}

describe('R25/B — the payer binding', () => {
    it('B1 harvested Reveal signature is unusable by anyone else (R24-1 control + attack)', async () => {
        const s = await deployStack({ fund: '200' });
        await wireCollection(s);
        const victim = await s.bc.treasury('victim');
        const attacker = await s.bc.treasury('attacker');
        const name = '\u{1F308}\u{2728}';
        const nh = regNameHash(name);
        const content = uriSuffixCell(name);
        const sv = sigUntil(s.bc);
        const sig = signAttestationV2(nh, 2, content, s.signer.secretKey, sv,
            s.registrar, victim.address, 0n, ATT_PURPOSE.reveal);

        // attacker pre-ages a commitment for the same name
        const aSalt = 7n, vSalt = 9n;
        await attacker.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nh, aSalt, attacker.address)) });
        await victim.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nh, vSalt, victim.address)) });
        s.bc.now = (s.bc.now as number) + 120;

        // victim's reveal fails on value -> signature is now public
        const ops = await registerOps(s.bc, s.registrar, name);
        const fail = await victim.send({ to: s.registrar, value: GRAM('1'),
            body: revealBody({ nameHash: nh, salt: vSalt, emojiCount: 2, numYears: 1,
                sigValidUntil: sv, newOwner: victim.address, name, content, signature: sig }) });
        expect(rejectCode(fail)).toBe(406);

        // attacker spends the harvested signature under their own aged commitment
        const atk = await attacker.send({ to: s.registrar, value: GRAM('60'),
            body: revealBody({ nameHash: nh, salt: aSalt, emojiCount: 2, numYears: 1,
                sigValidUntil: sv, newOwner: attacker.address, name, content, signature: sig }) });
        expect(rejectCode(atk)).toBe(402);           // ERR_BAD_SIGNATURE — closed
        const reg = await s.bc.runGetMethod(s.registrar, 'isRegistered', [{ type: 'int', value: nh } as any]);
        expect(reg.stackReader.readBoolean()).toBe(false);

        // control: the victim retries with enough value and it works
        const ok = await victim.send({ to: s.registrar, value: GRAM('60'),
            body: revealBody({ nameHash: nh, salt: vSalt, emojiCount: 2, numYears: 1,
                sigValidUntil: sv, newOwner: victim.address, name, content, signature: sig }) });
        expect(exitOf(ok, s.registrar)).toBe(0);
    }, 300_000);

    it('B2 gifting still works: payer A binds, newOwner B is unsigned', async () => {
        const s = await deployStack({ fund: '200' });
        await wireCollection(s);
        const payer = await s.bc.treasury('payer');
        const giftee = await s.bc.treasury('giftee');
        const name = '\u{1F381}\u{1F380}';
        const nh = regNameHash(name);
        const content = uriSuffixCell(name);
        const sv = sigUntil(s.bc);
        const sig = signAttestationV2(nh, 2, content, s.signer.secretKey, sv,
            s.registrar, payer.address, 0n, ATT_PURPOSE.reveal);
        await payer.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nh, 3n, payer.address)) });
        s.bc.now = (s.bc.now as number) + 120;
        const r = await payer.send({ to: s.registrar, value: GRAM('60'),
            body: revealBody({ nameHash: nh, salt: 3n, emojiCount: 2, numYears: 1,
                sigValidUntil: sv, newOwner: giftee.address, name, content, signature: sig }) });
        expect(exitOf(r, s.registrar)).toBe(0);
        const own = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: nh } as any]);
        expect(own.stackReader.readAddress().toString()).toBe(giftee.address.toString());
    }, 300_000);

    it('B3 purpose separation holds on every pair (admin sig cannot be spent on Reveal)', async () => {
        const s = await deployStack({ fund: '200' });
        await wireCollection(s);
        const buyer = await s.bc.treasury('buyer');
        const name = '\u{1F984}\u{1F31F}';
        const nh = regNameHash(name);
        const content = uriSuffixCell(name);
        const sv = sigUntil(s.bc);
        // signature bound to the BUYER but minted for the adminImport door
        const wrongPurpose = signAttestationV2(nh, 2, content, s.signer.secretKey, sv,
            s.registrar, buyer.address, 0n, ATT_PURPOSE.adminImport);
        await buyer.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nh, 11n, buyer.address)) });
        s.bc.now = (s.bc.now as number) + 120;
        const r = await buyer.send({ to: s.registrar, value: GRAM('60'),
            body: revealBody({ nameHash: nh, salt: 11n, emojiCount: 2, numYears: 1,
                sigValidUntil: sv, newOwner: buyer.address, name, content, signature: wrongPurpose }) });
        expect(rejectCode(r)).toBe(402);
    }, 300_000);

    it('B4 MAX_SIG_WINDOW is enforced on all four attested doors', async () => {
        const s = await deployStack({ fund: '400' });
        await wireCollection(s);
        const buyer = await s.bc.treasury('buyer4');
        const now = s.bc.now as number;
        const tooFar = now + 3601;          // MAX_SIG_WINDOW = 3600

        // AdminMint
        {
            const name = '\u{1F30D}\u{1F349}';
            const nh = regNameHash(name), content = uriSuffixCell(name);
            const sig = signAttestationV2(nh, 2, content, s.signer.secretKey, tooFar,
                s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint);
            const r = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE, sendMode: 1,
                body: adminMintBody({ nameHash: nh, emojiCount: 2, numYears: 1, sigValidUntil: tooFar,
                    owner: s.admin.address, name, content, signature: sig }) });
            expect(exitOf(r, s.registrar)).toBe(425);
        }
        // AdminImport
        {
            const name = '\u{1F34A}\u{1F436}';
            const nh = regNameHash(name), content = uriSuffixCell(name);
            const sig = signAttestationV2(nh, 2, content, s.signer.secretKey, tooFar,
                s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport);
            const r = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE, sendMode: 1,
                body: adminImportBody({ nameHash: nh, emojiCount: 2, expiresAt: now + 31536000,
                    sigValidUntil: tooFar, owner: s.admin.address, name, content, signature: sig }) });
            expect(exitOf(r, s.registrar)).toBe(425);
        }
        // StartAuction
        {
            const name = '\u{1F431}\u{1F98A}';
            const nh = regNameHash(name), content = uriSuffixCell(name);
            const sig = signAttestationV2(nh, 2, content, s.signer.secretKey, tooFar,
                s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
            const r = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE, sendMode: 1,
                body: startAuctionBody({ nameHash: nh, emojiCount: 2, numYears: 1,
                    startBid: toNano('150'), duration: 86400, sigValidUntil: tooFar,
                    name, content, signature: sig }) });
            expect(exitOf(r, s.registrar)).toBe(425);
        }
        // Reveal
        {
            const name = '\u{1F525}\u{1F308}';
            const nh = regNameHash(name), content = uriSuffixCell(name);
            // the reveal lands at now+120, so "too far" for it is now+120+3601
            const tooFarR = now + 120 + 3601;
            const sig = signAttestationV2(nh, 2, content, s.signer.secretKey, tooFarR,
                s.registrar, buyer.address, 0n, ATT_PURPOSE.reveal);
            await buyer.send({ to: s.registrar, value: GRAM('0.1'),
                body: commitBody(commitmentHash(nh, 21n, buyer.address)) });
            s.bc.now = now + 120;
            const r = await buyer.send({ to: s.registrar, value: GRAM('60'),
                body: revealBody({ nameHash: nh, salt: 21n, emojiCount: 2, numYears: 1,
                    sigValidUntil: tooFarR, newOwner: buyer.address, name, content, signature: sig }) });
            expect(rejectCode(r)).toBe(425);
        }
    }, 300_000);

    it('B5 an admin attestation is bound to the ADMIN address, not to "any admin op"', async () => {
        // after an admin handover the OLD admin's staged signatures are dead —
        // and, more importantly, a signature minted while the signer thought the
        // admin was A cannot be spent by successor B.
        const s = await deployStack({ fund: '200' });
        const other = await s.bc.treasury('other');
        const name = '\u{1F451}\u{1F3A8}';
        const nh = regNameHash(name), content = uriSuffixCell(name);
        const sv = sigUntil(s.bc);
        const sig = signAttestationV2(nh, 2, content, s.signer.secretKey, sv,
            s.registrar, other.address, 0n, ATT_PURPOSE.adminMint);
        const r = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE, sendMode: 1,
            body: adminMintBody({ nameHash: nh, emojiCount: 2, numYears: 1, sigValidUntil: sv,
                owner: s.admin.address, name, content, signature: sig }) });
        expect(exitOf(r, s.registrar)).toBe(402);
    }, 300_000);
});
