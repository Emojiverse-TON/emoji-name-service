import { describe, it, expect } from 'vitest';
import { Address, beginCell } from '@ton/core';
import { collectionStorageCell, uriPrefixCell, offchainContentCell } from '../../../wrappers/EmojiNft';
import { ITEM_CODE } from './_states';


describe('R17-OC-SOUND — the guards that DO hold', () => {
    it('assertDeployableCollection refuses all five documented commonContent shapes', () => {
        const admin = new Address(0, Buffer.alloc(32, 0xab));
        const base = { admin, minter: admin, itemCode: ITEM_CODE(),
            collectionContent: offchainContentCell('https://x/c.json'),
            royalty: { numerator: 5, denominator: 100, destination: admin } };
        const cases: [string, any][] = [
            ['carries a ref', beginCell().storeBuffer(Buffer.from('https://x/')).storeRef(beginCell().endCell()).endCell()],
            ['over 900 bits', uriPrefixCell('h'.repeat(120) + '/')],
            ['empty', beginCell().endCell()],
            ['ragged (not byte aligned)', beginCell().storeBuffer(Buffer.from('https://x/')).storeBit(true).endCell()],
            ['no trailing slash', uriPrefixCell('https://x/item')],
        ];
        for (const [label, cc] of cases) {
            let msg = 'ACCEPTED (no throw)';
            try { collectionStorageCell({ ...base, commonContent: cc } as any); }
            catch (e: any) { msg = 'refused: ' + e.message.slice(0, 60); }
            console.log(`  ${label.padEnd(28)} -> ${msg}`);
            expect(msg.startsWith('refused')).toBe(true);
        }
        for (const [label, r] of [['100% royalty', { numerator: 1, denominator: 1, destination: admin }],
                                  ['31% royalty', { numerator: 31, denominator: 100, destination: admin }],
                                  ['den = 0', { numerator: 0, denominator: 0, destination: admin }]] as any[]) {
            let msg = 'ACCEPTED';
            try { collectionStorageCell({ ...base, commonContent: uriPrefixCell('https://x/'), royalty: r } as any); }
            catch (e: any) { msg = 'refused: ' + e.message.slice(0, 50); }
            console.log(`  ${String(label).padEnd(28)} -> ${msg}`);
        }
    });
});
