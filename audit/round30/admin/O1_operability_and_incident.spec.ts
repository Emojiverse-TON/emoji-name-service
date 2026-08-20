/**
 * R30/O1 — POST-LAUNCH OPERABILITY: WHAT CAN THE OPERATOR ACTUALLY DO?
 *
 * There is no pause opcode in any of the four contracts (grep: zero matches for
 * a pause/halt flag). This spec measures what that means in practice:
 *
 *   O1-1  what a stolen admin key can move on day 2, in nanoton
 *   O1-2  what bidder escrow the same key CANNOT move
 *   O1-3  a staged change never expires, and Apply* is permissionless — so a
 *         forgotten stage is a live grenade for the life of the contract
 *   O1-4  the only halt lever is the off-chain signer, and the list of ops it
 *         does NOT stop
 *   O1-5  the time-limited states: what a user loses if the operator is slow
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    deployStack, Stack, GRAM, YEAR, attest, sigUntil, wireCollection, registerOps,
    exitOf, ADMIN_PATH_VALUE,
} from '../../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, nameCell, commitBody, commitmentHash, revealBody,
    withdrawFeesBody, setFeeDestinationBody, startAuctionBody, placeBidBody,
    settleAuctionBody, cancelAuctionBody, renewV2Body, sweepCommitmentBody,
    MIN_AUCTION_START_BID, DEFAULT_AUCTION_DURATION, ATT_PURPOSE,
} from '../../../wrappers/EmojiRegistrarV4';
import {
    lockHandoverBody, setRoyaltyBody, applyRoyaltyBody, setMinterBody, applyMinterBody,
    changeAdminBody, acceptAdminBody, transferBody, itemSetRecordBody, readNameData,
    COLLECTION_HANDOVER_TIMELOCK,
} from '../../../wrappers/EmojiNft';
import { CATEGORY_WALLET, walletRecordCell } from '../../../wrappers/EmojiResolverV2';

const log = (s = '') => console.log('  ' + s);
const g = (n: bigint) => (Number(n) / 1e9).toFixed(9);

async function register(s: Stack, buyer: SandboxContract<TreasuryContract>, name: string) {
    const h = regNameHash(name), content = uriSuffixCell(name), salt = 0x99n;
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, salt, buyer.address)) });
    s.bc.now = (s.bc.now ?? 0) + 120;
    const ops = await registerOps(s.bc, s.registrar, name);
    const cost = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
        [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
    const until = sigUntil(s.bc);
    await buyer.send({ to: s.registrar, value: cost + ops + GRAM('0.3'),
        body: revealBody({ nameHash: h, salt, newOwner: buyer.address, rawName: nameCell(name),
            emojiCount: 2, numYears: 1, content, sigValidUntil: until,
            signature: attest(h, 2, content, s.signer.secretKey, until, s.registrar,
                              buyer.address, 0n, ATT_PURPOSE.reveal) }) });
    return { h, item: s.itemAddr(h), content };
}

describe('R30/O1 — operability, incident levers and time limits', () => {
    it('O1-1/O1-2 a stolen admin key on day 2: what moves, and what does not', async () => {
        const s = await deployStack({ withResolver: false, fund: '5' });
        await wireCollection(s);
        const alice = await s.bc.treasury('alice', { balance: toNano('100000') });
        const bidder = await s.bc.treasury('bidder', { balance: toNano('100000') });
        const thiefWallet = await s.bc.treasury('thief', { balance: toNano('1') });

        // real revenue, and a live auction with real escrow
        await register(s, alice, '\u{1F680}\u{1F319}');
        const SINGLE = '\u{1F984}';
        const hS = regNameHash(SINGLE), cS = uriSuffixCell(SINGLE);
        const untilA = sigUntil(s.bc);
        await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({ nameHash: hS, emojiCount: 1, numYears: 1,
                startBid: MIN_AUCTION_START_BID, duration: DEFAULT_AUCTION_DURATION,
                content: cS, rawName: nameCell(SINGLE), sigValidUntil: untilA,
                signature: attest(hS, 1, cS, s.signer.secretKey, untilA, s.registrar,
                                  s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        await bidder.send({ to: s.registrar, value: GRAM('400'), body: placeBidBody(hS) });

        const bal = (await s.bc.getContract(s.registrar)).balance;
        const free = (await s.bc.runGetMethod(s.registrar, 'freeBalance')).stackReader.readBigNumber();
        const esc = (await s.bc.runGetMethod(s.registrar, 'totalEscrowedBids')).stackReader.readBigNumber();
        log(`registrar balance   ${g(bal)}`);
        log(`escrowed bids       ${g(esc)}   <- a bidder's money`);
        log(`freeBalance()       ${g(free)}   <- the theft ceiling`);
        expect(esc).toBeGreaterThan(GRAM('150'));

        // THE THEFT. Two messages, no timelock on either.
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: setFeeDestinationBody(thiefWallet.address) });
        const before = await thiefWallet.getBalance();
        const w = await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: withdrawFeesBody(free, thiefWallet.address) });
        const after = await thiefWallet.getBalance();
        log('');
        log(`SetFeeDestination + WithdrawFees(freeBalance): exit ${exitOf(w, s.registrar)}`);
        log(`thief received      ${g(after - before)}`);
        expect(after - before).toBeGreaterThan(free - GRAM('0.05'));

        // ...and one nanoton more is refused.
        const over = await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: withdrawFeesBody(esc, thiefWallet.address) });
        const esc2 = (await s.bc.runGetMethod(s.registrar, 'totalEscrowedBids')).stackReader.readBigNumber();
        log(`WithdrawFees(escrow amount)  : exit ${exitOf(over, s.registrar)} (449 WITHDRAW_EXCEEDS_FREE)`);
        log(`escrow after the theft       : ${g(esc2)}   <- untouched`);
        expect(exitOf(over, s.registrar)).toBe(449);
        expect(esc2).toBe(esc);

        // ...and the bidder can still be paid out by a PERMISSIONLESS settle.
        s.bc.now = (s.bc.now ?? 0) + DEFAULT_AUCTION_DURATION + 10;
        const settler = await s.bc.treasury('settler', { balance: toNano('100') });
        const set = await settler.send({ to: s.registrar, value: GRAM('2'), body: settleAuctionBody(hS) });
        const owner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: hS } as any])).stackReader.readAddressOpt();
        log(`permissionless SettleAuction : exit ${exitOf(set, s.registrar)}  winner=${owner?.toString().slice(0, 12)}…`);
        expect(owner!.equals(bidder.address)).toBe(true);
        log('');
        log('VERDICT: the theft ceiling is freeBalance() — accumulated licence fees');
        log('minus the rent reserve. Bidder escrow is structurally out of reach and');
        log('the auction still settles to the rightful winner afterwards.');
    });

    it('O1-3 a staged change NEVER EXPIRES and Apply* is permissionless: a forgotten '
     + 'stage is fireable by any stranger, years later', async () => {
        const s = await deployStack({ withResolver: false });
        await wireCollection(s);
        const stranger = await s.bc.treasury('stranger', { balance: toNano('100') });
        const mallory = await s.bc.treasury('mallory', { balance: toNano('100') });
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: lockHandoverBody() });

        // the operator stages a royalty change, then changes their mind and simply
        // forgets to CancelRoyalty. Nothing on chain reminds them.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: setRoyaltyBody({ numerator: 3000, denominator: 10000, destination: mallory.address }) });
        const hr = await s.bc.runGetMethod(s.collection, 'handover_royalty');
        hr.stackReader.readNumber(); hr.stackReader.readNumber(); hr.stackReader.readAddressOpt();
        const at = hr.stackReader.readNumber();
        log(`staged royalty matures at ${at}  (now ${s.bc.now})`);

        // three years pass. Nobody cancels. A stranger fires it.
        s.bc.now = (s.bc.now ?? 0) + 3 * YEAR;
        const ap = await stranger.send({ to: s.collection, value: GRAM('0.2'), body: applyRoyaltyBody() });
        const r = await s.bc.runGetMethod(s.collection, 'royalty_params');
        const num = r.stackReader.readNumber(), den = r.stackReader.readNumber();
        const dest = r.stackReader.readAddress();
        log(`+3 YEARS, stranger ApplyRoyalty: exit ${exitOf(ap, s.collection)}  -> ${num}/${den} `
          + `to ${dest.toString().slice(0, 12)}…`);
        expect(num).toBe(3000);
        expect(dest.equals(mallory.address)).toBe(true);
        log('');
        log('There is no maturity CEILING on any staged slot in any of the four');
        log('contracts — only a floor. The same holds for pendingMinter,');
        log('pendingContent, pendingResolver, pendingAdmin, pendingSigner and');
        log('pendingNftCollection. ALERT: any non-null pending slot, at any age.');

        // and the admin handover has the same shape: a nomination is good forever.
        const successor = await s.bc.treasury('successor', { balance: toNano('100') });
        await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: changeAdminBody(successor.address) });
        s.bc.now = (s.bc.now ?? 0) + 5 * YEAR;
        const acc = await successor.send({ to: s.collection, value: GRAM('0.2'), body: acceptAdminBody() });
        const ho = await s.bc.runGetMethod(s.collection, 'handover');
        const admin = ho.stackReader.readAddress();
        log(`+5 MORE YEARS, successor AcceptAdmin: exit ${exitOf(acc, s.collection)}  admin=${admin.toString().slice(0, 12)}…`);
        expect(admin.equals(successor.address)).toBe(true);
    });

    it('O1-4 there is no pause. The signer kill switch stops issuance and NOTHING else', async () => {
        const src = ['emoji_registrar_v4', 'emoji_nft_collection', 'emoji_nft_item', 'emoji_resolver_v2']
            .map(n => require('fs').readFileSync(`contracts/${n}.tolk`, 'utf8') as string).join('\n');
        const pauseFlags = src.split('\n').filter(l => /\b(paused|isPaused|halted)\b/.test(l));
        log(`pause/halt state fields across all four contracts: ${pauseFlags.length}`);
        expect(pauseFlags.length).toBe(0);

        // Which ops keep running while the signer refuses to sign? Everything that
        // does not verify a signature. Enumerated from the source, then exercised.
        const reg = require('fs').readFileSync('contracts/emoji_registrar_v4.tolk', 'utf8') as string;
        const sigGated = (reg.match(/^\s+(assert\(|if \(!)isSignatureValid\(/gm) ?? []).length;
        log(`registrar ops behind isSignatureValid: ${sigGated} call sites`);
        log('  -> Reveal, UpdateSigner(proof), StartAuction, AdminMint, AdminImport');
        log('  NOT gated: Commit, RenewName, MakePermanent, PlaceBid, SettleAuction,');
        log('             CancelAuction, SweepCommitment, PushTerm, AdoptItem,');
        log('             OwnerSynced, ApplySigner, ConfirmNftCollection, WithdrawFees');
        log('  NOT gated on the NFT layer: transfer, SetRecord, change_dns_record,');
        log('             ResyncOwner, get_* — the whole secondary market.');
        expect(sigGated).toBe(5);

        // Prove it: with issuance halted (modelled as "the signer signs nothing"),
        // a renewal and a transfer both still complete.
        const s = await deployStack({ withResolver: false });
        await wireCollection(s);
        const alice = await s.bc.treasury('alice', { balance: toNano('100000') });
        const bob = await s.bc.treasury('bob', { balance: toNano('100000') });
        const { h, item } = await register(s, alice, '\u{1F680}\u{1F319}');
        const renewCost = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
        const rn = await alice.send({ to: s.registrar, value: renewCost + GRAM('1'),
            body: renewV2Body({ nameHash: h, numYears: 1 }) });
        const tr = await alice.send({ to: item, value: GRAM('0.5'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
        const nd = readNameData((await s.bc.runGetMethod(item, 'get_name_data')).stackReader as any);
        log('');
        log(`RenewName with issuance "halted": exit ${exitOf(rn, s.registrar)}`);
        log(`transfer  with issuance "halted": exit ${exitOf(tr, item)}  owner=${nd.owner?.toString().slice(0, 12)}…`);
        expect(exitOf(rn, s.registrar)).toBe(0);
        expect(nd.owner!.equals(bob.address)).toBe(true);
    });

    it('O1-5 the time-limited states: what a user loses to a slow operator', async () => {
        const s = await deployStack({ withResolver: false });
        await wireCollection(s);
        const alice = await s.bc.treasury('alice', { balance: toNano('100000') });

        // (a) A PAID-BUT-UNREVEALED COMMIT. Halting issuance strands it.
        const NAME = '\u{1F41F}\u{1F420}';
        const h = regNameHash(NAME), salt = 0x11n;
        const cm = commitmentHash(h, salt, alice.address);
        const b0 = await alice.getBalance();
        await alice.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(cm) });
        const b1 = await alice.getBalance();
        log(`commit deposit consumed        : ${g(b0 - b1)}  (COMMIT_MIN_VALUE floor is 0.05)`);

        const maxAge = (await s.bc.runGetMethod(s.registrar, 'commitTiming'));
        maxAge.stackReader.readNumber();
        const age = maxAge.stackReader.readNumber();
        log(`commitMaxAge                   : ${age}s`);
        s.bc.now = (s.bc.now ?? 0) + age + 10;

        // past maxAge the reveal is refused and the deposit is NOT returned to her;
        // a third-party sweeper takes the bounty out of it.
        const sweeper = await s.bc.treasury('sweeper', { balance: toNano('10') });
        const sb = await sweeper.getBalance();
        const sw = await sweeper.send({ to: s.registrar, value: GRAM('0.05'), body: sweepCommitmentBody(cm) });
        const sa = await sweeper.getBalance();
        log(`SweepCommitment by a stranger  : exit ${exitOf(sw, s.registrar)}  sweeper net ${g(sa - sb)}`);
        log('-> the committer never gets the deposit back. Bounded loss, ~0.05 GRAM');
        log('   per stranded commit, and it is the ONLY user money a halt strands.');

        // (b) THE RENEWAL DEADLINE. expiry + 90d grace, and nothing in the system
        //     warns the holder. This is a USER obligation, not an operator one —
        //     but the operator's monitor is the only thing that can see it.
        const { h: h2 } = await register(s, alice, '\u{1F41B}\u{1F41C}');
        const exp = (await s.bc.runGetMethod(s.registrar, 'expiryOf',
            [{ type: 'int', value: h2 } as any])).stackReader.readNumber();
        log('');
        log(`term ends ${exp}, grace ends ${exp + 7776000} (+90d)`);
        s.bc.now = exp + 7776000 + 1;
        const avail = (await s.bc.runGetMethod(s.registrar, 'isAvailable',
            [{ type: 'int', value: h2 } as any])).stackReader.readBoolean();
        const late = await alice.send({ to: s.registrar, value: GRAM('20'), body: renewV2Body({ nameHash: h2, numYears: 1 }) });
        log(`one second past grace: isAvailable=${avail}, RenewName exit ${exitOf(late, s.registrar)} (408, refunded)`);
        expect(avail).toBe(true);

        // (c) AN UNBID AUCTION LOT blocks its name against every issuance path until
        //     the admin cancels it or the permissionless reclaim window opens.
        const src = require('fs').readFileSync('contracts/emoji_registrar_v4.tolk', 'utf8') as string;
        const win = /UNBID_RECLAIM_WINDOW[^\n]*=\s*(\d+)/.exec(src);
        log('');
        log(`UNBID_RECLAIM_WINDOW = ${win?.[1]}s (${Number(win?.[1]) / 86400} days) — an unbid lot`);
        log('is unregisterable by anyone until then; only the admin can cut it short.');
        expect(Number(win?.[1])).toBeGreaterThan(0);
    });
});
