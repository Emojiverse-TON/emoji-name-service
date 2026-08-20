// R17-OFFCHAIN-A. THE TEP READER CONFORMANCE MATRIX.
//
// One conformant TEP-62/64/66/81 reader, every item state the system can
// produce. The GetGems `.ton` mis-attribution bug is exactly this table having
// a surprising cell in it.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { internal } from '@ton/sandbox';
import { createHash } from 'crypto';
import {
    deployStack, GRAM, YEAR, GRACE, ITEM_CODE, regNameHash, uriSuffixCell,
    register, adminMint, adminImport, wire, num,
} from './_states';
import {
    itemAddress, transferBody, itemSetRecordBody, itemInitStateCell,
} from '../../../wrappers/EmojiNft';
import {
    adoptItemBody, ADOPT_ITEM_MIN_VALUE, startAuctionBody, placeBidBody, renewV2Body,
} from '../../../wrappers/EmojiRegistrarV4';
import { attest, ATT_PURPOSE, sigUntil, exitOrRefusal, registerOps } from '../../../tests/_fixture';
import {
    readNftDataStrict, readNftDataLenient, readNftContent, readNftAddressByIndex,
    readCollectionData, readRoyalty, parseTep64, dnsresolve, short,
} from './_reader';

const catId = (n: string) => BigInt('0x' + createHash('sha256').update(n).digest('hex'));

interface Row {
    state: string;
    strict: string;
    lenient: string;
    owner: string;
    content: string;
    transferable: string;
}

describe('R17-OC-A — TEP-62/64/66 reader conformance matrix', () => {
    it('every item state x every reader operation', async () => {
        const s = await deployStack({});
        await wire(s);
        const buyer = await s.bc.treasury('buyer');
        const buyer2 = await s.bc.treasury('buyer2');
        const market = await s.bc.treasury('market');
        const stranger = await s.bc.treasury('stranger');

        const rows: Row[] = [];
        const IC = ITEM_CODE();

        const probe = async (state: string, item: Address, opts: { transferFrom?: any } = {}) => {
            const st = await readNftDataStrict(s.bc, item);
            const le = await readNftDataLenient(s.bc, item);
            let ownerTxt = 'n/a', contentTxt = 'n/a';
            if (le.ok) {
                ownerTxt = short(le.value.owner);
                if (le.value.individualContent) {
                    const c = await readNftContent(s.bc, s.collection, le.value.index, le.value.individualContent);
                    if (!c.ok) contentTxt = 'get_nft_content: ' + c.error;
                    else {
                        const p = parseTep64(c.value);
                        contentTxt = p.kind === 'offchain' ? p.uri : p.kind === 'onchain' ? '(onchain dict)' : 'PARSE ERR: ' + p.error;
                    }
                } else contentTxt = '(no individual content)';
            }
            let tr = 'not attempted';
            if (opts.transferFrom) {
                const r = await opts.transferFrom.send({
                    to: item, value: GRAM('1'),
                    body: transferBody({ newOwner: market.address, responseDestination: opts.transferFrom.address,
                                         forwardTonAmount: 1n, forwardPayload: beginCell().endCell() }) });
                tr = 'exit ' + exitOrRefusal(r, item);
            }
            rows.push({
                state,
                strict: st.ok ? 'OK' : 'THROW: ' + st.error,
                lenient: le.ok ? `OK init=${le.value.init}` : 'THROW: ' + le.error,
                owner: ownerTxt, content: contentTxt, transferable: tr,
            });
            return { st, le };
        };

        // ---------------------------------------------------------------- 1. never deployed
        const hGhost = regNameHash('👻👻');
        await probe('never deployed (no account)', itemAddress(IC, hGhost, s.collection));

        // ---------------------------------------------------------------- 2. stranger-deployed, uninit
        const hZ = regNameHash('🧟🧟');
        const zAddr = itemAddress(IC, hZ, s.collection);
        await s.bc.sendMessage(internal({
            from: stranger.address, to: zAddr, value: GRAM('0.5'), body: beginCell().endCell(),
            stateInit: { code: IC, data: itemInitStateCell(hZ, s.collection) },
        }));
        await probe('deployed by a STRANGER, never minted (owner=null)', zAddr);

        // ---------------------------------------------------------------- 3. AdoptItem-created
        // Register a name while the collection is NOT wired, then wire and adopt.
        const s2 = await deployStack({});
        const b2 = await s2.bc.treasury('buyer');
        const m2 = await s2.bc.treasury('market');
        const { h: hAd } = await register(s2, '🚀🌙', 2, b2);   // no collection wired -> no item
        await wire(s2);
        const adAddr = itemAddress(IC, hAd, s2.collection);
        const adoptRes = await b2.send({ to: s2.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.2'),
            body: adoptItemBody(hAd) });
        {
            const st = await readNftDataStrict(s2.bc, adAddr);
            const le = await readNftDataLenient(s2.bc, adAddr);
            const acc = await s2.bc.getContract(adAddr);
            let itemExit: any;
            for (const t of adoptRes.transactions) {
                if (t.address?.toString(16).padStart(64, '0') === adAddr.hash.toString('hex'))
                    itemExit = (t.description as any)?.computePhase?.exitCode;
            }
            rows.push({
                state: `AdoptItem on a name with NO item (item tx exit ${itemExit}, acct ${(acc.accountState as any)?.type})`,
                strict: st.ok ? 'OK' : 'THROW: ' + st.error,
                lenient: le.ok ? `OK init=${le.value.init}` : 'THROW: ' + le.error,
                owner: le.ok ? short(le.value.owner) : 'n/a',
                content: le.ok && le.value.individualContent ? 'present' : '(none)',
                transferable: 'n/a',
            });
            console.log('\n### AdoptItem-created item:', adAddr.toString());
            console.log('    registrar ownerOf =', short((await s2.bc.runGetMethod(s2.registrar, 'ownerOf',
                [{ type: 'int', value: hAd } as any])).stackReader.readAddress()));
            console.log('    strict  :', st.ok ? 'OK' : st.error);
            console.log('    lenient :', le.ok ? JSON.stringify({ init: le.value.init, owner: short(le.value.owner) }) : le.error);
        }

        // ---------------------------------------------------------------- 4. fresh mint
        const { h: hFresh } = await register(s, '🐶🐱', 2, buyer);
        const fresh = itemAddress(IC, hFresh, s.collection);
        await probe('freshly minted (public reveal)', fresh);

        // ---------------------------------------------------------------- 5. with records
        for (const cat of ['wallet', 'site', 'storage', 'a', 'b', 'c', 'd', 'e']) {
            await buyer.send({ to: fresh, value: GRAM('0.1'),
                body: itemSetRecordBody({ category: catId(cat),
                    record: beginCell().storeUint(0x9fd3, 16).storeAddress(buyer.address).storeUint(0, 8).endCell() }) });
        }
        const recs = await s.bc.runGetMethod(fresh, 'get_records', []);
        console.log('\n### 8 records written, get_records count =', recs.stackReader.readNumber());
        await probe('freshly minted + 8 records (full allowance)', fresh);

        // ---------------------------------------------------------------- 6. transferred
        await probe('transferred (TEP-62 transfer)', fresh, { transferFrom: buyer });
        await probe('post-transfer (market owns it)', fresh);

        // ---------------------------------------------------------------- 7. reserved
        const { h: hRes } = await adminImport(s, '🏛️🏛️', 2, s.admin.address,
            { expiresAt: s.bc.now! + YEAR, isReserved: true });
        const resAddr = itemAddress(IC, hRes, s.collection);
        await probe('RESERVED (AdminImport isReserved=true)', resAddr, { transferFrom: s.admin });

        // ---------------------------------------------------------------- 8. permanent
        const { h: hPerm, r: rPerm } = await adminMint(s, '💎💎', 2, buyer.address, 0);
        const permAddr = itemAddress(IC, hPerm, s.collection);
        console.log('\n### AdminMint permanent exit =', exitOrRefusal(rPerm, s.registrar));
        await probe('PERMANENT (AdminMint numYears=0)', permAddr);

        // ---------------------------------------------------------------- 9/10/11 expiry ladder
        const { h: hExp } = await register(s, '⏳⏳', 2, buyer2);
        const expAddr = itemAddress(IC, hExp, s.collection);
        await probe('live, 1y term', expAddr);
        s.bc.now! += YEAR + 10;
        await probe('EXPIRED, inside 90d grace', expAddr, { transferFrom: buyer2 });
        // a SECOND name, taken past grace without an intervening sale, so the
        // transfer attempt below comes from the true owner
        const { h: hLapse } = await register(s, '🦄🐸', 2, buyer2);
        const lapseAddr = itemAddress(IC, hLapse, s.collection);
        s.bc.now! += GRACE + YEAR + 10;
        await probe('LAPSED, past grace (owner still reported)', lapseAddr, { transferFrom: buyer2 });
        // and the same name re-registered by somebody else afterwards
        const { h: hRe, r: rRe } = await register(s, '🦄🐸', 2, buyer);
        console.log('\n### re-registration of a lapsed name exit =', exitOrRefusal(rRe, s.registrar));
        await probe('LAPSED then RE-REGISTERED by a new buyer', lapseAddr);

        // ---------------------------------------------------------------- 12. mid-auction
        const s3 = await deployStack({});
        await wire(s3);
        const bidder = await s3.bc.treasury('bidder');
        const hAuc = regNameHash('🦄');
        const cAuc = uriSuffixCell('🦄');
        await s3.admin.send({ to: s3.registrar, value: GRAM('1'),
            body: startAuctionBody({ nameHash: hAuc, emojiCount: 1, numYears: 1,
                startBid: toNano('150'), duration: 86400, name: '🦄', content: cAuc,
                signature: attest(hAuc, 1, cAuc, s3.signer.secretKey, sigUntil(s3.bc), s3.registrar,
                                  s3.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        await bidder.send({ to: s3.registrar, value: toNano('151'), body: placeBidBody(hAuc) });
        const aucAddr = itemAddress(IC, hAuc, s3.collection);
        {
            const st = await readNftDataStrict(s3.bc, aucAddr);
            const le = await readNftDataLenient(s3.bc, aucAddr);
            const has = await num(s3.bc, s3.registrar, 'hasAuction', [hAuc]);
            const avail = await num(s3.bc, s3.registrar, 'isAvailable', [hAuc]);
            rows.push({
                state: `MID-AUCTION (hasAuction=${has}, isAvailable=${avail})`,
                strict: st.ok ? 'OK' : 'THROW: ' + st.error,
                lenient: le.ok ? `OK init=${le.value.init}` : 'THROW: ' + le.error,
                owner: le.ok ? short(le.value.owner) : 'n/a', content: 'n/a', transferable: 'n/a',
            });
        }

        // ---------------------------------------------------------------- collection level
        console.log('\n=== COLLECTION-LEVEL READS ===');
        const cd = await readCollectionData(s.bc, s.collection);
        console.log('get_collection_data :', cd.ok
            ? `nextItemIndex=${cd.value.nextItemIndex} owner=${short(cd.value.owner)} content=${JSON.stringify(parseTep64(cd.value.content))}`
            : 'THROW: ' + cd.error);
        const rp = await readRoyalty(s.bc, s.collection);
        console.log('royalty_params      :', rp.ok ? `${rp.value.num}/${rp.value.den} -> ${short(rp.value.dest)}` : 'THROW: ' + rp.error);
        const abi = await readNftAddressByIndex(s.bc, s.collection, hFresh);
        console.log('get_nft_address_by_index matches itemAddress():',
            abi.ok && abi.value.equals(fresh));

        // ---------------------------------------------------------------- print
        console.log('\n\n=== TEP-62 READER CONFORMANCE MATRIX ===');
        for (const r of rows) {
            console.log(`\n  STATE   : ${r.state}`);
            console.log(`  strict  : ${r.strict}`);
            console.log(`  lenient : ${r.lenient}`);
            console.log(`  owner   : ${r.owner}`);
            console.log(`  content : ${r.content}`);
            console.log(`  transfer: ${r.transferable}`);
        }
        expect(rows.length).toBeGreaterThan(8);
    });
});
