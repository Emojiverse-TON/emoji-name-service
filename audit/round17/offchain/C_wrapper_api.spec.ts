// R17-OFFCHAIN-C. THE WRAPPERS AS A PUBLIC LIBRARY.
//
// Audited the way an integrator's dependency-review would: wrong defaults,
// silently-ignored arguments, bodies the contract rejects, module-level mutable
// state, and functions that behave differently on a second call.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, toNano, contractAddress } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import { readFileSync } from 'fs';
import {
    deployStack, GRAM, YEAR, ITEM_CODE, regNameHash, uriSuffixCell, register, wire, num,
} from './_states';
import {
    itemAddress, transferBody, mintBody, initOrReassignBody, itemUpdateExpiryBody,
    updateExpiryBody, itemSetRecordBody, snakeCell, offchainContentCell, uriPrefixCell,
    collectionStorageCell, Err, GRACE_PERIOD, COLLECTION_HANDOVER_TIMELOCK, Op,
} from '../../../wrappers/EmojiNft';
import {
    withdrawFeesBody, setFeeDestinationBody, revealBody, commitBody, commitmentHash,
    signAttestationV2, attestationHashV2, attestedSigValidUntil, defaultSigValidUntil,
    setAttestationClock, attestationNow, SIG_WINDOW_DEFAULT, ATT_PURPOSE,
    RENEWAL_PRICES, TIER_NAMES, MIN_AUCTION_START_BID, DEFAULT_PERMANENT_PRICE,
    PUSH_TERM_MIN_VALUE, ADOPT_ITEM_MIN_VALUE, nameCell, tep64ValueCell,
    DEFAULT_ADMIN_TIMELOCK, encodeUriSuffix, pricesCell, DEFAULT_PRICES,
} from '../../../wrappers/EmojiRegistrarV4';
import { attest, sigUntil, exitOrRefusal, registerOps, MAX_SIG_WINDOW } from '../../../tests/_fixture';
import { toInternalName, resolve, CATEGORY_WALLET_HEX, DNS_NEXT_RESOLVER_TAG } from '../../../wrappers/tonDnsClient';
import { readNftDataLenient, readCollectionData, parseTep64, short } from './_reader';

describe('R17-OC-C1 — arguments the contract ignores', () => {
    it('withdrawFeesBody(amount, to): `to` is a required argument the chain never reads', async () => {
        const s = await deployStack({});
        const attacker = await s.bc.treasury('attacker');
        const feeDest = (await s.bc.runGetMethod(s.registrar, 'feeDestination', []))
            .stackReader.readAddress();
        const before = (await s.bc.getContract(attacker.address)).balance;
        const fdBefore = (await s.bc.getContract(feeDest)).balance;
        const body = withdrawFeesBody(GRAM('1'), attacker.address);
        // what the wrapper actually serialises
        const sl = body.beginParse();
        console.log('  body: op=0x' + sl.loadUint(32).toString(16), 'qid=' + sl.loadUint(64),
                    'amount=' + sl.loadCoins(), 'trailing bits=' + sl.remainingBits,
                    '(the `to` address)');
        const r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body });
        const after = (await s.bc.getContract(attacker.address)).balance;
        const fdAfter = (await s.bc.getContract(feeDest)).balance;
        console.log('  registrar exit          :', exitOrRefusal(r, s.registrar));
        console.log('  `to` (attacker) delta   :', (after - before).toString(), 'nanoton');
        console.log('  feeDestination delta    :', (fdAfter - fdBefore).toString(), 'nanoton');
        console.log('  => the argument is inert; the payout goes to cfg.feeDestination.');

        // WithdrawFees is op 0x00000004. Does the wire format need `to` at all?
        const bare = beginCell().storeUint(0x00000004, 32).storeUint(0n, 64).storeCoins(GRAM('0.5')).endCell();
        const r2 = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: bare });
        console.log('  body with NO `to` field :', 'exit', exitOrRefusal(r2, s.registrar),
                    `(${bare.bits.length} bits)`);
        const junk = beginCell().storeUint(0x00000004, 32).storeUint(0n, 64).storeCoins(GRAM('0.5'))
            .storeUint(0, 800).endCell();
        const r3 = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: junk });
        console.log('  body with 800 junk bits :', 'exit', exitOrRefusal(r3, s.registrar),
                    `(${junk.bits.length} bits)`);
        expect(after - before).toBeLessThan(GRAM('1'));
    });

    it('revealBody with neither `name` nor `rawName` silently mints an EMPTY name cell', () => {
        const b = revealBody({
            nameHash: 1n, salt: 2n, emojiCount: 2, numYears: 1,
            newOwner: new Address(0, Buffer.alloc(32, 1)), content: uriSuffixCell('🚀🌙'),
            signature: Buffer.alloc(64), sigValidUntil: 0,
        });
        const raw = b.refs[1];
        console.log('  rawName ref bits =', raw.bits.length, ' refs =', raw.refs.length,
                    ' (nameCell(p.name ?? "") -> the empty string)');
        expect(raw.bits.length).toBe(0);
    });
});

describe('R17-OC-C2 — module-level mutable state', () => {
    it('_lastAttested: interleaving two signatures makes the SECOND body carry the FIRST window', () => {
        setAttestationClock(1_800_000_000);
        const kp = keyPairFromSeed(Buffer.alloc(32, 7));
        const reg = new Address(0, Buffer.alloc(32, 9));
        const c = uriSuffixCell('🚀🌙');

        // A signer service handling two requests, one with an explicit window.
        const sigA = signAttestationV2(1n, 2, c, kp.secretKey, undefined as any, reg, reg);
        const wA = attestedSigValidUntil();
        const sigB = signAttestationV2(2n, 2, c, kp.secretKey, 1_800_000_099, reg, reg);   // explicit
        const wAfterB = attestedSigValidUntil();
        console.log('  window committed by A          :', wA);
        console.log('  attestedSigValidUntil() after B:', wAfterB, ' <- B\'s window, globally');
        // Now build A's BODY (the common pattern: sign everything, then build bodies)
        const bodyA = revealBody({ nameHash: 1n, salt: 0n, emojiCount: 2, numYears: 1,
            newOwner: reg, name: '🚀🌙', content: c, signature: sigA });
        const s = bodyA.beginParse(); s.loadUint(32); s.loadUint(64); s.loadUint(256); s.loadUint(256);
        s.loadUint(16); s.loadUint(16);
        const carried = s.loadUint(64);
        console.log('  body A carries sigValidUntil   :', carried);
        console.log('  A signed                       :', wA);
        console.log('  MATCH:', carried === wA, ' -> a mismatch is on-chain exit 402 (bad signature)');
        expect(carried).not.toBe(wA);
    });

    it('_lastAttested, the PURE-DEFAULT batch case the docstring claims to solve', () => {
        let clock = 1_800_000_000;
        setAttestationClock(() => clock);
        const kp = keyPairFromSeed(Buffer.alloc(32, 7));
        const reg = new Address(0, Buffer.alloc(32, 9));
        const c = uriSuffixCell('🚀🌙');
        // a signer service signing two requests one second apart, both defaulted
        const sigA = signAttestationV2(1n, 2, c, kp.secretKey, defaultSigValidUntil(), reg, reg);
        const windowA = attestedSigValidUntil();
        clock += 1;
        const sigB = signAttestationV2(2n, 2, c, kp.secretKey, defaultSigValidUntil(), reg, reg);
        const windowB = attestedSigValidUntil();
        // ...then the caller builds the bodies, as every example in the repo does
        const bodyOf = (sig: Buffer, h: bigint) => {
            const b = revealBody({ nameHash: h, salt: 0n, emojiCount: 2, numYears: 1,
                newOwner: reg, name: '🚀🌙', content: c, signature: sig });
            const s2 = b.beginParse(); s2.loadUint(32); s2.loadUint(64); s2.loadUint(256);
            s2.loadUint(256); s2.loadUint(16); s2.loadUint(16);
            return s2.loadUint(64);
        };
        console.log('  A signed for', windowA, '- body A carries', bodyOf(sigA, 1n));
        console.log('  B signed for', windowB, '- body B carries', bodyOf(sigB, 2n));
        console.log('  A matches:', bodyOf(sigA, 1n) === windowA, '  B matches:', bodyOf(sigB, 2n) === windowB);
        console.log('  one second of clock drift between two signings is enough; the chain');
        console.log('  re-derives the hash from the body field and answers 402.');
        expect(bodyOf(sigA, 1n)).not.toBe(windowA);
        setAttestationClock(null);
    });

    it('setAttestationClock is a single global: a second chain silently repoints the first', async () => {
        const s1 = await deployStack({});
        const before = attestationNow();
        const s2 = await deployStack({});
        s2.bc.now = 1_900_000_000;
        setAttestationClock(s2.bc);
        console.log('  attestationNow() now follows the SECOND chain:', attestationNow(),
                    '(was', before, ')');
        console.log('  default window vs chain-1 ceiling: over by',
                    defaultSigValidUntil() - (s1.bc.now! + MAX_SIG_WINDOW), 'seconds');
        expect(attestationNow()).toBe(1_900_000_000);
    });
});

describe('R17-OC-C3 — defaults that build a body the contract rejects, or a wrong state', () => {
    it('transferBody({conformant:false}) with no payload -> 708 ERR_NO_FORWARD_PAYLOAD', async () => {
        const s = await deployStack({});
        await wire(s);
        const buyer = await s.bc.treasury('buyer');
        const market = await s.bc.treasury('market');
        const { h } = await register(s, '🐶🐱', 2, buyer);
        const item = itemAddress(ITEM_CODE(), h, s.collection);
        for (const conformant of [false, true]) {
            const body = transferBody({ newOwner: market.address, conformant });
            const r = await buyer.send({ to: item, value: GRAM('1'), body });
            let exit: any;
            for (const t of r.transactions)
                if (t.address?.toString(16).padStart(64, '0') === item.hash.toString('hex'))
                    exit = (t.description as any)?.computePhase?.exitCode;
            console.log(`  conformant=${String(conformant).padEnd(5)} bodyBits=${body.bits.length} -> item exit ${exit}`);
        }
    });

    it('initOrReassignBody defaults emojiCount to 2 — a wrong TIER, silently', () => {
        const b = initOrReassignBody({ owner: new Address(0, Buffer.alloc(32, 1)),
            expiresAt: 0, individualContent: uriSuffixCell('🚀') });
        const s = b.beginParse(); s.loadUint(32); s.loadUint(64); s.loadAddress(); s.loadUint(32); s.loadBit();
        console.log('  default emojiCount =', s.loadUint(8), ' (mintBody defaults it to 0, the collection to msg value)');
        console.log('  TIER_NAMES[2] =', TIER_NAMES[2], '- a 1-emoji name written as Legendary is unfixable:');
        console.log('  MakePermanent requires emojiCount == 1 (ERR_PERMANENT_SINGLES_ONLY).');
        expect(s).toBeTruthy();
    });

    it('assertDeployableCollection validates commonContent but NOT collectionContent', async () => {
        const admin = new Address(0, Buffer.alloc(32, 0xab));
        const bad = collectionStorageCell({
            admin, minter: admin, itemCode: ITEM_CODE(),
            // the exact V7-31 mistake, on the OTHER field: no TEP-64 tag
            collectionContent: snakeCell('https://emojiverse.example/collection.json'),
            commonContent: uriPrefixCell('https://emojiverse.example/item/'),
            royalty: { numerator: 5, denominator: 100, destination: admin },
        });
        console.log('  builder accepted an untagged collectionContent: cell bits', bad.bits.length);
        const cc = bad.refs[1];
        console.log('  get_collection_data would return it VERBATIM ->',
                    JSON.stringify(parseTep64(cc)));
        // and the tagged-with-the-WRONG-tag variant
        const worse = collectionStorageCell({
            admin, minter: admin, itemCode: ITEM_CODE(),
            collectionContent: tep64ValueCell('https://emojiverse.example/collection.json'),
            commonContent: uriPrefixCell('https://emojiverse.example/item/'),
            royalty: { numerator: 5, denominator: 100, destination: admin },
        });
        console.log('  0x00-tagged (onchain dict tag on an offchain URI) ->',
                    JSON.stringify(parseTep64(worse.refs[1])));
        console.log('  Both deploy. Only `offchainContentCell` is correct, and nothing enforces it.');
    });

    it('Err map in wrappers/EmojiNft.ts publishes THREE colliding codes', () => {
        console.log('  Err =', JSON.stringify(Err));
        const byCode: Record<number, string[]> = {};
        for (const [k, v] of Object.entries(Err)) (byCode[v as number] ??= []).push(k);
        for (const [code, names] of Object.entries(byCode))
            if (names.length > 1) console.log(`  code ${code} -> ${names.join(' / ')}   <-- ambiguous`);
        console.log('  A front end translating an exit code with this map picks whichever');
        console.log('  key it happened to look up first.');
    });
});

describe('R17-OC-C4 — mirrored constants vs the contracts', () => {
    it('every constant the wrappers publish, checked against the source', () => {
        const item = readFileSync('contracts/emoji_nft_item.tolk', 'utf8');
        const reg = readFileSync('contracts/emoji_registrar_v4.tolk', 'utf8');
        const col = readFileSync('contracts/emoji_nft_collection.tolk', 'utf8');
        const grab = (src: string, name: string) => {
            const m = src.match(new RegExp(`const\\s+${name}\\s*(?::\\s*\\w+)?\\s*=\\s*([0-9_]+)`));
            return m ? Number(m[1].replace(/_/g, '')) : null;
        };
        const rows: [string, number | string, number | string | null][] = [
            ['EmojiNft.GRACE_PERIOD', GRACE_PERIOD, grab(item, 'GRACE_PERIOD')],
            ['EmojiNft.COLLECTION_HANDOVER_TIMELOCK', COLLECTION_HANDOVER_TIMELOCK, grab(col, 'HANDOVER_TIMELOCK')],
            ['Reg.MIN_AUCTION_START_BID', Number(MIN_AUCTION_START_BID), grab(reg, 'MIN_AUCTION_START_BID')],
            ['Reg.RENEWAL_PRICES[1]', Number(RENEWAL_PRICES[1]), grab(reg, 'RENEW_1')],
            ['Reg.RENEWAL_PRICES[2]', Number(RENEWAL_PRICES[2]), grab(reg, 'RENEW_2')],
            ['Reg.RENEWAL_PRICES[3]', Number(RENEWAL_PRICES[3]), grab(reg, 'RENEW_3')],
            ['Reg.RENEWAL_PRICES[4]', Number(RENEWAL_PRICES[4]), grab(reg, 'RENEW_4')],
            ['Reg.RENEWAL_PRICES[5]', Number(RENEWAL_PRICES[5]), grab(reg, 'RENEW_5')],
            ['Reg.RENEWAL_PRICES[6]', Number(RENEWAL_PRICES[6]), grab(reg, 'RENEW_6_7')],
            ['Reg.DEFAULT_ADMIN_TIMELOCK', DEFAULT_ADMIN_TIMELOCK, grab(reg, 'DEFAULT_TIMELOCK')],
            ['Reg.PUSH_TERM_MIN_VALUE', Number(PUSH_TERM_MIN_VALUE),
                (grab(reg, 'EXPIRY_VALUE') ?? 0) + (grab(reg, 'PUSH_TERM_GAS') ?? 0)],
            ['Reg.ADOPT_ITEM_MIN_VALUE', Number(ADOPT_ITEM_MIN_VALUE),
                (grab(reg, 'MINT_VALUE') ?? 0) + (grab(reg, 'PUSH_TERM_GAS') ?? 0)],
            ['fixture MAX_SIG_WINDOW', MAX_SIG_WINDOW, grab(reg, 'MAX_SIG_WINDOW')],
        ];
        console.log('\n  wrapper constant                        wrapper        contract');
        for (const [k, w, c] of rows) {
            const bad = c === null ? '  (source pattern not found)' : (Number(w) === Number(c) ? '' : '   <-- MISMATCH');
            console.log(`  ${k.padEnd(38)} ${String(w).padStart(13)}  ${String(c).padStart(13)}${bad}`);
        }
    });
});

describe('R17-OC-C5 — tonDnsClient as a handed-over library', () => {
    it('a fully-qualified name (trailing dot) double-prepends the self byte', () => {
        for (const n of ['🚀🌙.emoji', '🚀🌙.emoji.', '🚀🌙.emojiverse.ton', '.emoji', '']) {
            const b = toInternalName(n);
            const prepended = b.length < 127 ? Buffer.concat([Buffer.from([0]), b]) : b;
            console.log(`  ${JSON.stringify(n).padEnd(24)} internal=${JSON.stringify(b.toString('utf8'))} ` +
                        `-> query=${JSON.stringify(prepended.toString('utf8'))} (${prepended.length} bytes)`);
        }
        console.log('  neither lowercased nor trailing-dot-normalised; both are legal DNS input.');
    });

    it('resolve() can never succeed for any category whose record is a next_resolver', async () => {
        const target = new Address(0, Buffer.alloc(32, 3));
        const rec = beginCell().storeUint(DNS_NEXT_RESOLVER_TAG, 16).storeAddress(target).endCell();
        const call = async (_a: string, _m: string, args: any) =>
            ({ bits: args.subdomain.length * 8, data: rec });
        const r = await resolve(call as any, 'EQAA', '🚀🌙.emoji',
            BigInt('0x' + require('crypto').createHash('sha256').update('dns_next_resolver').digest('hex')));
        console.log('  category=dns_next_resolver, terminal record=dns_next_resolver ->',
                    JSON.stringify({ ok: r.ok, reason: r.reason }));
        console.log('  `category` is a parameter but the terminal check is hardcoded to dns_smc_address.');
        expect(r.ok).toBe(false);
    });

    it('resolve() default maxHops=8 and the cycle guard, driven by a hostile resolver', async () => {
        let n = 0;
        const a1 = new Address(0, Buffer.alloc(32, 1));
        const call = async (_a: string, _m: string, args: any) => {
            n++;
            // shrink by exactly one byte each hop, pointing back and forth
            return { bits: 8, data: beginCell().storeUint(DNS_NEXT_RESOLVER_TAG, 16).storeAddress(a1).endCell() };
        };
        const r = await resolve(call as any, 'EQAA', '🚀🌙.emojiverse.ton');
        console.log('  hostile shrinking chain: hops taken =', n, ' reason =', JSON.stringify(r.reason));
        console.log('  worst case a wallet pays for one bad name:', n, 'RPC round-trips');
    });
});
