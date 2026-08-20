/**
 * R28/E — SEEDING A RESERVED SINGLE: THE COLLECTION DOOR VS THE REGISTRAR DOOR.
 *
 * THE DEFECT, AS REPORTED. The collection's admin `Mint` nulls `label` on
 * purpose (`emoji_nft_collection.tolk:799`, `label: fromMinter ? msg.label :
 * null` — an admin `nameHash` is an opaque 256-bit index with no preimage the
 * collection can check, so a label arriving at that door is a claim, not a
 * fact). The consequence is downstream and was NOT priced when that decision was
 * taken: `get_domain` answers "", and toncenter's indexer keys its `dns_entries`
 * row on `get_domain`, so a foundation single seeded through the collection is
 * invisible to every surface that reads that table.
 *
 * THE RUNBOOK ANSWER is "seed reserved singles through the registrar instead,
 * because the registrar's doors carry `rawName`". This spec is the verification
 * of that claim, on the shipped build, comparing THREE doors on the same name:
 *
 *   1. collection admin `Mint`  isReserved true, expiresAt 0
 *   2. registrar `AdminImport`  isReserved true, isPermanent true, rawName
 *   3. registrar `AdminMint`    numYears 0 (permanent), rawName
 *
 * and asking, for each: `get_domain`, `get_full_domain`, the metadata URI out of
 * `get_nft_data`, whether the registry can see the name at all, and whether the
 * item can be TRANSFERRED — because "reserved" means exactly one thing on this
 * item (403 on `AskTransfer`) and a runbook that silently swaps it for a
 * transferable item has not preserved the property the foundation was buying.
 *
 * ===========================================================================
 * WHAT IT MEASURED. THE RUNBOOK ANSWER IS RIGHT, AND IT NAMES THE WRONG DOOR.
 * ===========================================================================
 *
 *   door                              get_domain  registry row   transfer
 *   collection admin Mint             ""          NONE           403 reserved
 *   registrar AdminImport isReserved  "💎"         PERMANENT      403 reserved
 *   registrar AdminMint numYears 0    "💫"         PERMANENT      exit 0, MOVES
 *
 * Identical on both fee rows. So:
 *
 *   · `AdminImport` — not `AdminMint` — is the door that reproduces the
 *     collection Mint's semantics. It is the ONLY registrar op carrying
 *     `isReserved` (R14-4b added it; `AdminMint` has no such field, and
 *     `docs/LAUNCH_READINESS.md` says "reserved-singles inventory is admin
 *     discretion via AdminMint since the July-23 simplification" — which yields
 *     a permanent single that ANYONE holding it can sell on day one).
 *   · Both registrar doors fix the reported defect: `get_domain`, the composed
 *     URI, `get_full_domain` and the registry row are all correct, so
 *     toncenter's `dns_entries` gets its row. No code change is needed.
 *
 * AND THE OTHER END OF THE RUNBOOK, WHICH IS THE TRAP. `isReserved` is
 * documented as clearable (R8-11: "write-once ON and always clearable OFF"), and
 * the only door that clears it is the COLLECTION's admin `Mint` with
 * `isReserved: false` — the same door that nulls `label` and forces
 * `syncNonce: 0`. Measured here, both hops exit 0, and the released single is
 * left:
 *
 *     get_domain  ""                      the name is gone from every indexer
 *     transfer    423 ERR_NOT_IN_SYNC     nonce 0 — "not from any issuance"
 *
 * and the permissionless `PushTerm` does NOT repair it (R16-2's `sameIssuance`
 * gate declines to re-arm an item whose nonce does not match). So a reserved
 * single is releasable in principle and not in practice.
 *
 * THE RUNBOOK LINE THAT FOLLOWS FROM ALL OF THIS:
 *   · a single the foundation may EVER sell  -> registrar `AdminMint`, numYears 0
 *   · a hold-forever reservation             -> registrar `AdminImport`, isReserved
 *   · the collection's admin `Mint`          -> neither, for either purpose
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    deployStack, Stack, GRAM, ITEM_CODE, attest, sigUntil, wireCollection,
} from '../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, adminMintBody, adminImportBody, nameCell, pushTermBody, ATT_PURPOSE,
} from '../../wrappers/EmojiRegistrarV4';
import { mintBody, transferBody } from '../../wrappers/EmojiNft';
import { applyFeeSchedule, MAINNET_LIVE, MAINNET_LEGACY_6X, FeeSchedule } from '../../tests/_chainfees';

const log = (s = '') => console.log('  ' + s);
const PERMANENT_EXPIRY = 0xffffffff;

interface Door {
    id: string;
    name: string;
    hash: bigint;
    addr: Address;
    exit: number | undefined;
}

/** A slice-returning getter, decoded as UTF-8 (that is what `get_domain` is). */
async function getSliceUtf8(bc: Blockchain, at: Address, method: string): Promise<string | null> {
    try {
        const r = await bc.runGetMethod(at, method);
        if (r.exitCode !== 0 && r.exitCode !== 1) return null;
        const s = (r.stack[0] as any);
        const cell: Cell = s.type === 'slice' ? s.cell : s.cell;
        const sl = cell.beginParse();
        const bits = sl.remainingBits;
        if (bits === 0) return '';
        return sl.loadBuffer(bits / 8).toString('utf8');
    } catch { return null; }
}

/** `get_nft_data` -> (init, index, collection, owner, individual_content) */
async function nftData(bc: Blockchain, at: Address) {
    const r = await bc.runGetMethod(at, 'get_nft_data');
    const owner = ((r.stack[3] as any).cell as Cell).beginParse();
    return {
        init: Number((r.stack[0] as any).value),
        index: (r.stack[1] as any).value as bigint,
        owner: owner.remainingBits === 2 ? null : owner.loadAddress(),
        content: (r.stack[4] as any).cell as Cell,
    };
}

/** The composed metadata URI the collection hands an indexer for this item. */
async function itemUri(bc: Blockchain, collection: Address, index: bigint, individual: Cell) {
    const r = await bc.runGetMethod(collection, 'get_nft_content', [
        { type: 'int', value: index } as any,
        { type: 'cell', cell: individual } as any,
    ]);
    const sl = ((r.stack[0] as any).cell as Cell).beginParse();
    sl.loadUint(8);                              // TEP-64 offchain tag
    let out = sl.loadBuffer(sl.remainingBits / 8).toString('utf8');
    let cur = sl;
    while (cur.remainingRefs > 0) {
        cur = cur.loadRef().beginParse();
        out += cur.loadBuffer(cur.remainingBits / 8).toString('utf8');
    }
    return out;
}

async function build(sched: FeeSchedule) {
    const s = await deployStack({ withResolver: false });
    applyFeeSchedule(s.bc, sched);
    await wireCollection(s);
    const alice = await s.bc.treasury('aliceE28');
    return { s, alice };
}

describe('R28/E · get_domain on a foundation single, three doors', () => {
    for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
        it(`three doors compared @ ${sched.name}`, async () => {
            const { s, alice } = await build(sched);
            const bc = s.bc;
            const doors: Door[] = [];

            // ---- 1. the collection's admin Mint (what the runbook is replacing)
            {
                const name = '\u{1F451}';                       // 👑
                const h = regNameHash(name);
                const r = await s.admin.send({
                    to: s.collection, value: GRAM('0.6'),
                    body: mintBody({ nameHash: h, owner: s.admin.address, expiresAt: 0,
                                     isReserved: true, emojiCount: 1, syncNonce: 0,
                                     individualContent: uriSuffixCell(name) }),
                });
                doors.push({ id: 'collection Mint (isReserved)', name, hash: h, addr: s.itemAddr(h),
                             exit: r.transactions.find(t => t.inMessage?.info?.dest?.toString()
                                 === s.collection.toString())?.description
                                 ?.computePhase?.exitCode as number | undefined });
            }

            // ---- 2. the registrar's AdminImport — the ONLY door that carries BOTH
            //         `rawName` and the migrant's real `isReserved` flag (R14-4b).
            {
                const name = '\u{1F48E}';                       // 💎
                const h = regNameHash(name);
                const content = uriSuffixCell(name);
                const r = await s.admin.send({
                    to: s.registrar, value: GRAM('3'),
                    body: adminImportBody({
                        nameHash: h, emojiCount: 1, expiresAt: PERMANENT_EXPIRY,
                        isPermanent: true, isReserved: true, syncNonce: 0,
                        owner: s.admin.address, name, content,
                        signature: attest(h, 1, content, s.signer.secretKey, sigUntil(bc),
                                          s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport),
                    }),
                });
                doors.push({ id: 'registrar AdminImport (isReserved)', name, hash: h, addr: s.itemAddr(h),
                             exit: r.transactions.find(t => t.inMessage?.info?.dest?.toString()
                                 === s.registrar.toString())?.description
                                 ?.computePhase?.exitCode as number | undefined });
            }

            // ---- 3. the registrar's AdminMint, numYears 0 = permanent. No
            //         `isReserved` field exists on this door at all.
            {
                const name = '\u{1F4AB}';                       // 💫
                const h = regNameHash(name);
                const content = uriSuffixCell(name);
                const r = await s.admin.send({
                    to: s.registrar, value: GRAM('3'),
                    body: adminMintBody({
                        nameHash: h, emojiCount: 1, numYears: 0, owner: s.admin.address,
                        name, content,
                        signature: attest(h, 1, content, s.signer.secretKey, sigUntil(bc),
                                          s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint),
                    }),
                });
                doors.push({ id: 'registrar AdminMint (numYears 0)', name, hash: h, addr: s.itemAddr(h),
                             exit: r.transactions.find(t => t.inMessage?.info?.dest?.toString()
                                 === s.registrar.toString())?.description
                                 ?.computePhase?.exitCode as number | undefined });
            }

            log();
            log(`fee row: ${sched.name}`);
            log();
            for (const d of doors) {
                const domain = await getSliceUtf8(bc, d.addr, 'get_domain');
                const full = await getSliceUtf8(bc, d.addr, 'get_full_domain');
                const nd = await nftData(bc, d.addr);
                const uri = await itemUri(bc, s.collection, nd.index, nd.content);
                const reg = await bc.runGetMethod(s.registrar, 'isRegistered',
                    [{ type: 'int', value: d.hash } as any]);
                const registered = reg.stackReader.readBigNumber() !== 0n;
                const expiry = Number((await bc.runGetMethod(s.registrar, 'expiryOf',
                    [{ type: 'int', value: d.hash } as any])).stackReader.readBigNumber());

                // transferability: admin -> alice, at a wallet's real value
                const tr = await s.admin.send({
                    to: d.addr, value: toNano('0.1'),
                    body: transferBody({ newOwner: alice.address, responseDestination: s.admin.address,
                                         forwardTonAmount: 1n,
                                         forwardPayload: beginCell().storeUint(0, 1).endCell() }),
                });
                const ttx = tr.transactions.find(t => t.inMessage?.info?.dest?.toString() === d.addr.toString());
                const texit = ttx?.description?.computePhase?.exitCode;
                const after = await nftData(bc, d.addr);
                const moved = after.owner?.equals(alice.address) ?? false;

                log(`${d.id}`);
                log(`   door exit         ${d.exit}`);
                log(`   deployed/init     ${nd.init === -1 || nd.init === 1}`);
                log(`   get_domain        ${JSON.stringify(domain)}  ${domain === '' ? '<- EMPTY: no dns_entries row' : ''}`);
                log(`   get_full_domain   ${JSON.stringify(full)}`);
                log(`   metadata URI      ${uri}`);
                log(`   registry: isRegistered=${registered} expiryOf=${expiry === PERMANENT_EXPIRY ? 'PERMANENT' : expiry}`);
                log(`   transfer 0.1      exit ${texit}  moved=${moved}`);
                log();
            }

            // --- the two assertions this spec exists to settle -----------------
            const col = doors[0], imp = doors[1], mint = doors[2];
            expect(await getSliceUtf8(bc, col.addr, 'get_domain')).toBe('');
            expect(await getSliceUtf8(bc, imp.addr, 'get_domain')).toBe(imp.name);
            expect(await getSliceUtf8(bc, mint.addr, 'get_domain')).toBe(mint.name);

            // --- AND THE OTHER END OF THE RUNBOOK: RELEASING IT AGAIN ----------
            //
            // `isReserved` is write-once ON and always clearable OFF (R8-11, item
            // :1399-1403) and `ReleaseReserved` does not exist as a registrar op
            // (docs/LAUNCH_READINESS.md already flags that), so the only release
            // door is the COLLECTION's admin `Mint` with `isReserved: false`.
            // That is the same door that nulls `label` — so releasing a properly
            // seeded single hands the market a transferable item whose
            // `get_domain` has gone back to "". Measured, not assumed.
            const relReq = await s.admin.send({
                to: s.collection, value: GRAM('0.6'),
                // expiresAt 0 — the never-expires sentinel. The collection's
                // ADMIN door may not mint PERMANENT_EXPIRY (0xFFFFFFFF): that is
                // minter-only (`emoji_nft_collection.tolk:694`), and 0xFFFFFFFF
                // here answers 408 ERR_EXPIRY_OUT_OF_RANGE. Measured.
                body: mintBody({ nameHash: imp.hash, owner: s.admin.address,
                                 expiresAt: 0, isReserved: false, emojiCount: 1,
                                 syncNonce: 0, individualContent: uriSuffixCell(imp.name) }),
            });
            for (const t of relReq.transactions) {
                const d = (t.inMessage?.info as any)?.dest;
                if (!d) continue;
                const who = d.toString() === s.collection.toString() ? 'collection'
                          : d.toString() === imp.addr.toString() ? 'item' : '';
                if (who) log(`   release hop: ${who} exit ${(t.description as any)?.computePhase?.exitCode} `
                           + `action ${(t.description as any)?.actionPhase?.resultCode}`);
            }
            const relDomain = await getSliceUtf8(bc, imp.addr, 'get_domain');
            const relTr = await s.admin.send({
                to: imp.addr, value: toNano('0.1'),
                body: transferBody({ newOwner: alice.address, responseDestination: s.admin.address,
                                     forwardTonAmount: 1n,
                                     forwardPayload: beginCell().storeUint(0, 1).endCell() }),
            });
            const relTx = relTr.transactions.find(t => t.inMessage?.info?.dest?.toString() === imp.addr.toString());
            log('releasing the AdminImport-seeded single via the collection admin Mint (isReserved false):');
            log(`   get_domain after release   ${JSON.stringify(relDomain)}`
              + `${relDomain === '' ? '  <- the label is GONE, the release door nulls it' : ''}`);
            log(`   transfer after release     exit ${relTx?.description?.computePhase?.exitCode}`
              + `${relTx?.description?.computePhase?.exitCode === 423
                  ? '  <- 423 ERR_NOT_IN_SYNC: the admin door forces syncNonce 0' : ''}`);
            // Is it repairable? `PushTerm` is permissionless and re-pushes the
            // REGISTRY's term AND its nonce (`UpdateExpiry.syncNonce`, R16-2).
            await alice.send({ to: s.registrar, value: GRAM('0.3'), body: pushTermBody(imp.hash) });
            const healTr = await s.admin.send({
                to: imp.addr, value: toNano('0.1'),
                body: transferBody({ newOwner: alice.address, responseDestination: s.admin.address,
                                     forwardTonAmount: 1n,
                                     forwardPayload: beginCell().storeUint(0, 1).endCell() }),
            });
            const healTx = healTr.transactions.find(t => t.inMessage?.info?.dest?.toString() === imp.addr.toString());
            log(`   after permissionless PushTerm: transfer exit `
              + `${healTx?.description?.computePhase?.exitCode}, `
              + `get_domain ${JSON.stringify(await getSliceUtf8(bc, imp.addr, 'get_domain'))}`);
            log();
        });
    }
});
