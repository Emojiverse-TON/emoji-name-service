// emoji_resolver_v2.tolk — TEP-81 forward resolver, ownership-synced edition
// Emoji Name Service · Tolk 1.4.2
//
// Emojiverse · Emoji Name Service on TON
//   Website : https://emojiverse.xyz
//   X       : https://x.com/emojiverse_xyz
//   Zone    : emojiverse.ton   ·   Publisher: Hyperborea LLC
//
// v2 supersedes the admin-writes v1 resolver. Same proven TEP-81 surface
// (emoji label → records, byte-for-byte, root-agnostic: resolution never
// depends on which parent delegates here), plus the ownership model needed
// for launch:
//
//   - Per-name OWNER (the authorized record writer), replicated from the
//     registrar by push — TON's answer to ENS's synchronous registry check,
//     which TVM cannot do cross-contract.
//   - SyncNameOwner (registrar-only): sets/replaces the name's owner AND
//     WIPES ALL RECORDS. Fired by the registrar on registration, post-grace
//     re-registration, and — via item → collection → registrar OwnerSynced —
//     on every NFT transfer. Consequence: a transferred name NEVER resolves
//     to the previous owner's wallet; the new owner must set their own
//     record (stricter than ENS, which leaves stale records until the buyer
//     clears them manually).
//   - SetRecord (owner-only): write/delete one category record.
//
// Reverse/primary-name interplay (no code needed here): the reverse
// contract's client-side forward-verify round-trip compares the forward
// wallet record against the claiming address. Wiping records on transfer
// makes the seller's primary name fail verification automatically.

tolk 1.4

import "@stdlib/tvm-dicts"

// ---- exit codes ----
const ERR_NOT_ADMIN = 401;
const ERR_NOT_REGISTRAR = 402;
const ERR_NOT_NAME_OWNER = 403;
const ERR_NAME_UNKNOWN = 404;
const ERR_RECORD_TOO_BIG = 405;      // record cell exceeds size bound
const ERR_NAME_EXPIRED = 406;        // V7-6: lapsed names are not writable
const ERR_TOO_MANY_RECORDS = 407;    // V7-22: per-name category cap
const ERR_BAD_SUBDOMAIN = 70;        // TEP-81: subdomain must be byte-aligned
const ERR_EXPIRY_NOT_EXTEND = 408;   // R7-9: term may only be extended, never shortened
// 409 is deliberately unused here. R7-8 and R7-11 are the SAME mechanism on the
// collection and on this contract, so the four codes they raise are pinned to
// the same numbers in both, and a client can map an exit code to a message
// without also knowing which contract produced it. The collection reached 410
// first (it has an extra ERR_BAD_CONTENT at 409); this contract skips a slot to
// meet it rather than staying dense and disagreeing.
const ERR_ZERO_ADDRESS = 410;        // R7-8: zero admin / registrar
const ERR_TIMELOCK_ACTIVE = 411;     // R7-11: accept/apply before the delay elapsed
const ERR_NOTHING_PENDING = 412;     // R7-11: nothing staged
const ERR_NOT_SUCCESSOR = 413;       // R7-11: only the nominee may accept
// R31-3. Pinned to the registrar's number for the identical predicate (R17-9 /
// R17-20), per the rule stated above: a client maps an exit code to a message
// without knowing which contract produced it.
const ERR_SELF_REFERENCE = 467;      // R31-3: a config address pointing at this contract
// R23-3 / R23-9 / R23-11. Codes pinned to the numbers the sibling contracts
// already use for the identical predicate, per the standing rule that a client
// maps an exit code to a message without knowing which contract produced it.
const ERR_UNKNOWN_OP = 465;          // R17-34's code on the item, same meaning here
const ERR_RECORD_TOO_SMALL = 480;    // R23-9: shorter than a TEP-81 constructor tag
const ERR_BAD_CATEGORY = 417;        // R12-5: category 0 is the "whole dict" selector
const ERR_NEXT_RESOLVER_CAT = 422;   // R14-6: a name cannot delegate to another resolver
const ERR_BAD_BODY = 468;            // R21-2: body shape does not match the op's struct
// R23-9: every TEP-81 DNSRecord arm opens with a 16-bit constructor tag, so a
// value below that width cannot be a record. See emoji_nft_item.tolk's
// MIN_RECORD_BITS for the full derivation and the measured client impact.
const MIN_RECORD_BITS = 16;
// R23-11: sha256("dns_next_resolver"), the delegation category. Computed at
// compile time is not available here, so it is pinned as a literal and checked
// against the item's own constant by tests.
const CAT_NEXT_RESOLVER = 0x19f02441ee588fdb26ee24b2568dd035c3c9206e11ab979be62e55558a1d17ff;
const HANDOVER_TIMELOCK = 172800;    // 48h, fixed — see the storage note

// F-6: a lapsed name must stop resolving. GRACE must match the registrar.
const GRACE = 7776000;               // 90 days
// Sentinels meaning "never expires". 0 matches emoji_nft_item's convention,
// 0xFFFFFFFF matches the registrar's PERMANENT_EXPIRY. Accept both.
const NEVER_EXPIRES = 0;
// V7-5: these bound the ROOT CELL ONLY, which is not a bound at all — a root
// sitting exactly at 1023 bits and 4 refs can carry an arbitrary tree beneath
// it, and a 13-cell / 13 KB record passed this check unchanged. The whole tree
// is now measured with CDATASIZE.
const MAX_RECORD_BITS = 1023;        // one cell's worth; TEP-81 records are small
const MAX_RECORD_REFS = 4;
// V7-5: total tree budget for ONE record. TEP-81 records are a wallet address or
// a short string; 4 cells is generous. The resolver's storage is SHARED across
// every name and there is no eviction path, so this is the only thing standing
// between one cheap name and unbounded permanent rent.
const MAX_RECORD_CELLS = 4;
const MAX_RECORD_TOTAL_BITS = 4092;  // 4 x 1023
// V7-22: bounding each record was only half of it. The NUMBER of categories per
// name was unbounded, so one holder of the cheapest tier could write ~10,900
// max-size records under fresh categories for roughly 21 GRAM and fill this
// contract's account state (TON's max_acc_state_cells = 65,536). Past that every
// SyncNameOwner for a NEW name fails in the action phase with code 50 — and the
// registrar sends that fan-out fire-and-forget, so the registration succeeds and
// the name simply never resolves, with nobody notified.
// TEP-81 needs a wallet record, a site record and little else.
const MAX_CATEGORIES_PER_NAME = 8;

// TEP-81: dnsresolve category for "all records" is 0; specific categories are
// sha256 of the record name. Computed at compile time:

// ---- storage ----

struct NameEntry {
    owner: address              // authorized record writer (synced from registrar)
    // V7-22: how many categories this name currently holds, so the per-name
    // record count can be bounded without walking the dict on every write.
    recordCount: uint8
    // F-6: the rental term, replicated from the registrar. dnsresolve refuses a
    // name past expiry+grace, so a lapsed name can never keep pointing payments
    // at its former holder. 0 = never expires.
    expiresAt: uint32
    records: cell?              // TVM dict: uint256 category -> ref record cell
}

/// F-6: true while the name may still resolve (live, or inside its grace window).
// V7-7: the boundary MUST match the registrar and the NFT item exactly. The
// registrar frees a name at `now >= expiresAt + GRACE` and the item refuses a
// transfer at the same instant (that was F-10). This used `<=`, so for exactly
// one second — `now == expiresAt + GRACE` — the registry had already released
// the name while this resolver still answered with the FORMER holder's address.
// Same class as F-10, same one-character fix.
fun NameEntry.isResolvable(self): bool {
    if (self.expiresAt == NEVER_EXPIRES) { return true; }
    return blockchain.now() < (self.expiresAt as int) + GRACE;
}

struct ResolverStorage {
    admin: address
    registrar: address          // the only address allowed to sync ownership
    // R7-11. HANDOVER, STAGED.
    //
    // `registrar` is this contract's ONLY trust anchor: whoever occupies it can
    // rebind any name to any owner, wipe the real holder's records and change
    // any term. It was a single instant admin message. So was `admin`.
    //
    // Both now stage behind the same fixed 48-hour timelock the collection uses,
    // which is the same idiom the registrar has run since V7-19 — one pattern
    // across all four contracts. Fixed constant, no setter: the registrar's
    // adjustable timelock was the entire subject of V7-19b.
    // Nested in a ref: two optional addresses plus two timestamps do not fit
    // alongside admin, registrar and the names dict in one 1023-bit cell.
    handover: Cell<ResolverHandover>
    names: map<uint256, NameEntry>   // labelHash -> entry
}

struct ResolverHandover {
    // ONE-WAY. While false, ChangeAdmin/SetRegistrar apply IMMEDIATELY — the
    // deploy-time bootstrap, where the resolver is stood up with the deployer in
    // both slots and rotated to the real admin and the real registrar once their
    // addresses exist. Pull LockHandover when the wiring is verified; after that
    // every change is staged behind the timelock, forever. Nothing clears it.
    handoverLocked: bool
    pendingAdmin: address?
    pendingAdminAt: uint32
    pendingRegistrar: address?
    pendingRegistrarAt: uint32
}

fun ResolverStorage.load(): ResolverStorage {
    return ResolverStorage.fromCell(contract.getData());
}

fun ResolverStorage.save(self) {
    contract.setData(self.toCell());
}

// ---- messages ----

// registrar -> resolver: registration, re-registration, or NFT-transfer sync.
// One op covers all three: (re)binds the owner and wipes every record.
struct (0xb2033a58) SyncNameOwner {
    queryId: uint64
    labelHash: uint256
    newOwner: address
    expiresAt: uint32           // F-6: term travels with the owner binding
}

// registrar -> resolver: term extended (renewal / permanence upgrade).
// Deliberately SEPARATE from SyncNameOwner because renewal must NOT wipe the
// holder's records — only a change of owner does that.
struct (0x9f81b3d2) UpdateNameExpiry {
    queryId: uint64
    labelHash: uint256
    newExpiresAt: uint32
}

// registrar -> resolver: name fully released (optional cleanup)
struct (0xc3144b69) DeleteName {
    queryId: uint64
    labelHash: uint256
}

// name owner -> resolver
struct (0xd4255c7a) SetRecord {
    queryId: uint64
    labelHash: uint256
    category: uint256
    record: cell?               // null = delete this category
}

// R23-3: this contract can now EMIT a rejection, so it needs the shape. The op is
// the same 0x7e3a11c5 the other three contracts use. Deliberately NOT in
// AllowedMessage — this contract never answers one, and adding an ingress arm
// would turn a peer's refund back into a silent absorption.
struct (0x7e3a11c5) RejectedRefund {
    queryId: uint64
    reason: uint32
}

// R31-2. The comment above used to end "this contract never answers one". It did:
// the terminal `else` arm answered ANY uninterpretable body, and 0x7e3a11c5 is
// uninterpretable here. Named so that arm can decline it — R25-6b's guard, which
// the registrar got and the other three did not.
const OP_REJECTED_REFUND: int = 0x7e3a11c5;

// admin ops
struct (0x94e81068) ChangeAdmin {
    queryId: uint64
    newAdmin: address
}

// R7-11 handover ops.
struct (0x94e81069) AcceptAdmin { queryId: uint64 }
struct (0x94e8106a) CancelAdmin { queryId: uint64 }
// Permissionless: the change was authorised when it was staged, and a lost
// admin key should not be able to strand a correct, already-public migration.
struct (0xe5366d8c) ApplyRegistrar { queryId: uint64 }
// ONE-WAY: after this, every handover is staged. No op clears it.
struct (0xe5366d8e) LockHandover { queryId: uint64 }
struct (0xe5366d8d) CancelRegistrar { queryId: uint64 }

struct (0xe5366d8b) SetRegistrar {
    queryId: uint64
    newRegistrar: address
}

type AllowedMessage = SyncNameOwner | UpdateNameExpiry | DeleteName | SetRecord | ChangeAdmin | SetRegistrar
                    | AcceptAdmin | CancelAdmin | ApplyRegistrar | CancelRegistrar | LockHandover;

// ---- entrypoint ----

fun onInternalMessage(in: InMessage) {
    // V7-26 (found by TSA symbolic analysis). `isEmpty()` is SEMPTY — no bits AND
    // no refs — so a body carrying a stray reference but ZERO data bits passed
    // this guard and then underflowed reading the 32-bit opcode (exit 9,
    // uncatalogued, untranslatable by a front end). It also meant a legitimate
    // plain-GRAM top-up sent with a stray ref was REJECTED rather than accepted,
    // which matters most for an item sitting near its rent floor.
    // The registrar always used the stricter bit-count guard; these did not.
    if (in.body.remainingBitsCount() < 32) {
        return;     // no opcode -> plain GRAM transfer (storage top-up)
    }

    var storage = ResolverStorage.load();
    val msg = lazy AllowedMessage.fromSlice(in.body);

    match (msg) {
        SyncNameOwner => {
            assert (in.senderAddress == storage.registrar) throw ERR_NOT_REGISTRAR;
            // Bind the owner and WIPE all records, so a sold name can never
            // resolve to the seller. The new owner must set their own record.
            //
            // V7-14 (HIGH). The wipe must fire on a real OWNER CHANGE, not on
            // every inbound sync. The item's ResyncOwner op is PERMISSIONLESS by
            // design — it heals desyncs and can only ever re-assert the item's
            // true owner — but it routes through the registrar's OwnerSynced
            // handler and out to this op, which wiped unconditionally. So any
            // stranger could erase any holder's wallet record for the price of a
            // ResyncOwner (~0.11 GRAM), repeatedly, on every name in the
            // registry: a free, permanent denial of service on resolution
            // itself, which is the product.
            //
            // Comparing against what THIS resolver currently holds keeps every
            // case right, including the one that matters most:
            //   owner differs here  -> a real transfer, or this resolver missed
            //                          the transfer sync and is holding the
            //                          SELLER's records. Wipe. Always.
            //   owner already right -> nothing changed hands. Re-bind the term,
            //                          keep the holder's records.
            val prev = storage.names.get(msg.labelHash);
            var keepRecords: cell? = null;
            var sameOwner = false;
            if (prev.isFound) {
                val e = prev.loadValue();
                if (e.owner == msg.newOwner) { keepRecords = e.records; sameOwner = true; }
            }
            // R23-12. THE GUARD MOVED, BUT THE DOOR IT GUARDED DID NOT.
            //
            // R7-9 made this contract's replicated term EXTEND-ONLY, on the stated
            // ground that shortening it stops a name resolving instantly AND locks
            // the holder out of `SetRecord` (which requires `isResolvable()`), so
            // they cannot repair it — one message per name takes the product down
            // for the targeted set. That guard lives on `UpdateNameExpiry`.
            //
            // The registrar then removed `pushExpiryToResolvers` (R9-6), so nothing
            // emits `UpdateNameExpiry` any more: EVERY term change now arrives
            // through THIS handler, which had no bound at all, and R7-9's assert
            // sits on unreachable code. Measured: `SyncNameOwner` moved a live term
            // backwards at exit 0.
            //
            // Extend-only cannot simply be copied here, because this op is also
            // the authoritative re-binding after a lapse, where a SHORTER term is
            // correct (the name was re-registered for one year, not ten). The
            // distinction the handler already computes is the right one:
            //
            //   owner CHANGED   -> a real (re-)issuance. Whatever term comes with
            //                      it is the new truth. Accept it.
            //   owner UNCHANGED -> nothing changed hands, so this is a term edit on
            //                      a live holder — exactly R7-9's case. Extend only.
            //
            // NEVER_EXPIRES is the permanent sentinel and outranks any real
            // timestamp, so it always counts as an extension.
            if (sameOwner) {
                val prevE = prev.loadValue();
                assert (msg.expiresAt == NEVER_EXPIRES
                     || (prevE.expiresAt != NEVER_EXPIRES && msg.expiresAt >= prevE.expiresAt))
                    throw ERR_EXPIRY_NOT_EXTEND;
            }
            storage.names.set(msg.labelHash, {
                owner: msg.newOwner,
                recordCount: keepRecords == null ? 0 : (prev.isFound ? prev.loadValue().recordCount : 0),
                expiresAt: msg.expiresAt,
                records: keepRecords,
            });
            storage.save();
        }

        // F-6: extend the term in place. Records survive — a renewal must never
        // cost the holder their wallet record.
        UpdateNameExpiry => {
            assert (in.senderAddress == storage.registrar) throw ERR_NOT_REGISTRAR;
            val f = storage.names.get(msg.labelHash);
            if (f.isFound) {
                var e = f.loadValue();
                // R8-2. A RENEWAL MUST NOT RESURRECT A DEAD BINDING.
                //
                // Found by three independent audit lenses agreeing on one
                // mechanism. Past expiresAt + GRACE the name is nobody's and
                // isResolvable() is false, so dnsresolve returns 0 and SetRecord
                // is refused — the entry is inert but its OWNER and RECORDS are
                // still sitting in the dict, and they belong to whoever held the
                // name last.
                //
                // This handler used to re-arm whatever it found. So one ordinary
                // renewal took a safely-dead entry and made it live again with
                // the FORMER holder's owner and the FORMER holder's wallet
                // record. The resolver then answered with the seller's address
                // for a name the buyer had paid for; the buyer could not repair
                // it, because SetRecord checks `entry.owner` and returns 403; and
                // the seller regained write access and could re-point the live
                // name anywhere, for 0.1 GRAM. A funds-misdirection primitive on
                // a name the attacker demonstrably did not own.
                //
                // The fix is to refuse to carry stale identity across the grace
                // boundary at all. A dead entry is DROPPED rather than extended:
                // the name reverts to unknown, dnsresolve returns 0, and the
                // authoritative SyncNameOwner that the registrar sends on every
                // issuance re-creates it with the correct owner and no records.
                // Deleting is also strictly safer than repairing in place —
                // there is no owner value this handler could substitute that it
                // has any right to trust, since the message carries none.
                //
                // Deliberately silent rather than a throw: the registrar fans
                // these out with IGNORE_ERRORS and no bounce, so throwing would
                // be swallowed and the stale entry would simply survive.
                if (!e.isResolvable()) {
                    storage.names.delete(msg.labelHash);
                    storage.save();
                    return;
                }
                // R7-9. This field is a replica of the item's `expiresAt`, and
                // the item guards it EXTEND-ONLY because, in that contract's own
                // words, shortening is an ownership-theft primitive. The two
                // halves of one replicated field were guarded asymmetrically:
                // here any value was accepted, including a past one.
                //
                // Shortening here does not move ownership, but it does stop the
                // name resolving instantly AND lock the holder out of SetRecord
                // (which requires isResolvable()), so they cannot repair it. One
                // message per name takes the product down for the targeted set.
                //
                // NEVER_EXPIRES is the permanent sentinel and outranks any real
                // timestamp, so it is always an extension.
                assert (msg.newExpiresAt == NEVER_EXPIRES
                     || (e.expiresAt != NEVER_EXPIRES && msg.newExpiresAt >= e.expiresAt))
                    throw ERR_EXPIRY_NOT_EXTEND;
                e.expiresAt = msg.newExpiresAt;
                storage.names.set(msg.labelHash, e);
                storage.save();
            }
        }

        DeleteName => {
            assert (in.senderAddress == storage.registrar) throw ERR_NOT_REGISTRAR;
            storage.names.delete(msg.labelHash);
            storage.save();
        }

        SetRecord => {
            // R23-11. THE TWO CATEGORY RULES THE ITEM ENFORCES AND THIS CONTRACT
            // DID NOT.
            //
            // R12-5 and R14-6 were applied to `emoji_nft_item.tolk` only, because
            // R12 moved live resolution onto the item and this contract became the
            // retained escape hatch. The escape hatch shipped without them.
            //
            //   CATEGORY 0 is the "give me the whole record set" selector in
            //   `dnsresolve` — it short-circuits before any dict lookup. A record
            //   written under it can therefore NEVER be returned, but it does
            //   permanently burn one of the eight per-name slots. Measured: exit 0,
            //   slot consumed, record unreachable forever.
            //
            //   dns_next_resolver IS DELEGATION. `dnsresolve` here returns
            //   `bitsResolved = totalBits` for every hit, so a 0xba93-prefixed
            //   record comes back as a TERMINAL answer and also sits inside the
            //   category-0 set — exactly the structure TEP-81 uses to express "go
            //   ask this other contract". Measured: a name holder wrote
            //   `0xba93 || mallory` and the resolver handed clients a redirect to a
            //   contract of the holder's choosing, including R14-6's own cycle case
            //   (A -> B -> A). A name may point AT things; it may not re-point the
            //   RESOLUTION of itself.
            //
            // R26-6 (found by the R26 shape fuzz campaign). ERR_BAD_BODY WAS
            // DECLARED IN THIS FILE AND NEVER THROWN, AND THIS IS THE ARM THAT
            // NEEDED IT.
            //
            // `msg.category` is the first field read, and Tolk's `lazy` load fires
            // at first field access — so a body carrying only the 32-bit opcode,
            // or any body short of the full shape, or one with the `Maybe` bit set
            // and no ref, underflows before any check runs. Measured: exit 9, and
            // from a bounce-stripping wallet 0.099910666 of 0.1 GRAM absorbed, by
            // ANY sender. Same class as R21-2, R23-4, R26-3 and R26-5; R23-3 swept
            // this contract's `else` arm and not its known ops.
            //
            // The shape is op(32) + queryId(64) + labelHash(256) + category(256) +
            // Maybe(1) = 609 bits, with the record in a ref when the bit is set.
            // The ref half is R26-3's lesson: a length assert alone still passes a
            // body that sets the bit and carries nothing.
            //
            // This resolver is legacy and inert — R12 moved live resolution into
            // the item and preflight D-1 pins `resolverCount() == 0` — but it ships
            // in the archive as one of the four contracts, so it is fixed rather
            // than excused.
            if (in.body.remainingBitsCount() != 609) {
                createMessage({
                    bounce: BounceMode.NoBounce,
                    value: 0,
                    dest: in.senderAddress,
                    body: RejectedRefund { queryId: 0, reason: ERR_BAD_BODY as uint32 },
                }).send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_IGNORE_ERRORS);
                return;
            }
            var shapeProbe = in.body;
            shapeProbe.skipBits(608);
            if (shapeProbe.loadBool() && in.body.remainingRefsCount() < 1) {
                createMessage({
                    bounce: BounceMode.NoBounce,
                    value: 0,
                    dest: in.senderAddress,
                    body: RejectedRefund { queryId: 0, reason: ERR_BAD_BODY as uint32 },
                }).send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_IGNORE_ERRORS);
                return;
            }

            // Both are checked before the owner lookup so the refusal does not
            // depend on which name was targeted.
            assert (msg.category != 0) throw ERR_BAD_CATEGORY;
            assert (msg.category != CAT_NEXT_RESOLVER) throw ERR_NEXT_RESOLVER_CAT;
            val found = storage.names.get(msg.labelHash);
            assert (found.isFound) throw ERR_NAME_UNKNOWN;
            var entry = found.loadValue();
            assert (in.senderAddress == entry.owner) throw ERR_NOT_NAME_OWNER;
            // V7-6: write access must not outlive ownership. Without this a
            // holder whose name lapsed a YEAR ago still wrote freely to the
            // shared resolver — an authorisation hole, and the other half of
            // the storage-exhaustion vector in V7-5.
            assert (entry.isResolvable()) throw ERR_NAME_EXPIRED;

            var records: dict = entry.records;
            if (msg.record != null) {
                // Fix #4: bound record size so a name owner can't bloat the
                // shared resolver storage. TEP-81 records (wallet addr, etc.)
                // are tiny; anything large is rejected.
                val rc = msg.record!;
                val rs = rc.beginParse();
                assert (rs.remainingBitsCount() <= MAX_RECORD_BITS
                     && rs.remainingRefsCount() <= MAX_RECORD_REFS) throw ERR_RECORD_TOO_BIG;
                // R23-9: ...and a FLOOR, same rule and same code as the item. A
                // value too short to carry a TEP-81 constructor tag is not a
                // record, and storing one makes the name's whole record set fail a
                // strict unmarshal — so one 0-bit write takes the `wallet` record
                // down with it and the reference indexer answers 500, not 404.
                assert (rs.remainingBitsCount() >= MIN_RECORD_BITS) throw ERR_RECORD_TOO_SMALL;
                // V7-5: the two asserts above see only the ROOT cell. Measure the
                // WHOLE tree. calculateSize returns null/false once the traversal
                // exceeds maxCells, which is itself the rejection.
                val (rCells, rBits, _rRefs, sizeOk) = rc.calculateSize(MAX_RECORD_CELLS);
                assert (sizeOk) throw ERR_RECORD_TOO_BIG;
                assert (rCells! <= MAX_RECORD_CELLS && rBits! <= MAX_RECORD_TOTAL_BITS)
                    throw ERR_RECORD_TOO_BIG;
                // V7-22: bound the NUMBER of categories, not just each record's
                // size. Only a NEW category grows the state, so an overwrite of
                // an existing one is always allowed.
                val (_prev, existed) = records.uDictGetRef(256, msg.category as int);
                if (!existed) {
                    assert ((entry.recordCount as int) < MAX_CATEGORIES_PER_NAME)
                        throw ERR_TOO_MANY_RECORDS;
                    entry.recordCount = ((entry.recordCount as int) + 1) as uint8;
                }
                records.uDictSetRef(256, msg.category as int, rc);
            } else {
                val (_p2, had) = records.uDictGetRef(256, msg.category as int);
                if (had && (entry.recordCount as int) > 0) {
                    entry.recordCount = ((entry.recordCount as int) - 1) as uint8;
                }
                records.uDictDelete(256, msg.category as int);
            }
            entry.records = records;
            storage.names.set(msg.labelHash, entry);
            storage.save();
        }

        ChangeAdmin => {
            assert (in.senderAddress == storage.admin) throw ERR_NOT_ADMIN;
            assert (msg.newAdmin.getWorkchainAndHash().1 != 0) throw ERR_ZERO_ADDRESS;
            // R31-3. NOR THIS CONTRACT'S OWN ADDRESS. Same accident as zero, same
            // permanence, none of the visibility: ChangeAdmin(self) is exit 0 on
            // the shipped build and every later admin op answers 401, with nothing
            // staged for AcceptAdmin to rescue. The registrar has
            // ERR_SELF_REFERENCE at three sites (R17-9/R17-20); this file had only
            // the `!= 0` half, and ChangeAdmin is instant before the handover lock.
            assert (msg.newAdmin != contract.getAddress()) throw ERR_SELF_REFERENCE;
            var hv = storage.handover.load();
            if (!hv.handoverLocked) {           // bootstrap: apply immediately
                storage.admin = msg.newAdmin;
                storage.save();
                return;
            }
            hv.pendingAdmin = msg.newAdmin;
            hv.pendingAdminAt = (blockchain.now() + HANDOVER_TIMELOCK) as uint32;
            storage.handover = hv.toCell();
            storage.save();
        }

        // The successor accepts from their OWN address, proving key control.
        AcceptAdmin => {
            var hv = storage.handover.load();
            assert (hv.pendingAdmin != null) throw ERR_NOTHING_PENDING;
            assert (in.senderAddress == hv.pendingAdmin!) throw ERR_NOT_SUCCESSOR;
            assert (blockchain.now() >= (hv.pendingAdminAt as int)) throw ERR_TIMELOCK_ACTIVE;
            storage.admin = hv.pendingAdmin!;
            hv.pendingAdmin = null;
            hv.pendingAdminAt = 0;
            // R7-12. The successor inherits nothing unapproved — and here the
            // stakes are higher than on the collection, because `registrar` is
            // this contract's only trust anchor. ApplyRegistrar is
            // permissionless once its timer expires, so a registrar staged by
            // the OUTGOING admin would otherwise land under the incoming one and
            // hand whoever occupies it the power to rebind every name.
            hv.pendingRegistrar = null;
            hv.pendingRegistrarAt = 0;
            storage.handover = hv.toCell();
            storage.save();
        }

        CancelAdmin => {
            var hv = storage.handover.load();
            assert (in.senderAddress == storage.admin) throw ERR_NOT_ADMIN;
            assert (hv.pendingAdmin != null) throw ERR_NOTHING_PENDING;
            hv.pendingAdmin = null;
            hv.pendingAdminAt = 0;
            storage.handover = hv.toCell();
            storage.save();
        }

        ApplyRegistrar => {
            var hv = storage.handover.load();
            assert (hv.pendingRegistrar != null) throw ERR_NOTHING_PENDING;
            assert (blockchain.now() >= (hv.pendingRegistrarAt as int)) throw ERR_TIMELOCK_ACTIVE;
            storage.registrar = hv.pendingRegistrar!;
            hv.pendingRegistrar = null;
            hv.pendingRegistrarAt = 0;
            storage.handover = hv.toCell();
            storage.save();
        }

        LockHandover => {
            assert (in.senderAddress == storage.admin) throw ERR_NOT_ADMIN;
            var hv = storage.handover.load();
            hv.handoverLocked = true;
            storage.handover = hv.toCell();
            storage.save();
        }

        CancelRegistrar => {
            var hv = storage.handover.load();
            assert (in.senderAddress == storage.admin) throw ERR_NOT_ADMIN;
            assert (hv.pendingRegistrar != null) throw ERR_NOTHING_PENDING;
            hv.pendingRegistrar = null;
            hv.pendingRegistrarAt = 0;
            storage.handover = hv.toCell();
            storage.save();
        }

        SetRegistrar => {
            assert (in.senderAddress == storage.admin) throw ERR_NOT_ADMIN;
            // R7-8: `registrar` is the resolver's ONLY trust anchor -- whoever
            // occupies this slot can rebind any name to any owner, wipe the real
            // holder's records and change any term. A zero value bricks the
            // resolver for good; nothing could ever sync it again.
            assert (msg.newRegistrar.getWorkchainAndHash().1 != 0) throw ERR_ZERO_ADDRESS;
            assert (msg.newRegistrar != contract.getAddress()) throw ERR_SELF_REFERENCE;  // R31-3
            var hv = storage.handover.load();
            if (!hv.handoverLocked) {           // bootstrap: apply immediately
                storage.registrar = msg.newRegistrar;
                storage.save();
                return;
            }
            hv.pendingRegistrar = msg.newRegistrar;
            hv.pendingRegistrarAt = (blockchain.now() + HANDOVER_TIMELOCK) as uint32;
            storage.handover = hv.toCell();
            storage.save();
        }

        // R23-3. THE LAST `throw 0xffff` IN THE SYSTEM, AND IT CONFISCATED.
        //
        // R13X-6 / R17-34 converted the registrar, the collection and the item to
        // answer an uninterpretable body with a `RejectedRefund` and to treat op 0
        // as a plain top-up. After that sweep, `grep "throw 0xffff"` matched
        // exactly one live statement across all four contracts — this one — and it
        // had neither behaviour.
        //
        // Two measured consequences, both on ordinary use rather than on an attack:
        //
        //   CONFISCATION. Real wallets strip the bounce flag (OpenMask verified
        //   live), so a throw returns nothing. 1.0 GRAM sent with an unknown op:
        //   the resolver kept 999,865,799 nanoton. The same bodies at the
        //   collection are exit 0 with a full refund.
        //
        //   TOP-UPS REJECTED. Op 0 is the wallet TEXT-COMMENT convention — what
        //   every wallet UI produces when you "send with a comment". The
        //   collection exempts it explicitly ("Op 0 … stays a top-up"); here it
        //   threw. An operator or community member topping up this contract's rent
        //   the normal way lost the whole amount and got no diagnostic. That is
        //   the same V7-26 class the entry guard at the top of this function was
        //   written for, surviving in the arm nobody swept.
        //
        // Both arms now match the other three contracts exactly.
        else => {
            // Op 0 with a text comment is a top-up, not a message. Keep the value,
            // do nothing, exactly as the collection does.
            //
            // R31-2. Two more bodies stay here rather than going home: an incoming
            // 0x7e3a11c5, and anything from this contract's own address. R25-6b's
            // rule, given to the registrar and not to the other three — a rejection
            // is itself the peer-loop predicate, whoever sends it, and a sender who
            // builds that body is telling this contract it is refusing a payment,
            // which is not a payment to hand back. It is emit-only in all four
            // contracts, so no wallet, front end or indexer produces it. The
            // self-address arm is R17-36: reachable through any config field that
            // can point here, and R31-3 below closes two of those doors.
            val opU = in.body.preloadUint(32);
            if (opU == 0
             || opU == OP_REJECTED_REFUND
             || in.senderAddress == contract.getAddress()) {
                return;
            }
            // Everything else goes home. Value 0 + CARRY_ALL_REMAINING_MESSAGE_VALUE
            // returns the sender's own value and touches nothing of this contract's
            // balance, so it is safe at the rent floor; IGNORE_ERRORS keeps a failed
            // refund from turning a refusal back into a throw. No state has been
            // written on this path.
            createMessage({
                bounce: BounceMode.NoBounce,
                value: 0,
                dest: in.senderAddress,
                body: RejectedRefund { queryId: 0, reason: ERR_UNKNOWN_OP as uint32 },
            }).send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_IGNORE_ERRORS);
        }
    }
}

// ---- bounce handler ----
// The resolver initiates no critical outbound messages (it only replies to
// get-methods and receives syncs/writes). A deliberate no-op bounce handler
// documents that and satisfies the "every contract handles bounces" rule.
fun onBouncedMessage(in: InMessageBounced) {
    return;
}

// ---- TEP-81 get method ----
//
// subdomain: \0-terminated label bytes as delivered by the parent's
// dns_next_resolver delegation (e.g. "🚀🌙\0" for 🚀🌙.<parent>.ton).
// Only terminal labels are resolvable (no sub-subdomains in v2).
// Returns (bitsResolved, value): category==0 -> the whole record dict cell;
// otherwise the specific record cell (or null).

// Self-describing version for integrators (wallets, indexers, marketplaces).
// Bump on any deployed logic change.
get fun version(): int {
    return 3;
}

get fun dnsresolve(subdomain: slice, category: uint256): (int, cell?) {
    var s = subdomain;
    var totalBits = s.remainingBitsCount();
    // TEP-81: the internal representation is whole bytes. The reference root
    // resolver throws 70 here; match it rather than mis-parsing a ragged slice.
    assert(totalBits % 8 == 0) throw ERR_BAD_SUBDOMAIN;
    // R23-2 (same rule as the collection and the item). `remainingBitsCount()`
    // does not see refs, so a query whose root cell ends at the terminator but
    // which continues in a reference was answered as if nothing followed —
    // resolving a strictly deeper name to this one. Refuse rather than truncate.
    if (s.remainingRefsCount() != 0) {
        return (0, null);
    }
    // A leading \0 is the self-reference byte. Some clients prepend it; the
    // reference resolver skips it and, if nothing follows, answers (8, null)
    // meaning "this contract itself has no records" — NOT (0, null), which
    // would tell the client resolution failed outright.
    if (totalBits >= 8 && s.preloadUint(8) == 0) {
        s.skipBits(8);
        if (s.remainingBitsCount() == 0) {
            return (8, null);
        }
    }

    // read label bytes up to the \0 terminator
    var label = beginCell();
    var labelBytes = 0;
    var terminated = false;
    while (!terminated && s.remainingBitsCount() >= 8) {
        val byte = s.loadUint(8);
        if (byte == 0) {
            terminated = true;
        } else {
            label.storeUint(byte, 8);
            labelBytes += 1;
        }
    }
    if (!terminated || labelBytes == 0) {
        return (0, null);
    }
    if (s.remainingBitsCount() > 0) {
        return (0, null);   // sub-subdomains not supported in v2
    }

    val labelHash = label.endCell().beginParse().bitsHash();

    val storage = ResolverStorage.load();
    val found = storage.names.get(labelHash);
    if (!found.isFound) {
        return (0, null);
    }
    val entry = found.loadValue();
    // F-6: past expiry + grace the name is nobody's. Report it as unresolved so
    // no client can send funds to a holder who no longer owns the name.
    if (!entry.isResolvable()) {
        return (0, null);
    }
    val bitsResolved = totalBits;   // we consumed the entire subdomain

    if (entry.records == null) {
        // name exists but has no records (freshly registered / just
        // transferred): resolved, but nothing to return
        return (bitsResolved, null);
    }
    if (category == 0) {
        return (bitsResolved, entry.records);
    }
    val records: dict = entry.records;
    val (recordCell, exists) = records.uDictGetRef(256, category as int);
    if (!exists) {
        return (bitsResolved, null);
    }
    return (bitsResolved, recordCell);
}

// ---- project get methods ----

get fun name_owner(labelHash: uint256): address? {
    val storage = ResolverStorage.load();
    val found = storage.names.get(labelHash);
    if (!found.isFound) {
        return null;
    }
    val e = found.loadValue();
    if (!e.isResolvable()) { return null; }     // F-6
    return e.owner;
}

/// F-6 observability: (expiresAt, resolvable-right-now). 0 = never expires.
get fun name_term(labelHash: uint256): (int, bool) {
    val found = ResolverStorage.load().names.get(labelHash);
    if (!found.isFound) { return (0, false); }
    val e = found.loadValue();
    return (e.expiresAt, e.isResolvable());
}

// R7-11: staged state must be readable, or the delay buys no warning time.
// (admin, pendingAdmin, pendingAdminAt, registrar, pendingRegistrar, pendingRegistrarAt)
get fun handover(): (address, address?, int, address, address?, int, bool) {
    val s = ResolverStorage.load();
    val hv = s.handover.load();
    return (s.admin, hv.pendingAdmin, hv.pendingAdminAt,
            s.registrar, hv.pendingRegistrar, hv.pendingRegistrarAt, hv.handoverLocked);
}

get fun registrar(): address {
    return ResolverStorage.load().registrar;
}
