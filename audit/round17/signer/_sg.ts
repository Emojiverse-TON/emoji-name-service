// R17 "signer / attestation trust model" angle — shared harness.
// Additive only; nothing under contracts/, wrappers/, tests/ or scripts/ is touched.
//
// The whole point of this angle is that the attestation preimage must be
// reconstructed FROM THE CONTRACT SOURCE, not imported from the wrapper. So this
// file carries an INDEPENDENT implementation (`srcAttestationHash`,
// `srcRotationHash`) transcribed line-by-line out of emoji_registrar_v4.tolk,
// and the specs diff it against the wrapper's.
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, beginCell, Cell, Dictionary, toNano } from '@ton/core';
import { sign, signVerify, keyPairFromSeed, KeyPair } from '@ton/crypto';
import {
    deployStack, GRAM, YEAR, GRACE, ITEM_CODE, REG_CODE, COL_CODE, RES_CODE,
    exitOrRefusal, exitOf, rejectionReason, registerOps, attest, ATT_PURPOSE, sigUntil,
    regNameHash, nameCell, uriSuffixCell, Stack, MAX_SIG_WINDOW,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody,
    startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody,
    adminMintBody, adminImportBody, updateSignerBody, applySignerBody, cancelSignerBody,
    setNormalizationPolicyBody, lockNormalizationPolicyBody,
    signAttestationV2, attestationHashV2, signSignerRotation, signerRotationHash,
    setAttestationClock, defaultSigValidUntil, attestedSigValidUntil, attestationNow,
    SIG_WINDOW_DEFAULT, ATTESTATION_DOMAIN, ROTATION_DOMAIN, RegV4Op,
} from '../../../wrappers/EmojiRegistrarV4';
import { itemAddress, announceMinterBody } from '../../../wrappers/EmojiNft';

export {
    deployStack, GRAM, YEAR, GRACE, ITEM_CODE, REG_CODE, COL_CODE, RES_CODE,
    exitOrRefusal, exitOf, rejectionReason, registerOps, attest, ATT_PURPOSE, sigUntil,
    regNameHash, nameCell, uriSuffixCell, internal, itemAddress, MAX_SIG_WINDOW,
    commitBody, commitmentHash, revealBody, setNftCollectionBody,
    startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody,
    adminMintBody, adminImportBody, updateSignerBody, applySignerBody, cancelSignerBody,
    setNormalizationPolicyBody, lockNormalizationPolicyBody,
    signAttestationV2, attestationHashV2, signSignerRotation, signerRotationHash,
    setAttestationClock, defaultSigValidUntil, attestedSigValidUntil, attestationNow,
    SIG_WINDOW_DEFAULT, ATTESTATION_DOMAIN, ROTATION_DOMAIN, RegV4Op,
    sign, signVerify, keyPairFromSeed,
};
export type { Stack, KeyPair };

export const g = (v: bigint | undefined | null) =>
    v === undefined || v === null ? 'n/a' : (Number(v) / 1e9).toFixed(9);

// R23 — the pessimistic row, by name. Signature-path costs are bounded here at
// the expensive schedule so the bound holds on the live one. See
// tests/_chainfees.ts.
import { legacyFees } from '../../../tests/_chainfees';
export { legacyFees };

// ============================================================================
// THE PREIMAGE, TRANSCRIBED FROM contracts/emoji_registrar_v4.tolk:724-752
// ============================================================================
//
//   const ATTESTATION_DOMAIN: int = 0x454E5303;   // R24-1 bumped from 0x454E5301
//   const ROTATION_DOMAIN:    int = 0x454E5302;
//   const MAX_SIG_WINDOW:     int = 3600;
//   ATT_PURPOSE_REVEAL 1 / START_AUCTION 2 / ADMIN_MINT 3 / ADMIN_IMPORT 4
//
//   fun attestationHash(nameHash, emojiCount, contentHash, sigValidUntil,
//                       policyHash, purpose, boundSender): uint256 {
//       val domain = beginCell()
//           .storeUint(ATTESTATION_DOMAIN, 32)      <- 32 bits
//           .storeAddress(contract.getAddress())    <- 267 bits (MsgAddressInt std)
//           .storeUint(policyHash, 256)             <- 256 bits
//           .storeUint(purpose, 8)                  <- 8 bits
//           .storeAddress(boundSender)              <- 267 bits   R24-1
//           .endCell();                             <- 830 bits total (was 563)
//       return beginCell()
//           .storeUint(nameHash, 256)               <- 256 bits
//           .storeUint(emojiCount, 16)              <- 16 bits
//           .storeUint(contentHash, 256)            <- 256 bits
//           .storeUint(sigValidUntil, 64)           <- 64 bits
//           .storeRef(domain)                       <- 1 ref
//           .endCell().hash();                      <- CELL hash (repr hash), not slice_hash
//   }
export const SRC = {
    // R24-1: bumped 0x454E5301 -> 0x454E5303 in the same round that added the
    // payer binding, so a pre-R24 signature is dead rather than mis-scoped.
    ATTESTATION_DOMAIN: 0x454e5303,
    ROTATION_DOMAIN: 0x454e5302,
    MAX_SIG_WINDOW: 3600,
    PURPOSE: { reveal: 1, startAuction: 2, adminMint: 3, adminImport: 4 },
} as const;

/** Independent reconstruction of `attestationHash` from the contract source. */
export function srcAttestationDomainCell(registrar: Address, policyHash: bigint, purpose: number,
                                         boundSender: Address): Cell {
    return beginCell()
        .storeUint(SRC.ATTESTATION_DOMAIN, 32)
        .storeAddress(registrar)
        .storeUint(policyHash, 256)
        .storeUint(purpose, 8)
        .storeAddress(boundSender)          // R24-1, LAST — after `purpose`
        .endCell();
}
export function srcAttestationCell(nameHash: bigint, emojiCount: number, contentHash: bigint,
                                   sigValidUntil: number, registrar: Address,
                                   policyHash: bigint, purpose: number,
                                   boundSender: Address): Cell {
    return beginCell()
        .storeUint(nameHash, 256)
        .storeUint(emojiCount, 16)
        .storeUint(contentHash, 256)
        .storeUint(sigValidUntil, 64)
        .storeRef(srcAttestationDomainCell(registrar, policyHash, purpose, boundSender))
        .endCell();
}
export function srcAttestationHash(nameHash: bigint, emojiCount: number, content: Cell,
                                   sigValidUntil: number, registrar: Address,
                                   policyHash: bigint, purpose: number,
                                   boundSender: Address): Buffer {
    return srcAttestationCell(nameHash, emojiCount,
        BigInt('0x' + content.hash().toString('hex')), sigValidUntil, registrar,
        policyHash, purpose, boundSender).hash();
}
/** Sign with an independently reconstructed preimage. */
export function srcSign(sk: Buffer, nameHash: bigint, emojiCount: number, content: Cell,
                        sigValidUntil: number, registrar: Address,
                        policyHash: bigint, purpose: number, boundSender: Address): Buffer {
    return sign(srcAttestationHash(nameHash, emojiCount, content, sigValidUntil, registrar,
                                   policyHash, purpose, boundSender), sk);
}

/** Independent reconstruction of `signerRotationHash` (tolk:724-731). */
export function srcRotationHash(newKey: Buffer, registrar: Address): Buffer {
    return beginCell()
        .storeUint(SRC.ROTATION_DOMAIN, 32)
        .storeAddress(registrar)
        .storeUint(BigInt('0x' + newKey.toString('hex')), 256)
        .endCell().hash();
}

/**
 * The preimage EXACTLY AS PUBLISHED in docs/FRONTEND_TOUCHPOINTS.md §11.
 *
 * R24 REWROTE §11 AND THIS FUNCTION FOLLOWED IT. The doc used to publish
 *
 *   H( nameHash:256 ‖ emojiCount:16 ‖ contentHash:256 ‖ sigValidUntil:64
 *      ^[ 0x454E5301:32 ‖ registrarAddress ‖ normalizationPolicyHash:256 ] )
 *
 * — a domain cell with NO purpose byte (R16-11) and, since R24-1, no bound
 * sender and the wrong domain tag either. A signer built from it produced a hash
 * the chain rejected with 402 on all four doors, which A4 measured. §11 now
 * publishes the real preimage, so this reconstruction is built from the CORRECTED
 * doc and A4 is a regression pin that it stays correct: a doc-built signature has
 * to be ACCEPTED now, and any future drift in §11 turns this back into a 402.
 *
 * Kept as an INDEPENDENT transcription of the markdown rather than a call into
 * `srcAttestationHash` — the whole value of the pin is that it is a second
 * reading of the document, not a third reading of the code.
 */
export function docsAttestationHash(nameHash: bigint, emojiCount: number, content: Cell,
                                    sigValidUntil: number, registrar: Address,
                                    policyHash: bigint, purpose: number,
                                    boundSender: Address): Buffer {
    const domain = beginCell()
        .storeUint(0x454e5303, 32)          // §11: "0x454E5303:32"
        .storeAddress(registrar)            // §11: "registrarAddress (267)"
        .storeUint(policyHash, 256)         // §11: "normalizationPolicyHash:256"
        .storeUint(purpose, 8)              // §11: "purpose:8"
        .storeAddress(boundSender)          // §11: "boundSender (267)"
        .endCell();
    return beginCell()
        .storeUint(nameHash, 256)
        .storeUint(emojiCount, 16)
        .storeUint(BigInt('0x' + content.hash().toString('hex')), 256)
        .storeUint(sigValidUntil, 64)
        .storeRef(domain)
        .endCell().hash();
}

// ---------------------------------------------------------------- state probes
export async function num(bc: Blockchain, a: Address, m: string, args: bigint[] = []): Promise<bigint> {
    const r = await bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: v } as any)));
    return r.stackReader.readBigNumber();
}
export async function bal(bc: Blockchain, a: Address): Promise<bigint> {
    return (await bc.getContract(a)).balance;
}
export async function regOwner(bc: Blockchain, reg: Address, h: bigint): Promise<Address | null> {
    try {
        return (await bc.runGetMethod(reg, 'ownerOf', [{ type: 'int', value: h } as any]))
            .stackReader.readAddressOpt();
    } catch { return null; }
}
export async function isAvailable(bc: Blockchain, reg: Address, h: bigint): Promise<boolean> {
    const r = await bc.runGetMethod(reg, 'isAvailable', [{ type: 'int', value: h } as any]);
    return r.stackReader.readBoolean();
}
export async function stateHash(bc: Blockchain, a: Address): Promise<string> {
    const c = await bc.getContract(a);
    const st: any = c.accountState;
    if (!st || st.type !== 'active') return `nonactive:${st?.type ?? 'none'}`;
    return st.state.data!.hash().toString('hex');
}
export function phases(res: any, addr: Address) {
    const hex = addr.hash.toString('hex');
    const out: any[] = [];
    for (const t of res.transactions ?? []) {
        if (t.address?.toString(16).padStart(64, '0') !== hex) continue;
        const d: any = t.description;
        out.push({
            exit: d?.computePhase?.type === 'vm' ? d.computePhase.exitCode : undefined,
            aborted: !!d?.aborted,
            actionSuccess: d?.actionPhase?.success,
            actionResult: d?.actionPhase?.resultCode,
            skipped: d?.actionPhase?.skippedActions,
            sent: d?.actionPhase?.totalActions,
            bounced: !!(t.inMessage?.info as any)?.bounced,
            inValue: (t.inMessage?.info as any)?.value?.coins,
        });
    }
    return out;
}

// ---------------------------------------------------------------- flows
/**
 * R24-4. WIRING THE COLLECTION IS TWO MESSAGES NOW.
 *
 * `SetNftCollection` only STAGES the pointer (`Aux.pendingNftCollection`); the
 * live `cfg.nftCollection` is written only by a `ConfirmNftCollection` arriving
 * FROM the staged address, which is what the collection's own admin-only
 * `AnnounceMinter` emits (addressed to `storage.minter`). Until step 2 lands,
 * `nftCollection()` reads null and the registrar mints nothing — so every rig
 * that used to send one message has to send both.
 */
export async function wire(s: Stack) {
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    return s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
}

/** Commit only. Returns the salt used. */
export async function commit(s: Stack, h: bigint, who: SandboxContract<TreasuryContract>,
                             salt = 0x5a17n) {
    await who.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, salt, who.address)) });
    return salt;
}

/**
 * Reveal with a caller-supplied signature/params. Everything is explicit so a
 * spec can vary exactly one field and nothing else.
 */
export async function reveal(s: Stack, p: {
    who: SandboxContract<TreasuryContract>;
    name: string; nameHash?: bigint; salt?: bigint; emojiCount: number; numYears?: number;
    newOwner?: Address; referrer?: Address | null;
    sigValidUntil: number; content?: Cell; rawName?: Cell; signature: Buffer;
    value?: bigint; bounce?: boolean;
}) {
    const h = p.nameHash ?? regNameHash(p.name);
    const content = p.content ?? uriSuffixCell(p.name);
    const years = p.numYears ?? 1;
    const price = await num(s.bc, s.registrar, 'priceRegister', [BigInt(p.emojiCount), BigInt(years)]);
    const ops = await registerOps(s.bc, s.registrar, p.name);
    const value = p.value ?? (price + ops + GRAM('1'));
    return p.who.send({
        to: s.registrar, value, bounce: p.bounce ?? true,
        body: revealBody({
            nameHash: h, salt: p.salt ?? 0x5a17n, emojiCount: p.emojiCount, numYears: years,
            sigValidUntil: p.sigValidUntil,
            newOwner: p.newOwner ?? p.who.address, referrer: p.referrer ?? null,
            name: p.name, rawName: p.rawName, content, signature: p.signature,
        }),
    });
}

/** Full happy-path registration with a source-reconstructed signature. */
export async function register(s: Stack, name: string, count: number,
                               buyer: SandboxContract<TreasuryContract>, years = 1) {
    const h = regNameHash(name), content = uriSuffixCell(name), salt = 0x5a17n;
    await commit(s, h, buyer, salt);
    s.bc.now! += 120;
    const until = s.bc.now! + 1800;
    const r = await reveal(s, {
        who: buyer, name, nameHash: h, salt, emojiCount: count, numYears: years,
        sigValidUntil: until, content,
        // R24-1: bound to the buyer, who is the wallet `reveal` sends from.
        signature: srcSign(s.signer.secretKey, h, count, content, until, s.registrar, 0n,
                           SRC.PURPOSE.reveal, buyer.address),
    });
    return { h, r, content, until };
}

export const NAME2 = '\u{1F680}\u{1F319}';   // 🚀🌙
export const NAME2B = '\u{1F600}\u{1F319}';  // (blocked lead) — use NAMES below instead
export const NAMES = {
    a: '\u{1F680}\u{1F319}',        // 🚀🌙
    b: '\u{1F525}\u{1F319}',        // 🔥🌙
    c: '\u{1F49B}\u{1F319}',        // 💛🌙
    d: '\u{1F308}\u{1F319}',        // 🌈🌙
    e: '\u{1F680}\u{1F525}',        // 🚀🔥
    three: '\u{1F680}\u{1F319}\u{1F525}',
    single: '\u{1F680}',
};
