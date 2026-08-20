// emoji_nft_item.tolk — TEP-62 NFT item for one emoji name
// Emoji Name Service · P1 NFT layer · Tolk 1.4.2
//
// The item IS the user-facing ownership object for a registered emoji name.
// index = nameHash (sha256 of the normalized emoji string) — deterministic
// address per name, .ton-domains style. One item per name, forever; a
// re-registration after grace REASSIGNS the same item instead of minting a
// new one.
//
// Rights & stipulations carried on-chain by the item:
//   - owner            — TEP-62 ownership; transfer conveys the name + remaining term
//   - expiresAt        — the rental term (0 = never expires; reserved singles)
//   - isReserved       — foundation-reserved single emojis: NON-transferable
//   - GRACE            — transfers allowed through expiry + 90d grace (renewal
//                        right conveys with the item, ENS-consistent)
//   - content          — TEP-64 individual content (emoji string suffix, or the
//                        reservation note for reserved singles)
//
// Trust model: the item trusts ONLY its collection. Mint/reassign and expiry
// updates arrive from the collection (which itself trusts the registrar as
// minter). On every successful transfer the item notifies the collection,
// which relays OwnerSynced to the registrar so the registry of record follows
// the NFT.

// ===========================================================================
// R12 — RECORDS LIVE HERE NOW (the .ton architecture)
// ===========================================================================
// Records used to live in ONE shared resolver contract keyed by labelHash, so
// that contract grew with the namespace — and TON caps an account's state at
// 65,536 cells. A hashmap with 256-bit keys is a Patricia trie: N leaves plus
// N-1 branch nodes, i.e. ~2 cells per entry REGARDLESS of value size (measured
// 1.998 cells/entry for an 8-bit value and for a 348-bit one, so shrinking the
// record could never have helped). A resolver entry carrying one wallet record
// measured 4 cells, putting a hard ceiling near 16,000 names on the product's
// core function. The failure mode was silent: past the ceiling a registration
// SUCCEEDED while dnsresolve answered NOT FOUND, because the abort happens in
// the ACTION phase, where there is nothing left to bounce and no compute error
// for refundAndStop to catch.
//
// `.ton` has no such ceiling because it keeps NO per-name state in any shared
// contract. Every domain is an NFT item at an address derived from its name, and
// that item holds its own records and answers `dnsresolve` for itself; the
// collection is a router that consumes the label and hands out the item address.
//
// This item now does the same. Per-name state moves from one shared account into
// one account PER NAME, so the namespace is bounded by the blockchain rather than
// by any single contract, and each holder pays rent on their own record.
//
// Scope note: the registrar's `names` map is a SEPARATE trie and still caps
// around 32.6k (AUDIT_R10_R11.md R11-1). This removes the LOWER of the two
// ceilings and is the prerequisite for ever removing the other.
//
// Two properties are preserved exactly, because they are the security model:
//   - a SOLD name never resolves to the seller  (records wiped on transfer)
//   - a LAPSED name stops resolving             (refused past expiry + grace)
// Both are now enforced locally by the contract that owns the data, which is
// strictly stronger than a cross-contract push that could be silently dropped.

tolk 1.4

import "@stdlib/tvm-dicts"

const GRACE_PERIOD = 7776000;        // 90 days, must match registrar

// ---- record bounds (mirrored from emoji_resolver_v2: same numbers, same reasons)
// V7-5: root-cell checks bound only the root, so the WHOLE tree is measured with
// CDATASIZE. V7-22: the NUMBER of categories is bounded too. These matter less
// here than in the shared resolver — a holder can now only bloat their OWN item,
// whose rent they pay — but they are kept so that no single name can grow its
// item toward the account ceiling.
const MAX_RECORD_BITS = 1023;
const MAX_RECORD_REFS = 4;
const MAX_RECORD_CELLS = 4;
const MAX_RECORD_TOTAL_BITS = 4092;   // 4 x 1023
const MAX_CATEGORIES_PER_NAME = 8;
// V7-1: this funds the ENTIRE item -> collection -> registrar -> N resolvers
// chain, and it was a FIXED constant in a contract that cannot know how many
// resolvers the registrar has. Benched at 0.06 it covered exactly ONE resolver;
// at two the registrar subsidised every transfer from its own balance, and at
// four the transfer failed in the action phase and silently left the registry
// and every resolver pointing at the SELLER while the buyer held the NFT.
//
// A constant can never cover an unbounded N, so it is now a FLOOR, and the
// relay forwards whatever surplus the sender actually provided, up to a cap.
// The sender can therefore fund a large fan-out simply by sending more, while
// the cap stops a marketplace that routinely sends 1 GRAM from donating the
// difference to the protocol — the excess still returns via responseDestination.
//
// V7-1b: the FLOOR must fund the registrar's MAXIMUM fan-out, not one resolver.
// At 0.06 against MAX_RESOLVERS=8 a sale funded at the item's own asserted
// minimum synced 2 of 8 resolvers and left 6 answering with the SELLER — exit 0,
// no bounce, nothing recorded. IGNORE_ERRORS turned a loud failure into a quiet
// one, which is only an improvement if the funded path is actually funded.
// 0.16 covers MAX_RESOLVERS = 3 across all three hops with headroom.
//
// This is the belt. The braces are IGNORE_ERRORS on the registrar's resolver
// fan-out (so a shortfall skips one resolver instead of reverting the registry
// write) and the withdrawal reserve in freeBalance().
const NOTIFY_VALUE = 160000000;      // 0.16 GRAM floor — funds MAX_RESOLVERS (3) end-to-end
const NOTIFY_MAX   = 400000000;      // 0.4 GRAM ceiling
const MIN_TRANSFER_GAS = 50000000;   // 0.05 GRAM headroom for transfer processing
// V7-15: the item's own rent floor. It must never fund a transfer out of this.
const ITEM_MIN_STORAGE = 50000000;   // 0.05 GRAM

// ---- exit codes ----
const ERR_NOT_INIT = 405;
const ERR_NOT_OWNER = 401;
const ERR_NOT_COLLECTION = 402;
const ERR_RESERVED = 403;
const ERR_EXPIRED = 410;
const ERR_STILL_VALID = 411;         // reassign attempted before grace elapsed
const ERR_INSUFFICIENT_VALUE = 412;
const ERR_EXPIRY_NOT_EXTEND = 414;   // UpdateExpiry may only extend, never shorten
// R9-5. 333 is the code the reference nft-item.fc uses for `force_chain`, so an
// integrator that already handles TEP-62 items sees the error it expects.
const ERR_BAD_WORKCHAIN = 333;       // transfer destination must be basechain
// R14B1-13. 708 is likewise the reference nft-item.fc's own code for a `transfer`
// body that stops before `forward_payload` (`throw_unless(708, slice_bits(...) >= 1)`).
const ERR_NO_FORWARD_PAYLOAD = 708;  // transfer body ends before the Either bit
// R12 record ops.
//
// R12-4: these were first pinned to the numbers emoji_resolver_v2 used, for client
// parity. That was wrong HERE: the resolver had no NOT_INIT or RESERVED to collide
// with, and this item does. 403 meant both "not your name" and "reserved,
// non-transferable", and 405 meant both "never minted" and "record too big" — a
// wallet could not tell them apart. Owner-failure now reuses this contract's OWN
// ERR_NOT_OWNER (401), which is the identical condition already raised by
// AskTransfer, and the remaining record errors take fresh, unused numbers.
const ERR_NAME_EXPIRED_REC = 406;    // write access must not outlive ownership (V7-6)
const ERR_TOO_MANY_RECORDS = 407;    // per-name category cap (V7-22)
const ERR_RECORD_TOO_BIG = 416;      // record cell/tree exceeds the bound
const ERR_BAD_CATEGORY = 417;        // R12-5: category 0 is the "whole dict" selector
const ERR_BAD_RECORD_BODY = 418;     // R12-3-GAP: SetRecord body is not exactly 353 bits
const ERR_BAD_SUBDOMAIN = 70;        // TEP-81: subdomain must be byte-aligned
const ERR_ALREADY_IN_SYNC = 421;     // R14-3: AdoptItem on an item that is NOT out of step
const ERR_NEXT_RESOLVER_CAT = 422;   // R14-6: a name cannot delegate to another resolver
// R14-6: sha256("dns_next_resolver"), the TEP-81 delegation category.
const CATEGORY_DNS_NEXT_RESOLVER: int =
    0x19f02441ee588fdb26ee24b2568dd035c3c9206e11ab979be62e55558a1d17ff;

// ---- storage ----

struct ItemStorage {
    index: uint256          // nameHash
    collection: address
    owner: address?         // null until first InitOrReassign
    expiresAt: uint32       // 0 = never expires (reserved singles)
    isReserved: bool
    // TIER, on-chain. Marketplaces and indexers can read rarity straight off the
    // item without a second call to the registrar. 1=Mythic 2=Legendary 3=Epic
    // 4=Rare 5=Uncommon 6/7=Common.
    emojiCount: uint8
    // F-12 anti-stale-sync. Bumped by the registrar on every OWNER write and
    // carried through mint -> item -> SyncOwner -> registrar. A sync echoing an
    // old nonce is a stale view of ownership and must be discarded.
    syncNonce: uint32
    content: cell?          // TEP-64 individual content
    // R12: how many categories this name holds, so the per-name record count can
    // be bounded without walking the dict on every write (V7-22's technique).
    recordCount: uint8
    // R12: TEP-81 records for THIS name. dict uint256 category -> ref record cell.
    // This is the state that used to live in the shared resolver.
    records: cell?
}

fun ItemStorage.load(): ItemStorage {
    return ItemStorage.fromCell(contract.getData());
}

fun ItemStorage.save(self) {
    contract.setData(self.toCell());
}

// ---- messages ----

// TEP-62 standard
struct (0x5fcc3d14) AskTransfer {
    queryId: uint64
    newOwner: address
    responseDestination: address?
    customPayload: cell?
    forwardTonAmount: coins
    forwardPayload: RemainingBitsAndRefs
}

struct (0x05138d91) OwnershipAssigned {
    queryId: uint64
    prevOwner: address
    forwardPayload: RemainingBitsAndRefs
}

struct (0xd53276db) Excesses {
    queryId: uint64
}

struct (0x2fcb26a2) AskStaticData {
    queryId: uint64
}

struct (0x8b771735) ReportStaticData {
    queryId: uint64
    index: uint256
    collection: address
}

// custom (collection -> item)
struct (0x2b71c34f) InitOrReassign {
    queryId: uint64
    owner: address
    expiresAt: uint32
    isReserved: bool
    emojiCount: uint8       // tier, stored on-chain
    syncNonce: uint32       // F-12
    content: cell?
    authoritative: bool     // R7-10: minter-originated, so the registrar has already ruled
    // R14-3: this is the registrar's AdoptItem REPAIR, not a (re)issuance. See
    // the adopt branch in the handler for the guard that makes it non-seizing.
    adopt: bool
}

// R12-1-FIX. `authoritative` here means exactly what it means on InitOrReassign
// (R7-10): the registrar — not the collection admin — originated this write, and
// the registrar has already ruled on the term. See the long note in the handler.
struct (0x3c81aa02) UpdateExpiry {
    queryId: uint64
    newExpiresAt: uint32
    authoritative: bool     // R12-1-FIX: minter-originated, so the registrar has already ruled
    syncNonce: uint32       // R16-2: the issuance the REGISTRY records for this name
}

// custom (item -> collection)
struct (0x4d92bb13) SyncOwner {
    queryId: uint64
    index: uint256
    newOwner: address
    syncNonce: uint32       // F-12: the nonce this item was last minted with
}

// Fix #1: permissionless heal — anyone can pay to re-push the current owner
// down the sync chain if a prior sync bounced/desynced. Reads item state, so
// it can only ever assert the TRUE current owner; it cannot forge ownership.
struct (0x7e5a9c01) ResyncOwner {
    queryId: uint64
}

// R12: holder -> item. Write or delete one TEP-81 record for this name.
//
// R12-3 (HIGH). THIS DELIBERATELY DOES **NOT** REUSE THE RESOLVER'S OPCODE.
//
// It first shipped as 0xd4255c7a — emoji_resolver_v2's SetRecord — on the same
// reasoning that lets the collection and the item share 0x3c81aa02 for
// UpdateExpiry: same operation, and the item's shape simply drops the key it
// already knows. That reasoning does not survive here, and the difference is who
// builds the message.
//
// UpdateExpiry is an INTERNAL message: only the collection ever sends it, and the
// collection builds it correctly. SetRecord is USER-FACING — a front end builds
// it. And the two shapes are prefix-compatible:
//
//     resolver: op | queryId | labelHash:256 | category:256 | record:Maybe
//     item:     op | queryId | category:256  | record:Maybe
//
// Tolk's `lazy` union parsing does not assert the body was fully consumed, so a
// front end that half-migrates — aims at the item address but keeps the old
// builder — is ACCEPTED: the item reads `labelHash` as the category and the top
// bit of the real category as the Maybe flag. Measured: exit 0, recordCount 1,
// the wallet category left EMPTY. The UI says "record set", the item reports a
// record and pays rent on it, the name never resolves, and each mis-write burns
// one of the eight category slots. No error anywhere.
//
// A distinct opcode makes that unrepresentable: the old body now falls through to
// `else => throw 0xffff` and fails loudly on the first attempt.
struct (0x7e5a9c02) SetRecord {
    queryId: uint64
    category: uint256
    record: cell?           // null = delete this category
}

type AllowedMessage = AskTransfer | AskStaticData | InitOrReassign | UpdateExpiry
                    | ResyncOwner | SetRecord;

// ---- helpers ----

// F-10: the boundary MUST match the registrar's exactly. The registrar frees a
// name at `now >= expiresAt + GRACE` (inclusive). If this used `<=`, then at the
// single second where now == expiresAt + GRACE the registrar would re-issue the
// name while this item refused to reassign (ERR_STILL_VALID) — leaving the
// registry and resolver on the new owner and the NFT on the old one. One
// character, one second per name lifecycle, and a desync that ResyncOwner would
// then propagate backwards. Strict `<` closes it.
fun ItemStorage.isWithinGrace(self): bool {
    if (self.expiresAt == 0) {
        return true;    // never expires
    }
    return blockchain.now() < (self.expiresAt as int) + GRACE_PERIOD;
}

// Fix #1/#2: single place that emits SyncOwner to the collection with a
// BOUNCEABLE message and adequate value, so a failed relay comes back to
// onBouncedMessage instead of vanishing.
/**
 * V7-1: how much to forward down the sync chain. The caller already had to
 * cover forwardTonAmount + NOTIFY_VALUE + MIN_TRANSFER_GAS, so `spare` is never
 * below the floor; anything they sent beyond that funds a wider resolver
 * fan-out, up to NOTIFY_MAX.
 */
fun relayValue(msgValue: int, forwardAmount: int): int {
    val spare = msgValue - forwardAmount - MIN_TRANSFER_GAS;
    if (spare < NOTIFY_VALUE) { return NOTIFY_VALUE; }
    if (spare > NOTIFY_MAX)   { return NOTIFY_MAX; }
    return spare;
}

fun ItemStorage.sendSyncOwner(self, queryId: uint64, value: coins) {
    val sync = createMessage({
        bounce: BounceMode.Only256BitsOfBody,
        value: value,
        dest: self.collection,
        body: SyncOwner {
            queryId: queryId,
            index: self.index,
            newOwner: self.owner!,
            syncNonce: self.syncNonce,
        }
    });
    sync.send(SEND_MODE_PAY_FEES_SEPARATELY);
}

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

    var storage = ItemStorage.load();
    val msg = lazy AllowedMessage.fromSlice(in.body);

    match (msg) {
        InitOrReassign => {
            assert (in.senderAddress == storage.collection) throw ERR_NOT_COLLECTION;
            // R14-3. THE ADOPT BRANCH: A REPAIR, NOT AN ISSUANCE.
            //
            // AdoptItem on the registrar re-asserts the record it already holds
            // so that an item which is NOT FROM THE CURRENT ISSUANCE can be put
            // back in step. Two ways to get there, both previously unrepairable
            // by any op in the system:
            //   - the mint never landed (name sold before SetNftCollection was
            //     wired, or across a minter rotation): item nonce M, record N;
            //   - R13X-2 stamps nonce 0 on an admin-originated Mint, which can
            //     never equal a live record's nonce, so that item's relays are
            //     dropped by the F-12 guard forever.
            //
            // THE ONE GUARD THAT MAKES THIS SAFE lives here rather than at the
            // registrar, because no contract can read another's storage on TON.
            // Pushing an owner DOWNWARDS inverts the system's direction of truth
            // — ownership belongs to this item (transfer -> collection ->
            // OwnerSynced), the term belongs to the registrar — so an unguarded
            // re-mint from `names` would be a seizure primitive: buy the NFT on a
            // marketplace, have the seller's relay dropped, and anyone can hand it
            // back to the seller for the price of one message.
            //
            // The nonce separates the two cases exactly. If it MATCHES, this item
            // is from the current issuance and any owner difference is a real
            // transfer the registry has not heard about — the repair for that is
            // the upward ResyncOwner, and adopt must refuse. If it DIFFERS, this
            // item's owner field is not evidence of anything the registry ever
            // sanctioned. Adopt and ResyncOwner therefore partition the divergence
            // space and neither can do the other's job.
            //
            // Idempotent by construction: the registrar carries the record's OWN
            // nonce, so a successful adopt makes the next one fail here.
            if (msg.adopt) {
                // `adopt` is stamped false by the collection unless the write came
                // from the minter, so this is the registrar and nobody else.
                assert (storage.owner != null) throw ERR_NOT_INIT;
                assert (storage.syncNonce != msg.syncNonce) throw ERR_ALREADY_IN_SYNC;
                val ownerChanged = storage.owner! != msg.owner;
                storage.owner = msg.owner;
                storage.expiresAt = msg.expiresAt;
                storage.emojiCount = msg.emojiCount;
                storage.syncNonce = msg.syncNonce;
                // isReserved and content are NOT touched. The registrar holds
                // neither (NameRecord dropped isReserved in the July-23
                // simplification; the TEP-64 suffix lives here), so it has nothing
                // truthful to say about them — and AdoptItem is permissionless, so
                // there is no other honest source. Leaving them alone means adopt
                // can neither release a reserved foundation single into the market
                // nor repoint a holder's metadata.
                //
                // R12's record wipe is CONDITIONAL here, and this is the reason
                // adopt can be permissionless. The wipe exists so that a name
                // issued to a NEW holder never resolves to the previous one; when
                // the owner is unchanged there is no new holder, exactly as
                // renewal (UpdateExpiry) and the resolver's same-owner
                // SyncNameOwner already reason (R8-7). Without this, any stranger
                // could erase a live holder's wallet binding for the price of one
                // message, on any name whose item happened to be out of step.
                if (ownerChanged) {
                    storage.records = null;
                    storage.recordCount = 0;
                }
                storage.save();
                return;
            }
            // First init: owner == null. Reassign (post-grace re-registration or
            // foundation policy change on a reserved item) is allowed only when
            // the previous term is fully spent or the item is reserved — the
            // collection/registrar is trusted, this guard is defense-in-depth.
            // R7-2 (CRITICAL). `expiresAt == 0` is the never-expires sentinel, so
            // isWithinGrace() returns true for it FOREVER. An item carrying
            // (expiresAt == 0, isReserved == false) therefore failed this assert
            // on every future reassignment — permanently, by everyone, including
            // the registrar and the collection admin who wrote it. Measured:
            // exit 411 on every subsequent attempt, with any flag combination,
            // and still 411 after ten more years.
            //
            // That state is one boolean away from the DOCUMENTED foundation
            // seeding path, which is (expiresAt == 0, isReserved == true) and is
            // correctly recoverable. The same slip is also an attack: seize a
            // lapsed name's item this way and the registrar can never mint over
            // it, so the next buyer pays, the registry records them as owner,
            // and the NFT — the object marketplaces actually trade — stays with
            // whoever wrote it. Confirmed end to end in the sandbox.
            //
            // V7-9 already found and fixed the mirror of this bug one handler
            // below, in UpdateExpiry. The sentinel needs the same treatment
            // here: never-expires means "seeded, re-seedable", not "sealed".
            // R7-10: a mint that originated at the minter carries the
            // registrar's own availability ruling, and the registrar holds the
            // record while this contract holds only a replica of the term. Defer
            // to it. Admin-originated mints keep the clock check below, so the
            // conservative path is unchanged for everything except the one
            // sender that is definitionally the authority on issuance.
            if (storage.owner != null && !msg.authoritative) {
                assert (storage.isReserved
                     || storage.expiresAt == 0
                     || !storage.isWithinGrace()) throw ERR_STILL_VALID;
            }
            // V7-17 NOTE. expiresAt == 0 is the NEVER-EXPIRES sentinel HERE, but
            // it reads as "long expired" at the registrar — the same field with
            // opposite meanings. An AdminImport of 0 used to create a registry
            // record anyone could claim over an item that could never be
            // reassigned to them, divorcing the two permanently with no repair
            // op. That is now blocked at the source: AdminImport requires
            // expiresAt > now. It is deliberately NOT re-asserted here, because
            // the collection admin legitimately seeds foundation singles with
            // expiresAt == 0 and this guard would break that path.
            // R7-5. `isReserved` does two things at once: it makes the item
            // permanently NON-TRANSFERABLE (AskTransfer throws 403) and it acts
            // as an unconditional reassignment licence in the guard above. So
            // flipping it on an item somebody already owns takes their asset out
            // of the market AND hands the collection admin a standing right to
            // re-take it -- while the registrar still records them as the owner
            // and still charges them to renew it.
            //
            // The flag exists to seed foundation singles, which is a FIRST-mint
            // operation. Pinning it at first init preserves that entirely and
            // removes the mid-life flip, which had no legitimate use.
            //
            // R8-11. R7-5 pinned the flag at first init to kill the mid-life
            // flip. It closed a seizure primitive and opened a worse one by
            // omission: there was then NO path to clear the flag, so a reserved
            // single that the foundation later RELEASES — by AdminMint or by
            // winning it at auction — stayed non-transferable forever. Two
            // independent audit lenses reproduced it, one paying a 300.5 GRAM
            // hammer price for an asset the winner could never sell.
            //
            // The two directions are not symmetric and should never have been
            // treated as one rule:
            //   setting it ON mid-life  takes a live asset out of the market and
            //                           hands the admin a standing re-take right
            //   clearing it OFF         releases an asset INTO the market and
            //                           removes a right the admin held
            // So the flag is write-once ON and always clearable OFF —
            // monotonically decreasing after first mint. R7-5's property is
            // preserved exactly; only the escape hatch it forgot is added.
            if (storage.owner == null) {
                storage.isReserved = msg.isReserved;
            } else if (!msg.isReserved) {
                storage.isReserved = false;
            }
            storage.owner = msg.owner;
            storage.expiresAt = msg.expiresAt;
            storage.emojiCount = msg.emojiCount;
            storage.syncNonce = msg.syncNonce;
            // Fix #3: always overwrite content on (re)assign so a reassigned
            // name can never inherit the previous owner's content — including
            // a formerly-reserved single's "coming soon" note.
            storage.content = msg.content;
            // R12: and WIPE THE RECORDS, for exactly the same reason. This is the
            // local equivalent of the resolver's SyncNameOwner wipe: a name issued
            // to a new holder after a lapse must never resolve to the previous
            // one's wallet. Unconditional here — an InitOrReassign is by
            // definition a (re)issuance, so there is no "same owner" case to
            // preserve records for (renewal uses UpdateExpiry, which does not
            // touch them).
            storage.records = null;
            storage.recordCount = 0;
            storage.save();
        }

        UpdateExpiry => {
            assert (in.senderAddress == storage.collection) throw ERR_NOT_COLLECTION;
            assert (storage.owner != null) throw ERR_NOT_INIT;
            // Fix #5: expiry may only be EXTENDED, never shortened. Closes the
            // admin "shorten -> wait -> reassign" ownership-theft path.
            //
            // V7-9: this guard was INVERTED relative to that comment. `assert(A
            // || B)` passes whenever A holds, so `storage.expiresAt == 0` — the
            // never-expires sentinel — made the assert unconditionally true and
            // a never-expires item accepted ANY new value, including a past one.
            // Confirmed: expiresAt 0 -> UpdateExpiry(1) -> exit 0, item now
            // outside grace and reassignable. That is precisely the theft path
            // Fix #5 was written to close, left open for exactly the items it
            // most needed to protect.
            assert (storage.expiresAt != 0 && msg.newExpiresAt >= storage.expiresAt)
                throw ERR_EXPIRY_NOT_EXTEND;
            // R12-1. AN EXTENSION MUST NOT RESURRECT A DEAD HOLDER'S RECORDS.
            //
            // This is R8-2's rule, which the shared resolver already enforced, moved
            // to where the data now lives. Past expiry + grace the name is nobody's:
            // dnsresolve MASKS the records (returns 0) but they are still sitting in
            // storage, still owned by whoever held the name last. Extending the term
            // un-masked them — the entry came back live with the FORMER holder's
            // owner and the FORMER holder's wallet record.
            //
            // Today the registrar refuses to renew or MakePermanent a lapsed name,
            // so nothing reaches this. That is exactly the objection: the guard lived
            // entirely in a DIFFERENT contract, which is the coupling R12 exists to
            // remove. A contract that owns the data should not depend on a caller it
            // cannot see to keep that data honest.
            //
            // R12-1-FIX (HIGH). THE FIRST CUT OF THIS GUARD DESTROYED A *PAYING*
            // HOLDER'S RECORDS.
            //
            // The two contracts rule on grace at different instants. The registrar
            // rules at ACCEPTANCE, against the record it owns. The item re-rules at
            // DELIVERY — two hops and several seconds later — against its own,
            // still-old `expiresAt`. A RenewName or MakePermanent submitted in the
            // last seconds of grace is therefore accepted and PAID FOR, and then
            // lands on an item that has meanwhile decided the name is dead. Exit 0
            // at every hop, term extended correctly on both sides, holder's records
            // silently gone. Measured: wiped in 11 of 24 timing configurations, and
            // MakePermanent (~1000 GRAM) sits in the same window.
            //
            // This is R7-10's problem exactly, one message type over: the item's
            // replica of the term is stale by construction, so it must not be the
            // authority on a question the registrar has already answered. Same
            // remedy — the minter's writes carry their authority with them, the
            // admin's do not and keep the conservative clock check.
            //
            // The R12-1 property survives intact. The resurrection path it closed is
            // an extension arriving on a name the REGISTRAR considers lapsed, and the
            // registrar refuses to originate one — so an authoritative extension is
            // never a resurrection. An admin-originated extension still wipes, and a
            // reassignment to a new holder still wipes unconditionally above.
            // R16-2 (MEDIUM). THE EXEMPTION ABOVE ASSUMED THE TWO CONTRACTS AGREE
            // ABOUT *WHICH ISSUANCE* IS LIVE, AND NOTHING ENFORCED THAT.
            //
            // "The registrar refuses to originate an extension on a lapsed name"
            // is true of the name — not of THIS ITEM. When the registry and the
            // item have diverged (the R13X-1 / R14-3 state: the registrar re-issued
            // the name to a new owner, the mint never landed because the minter was
            // rotated away), the registrar considers the name perfectly live and
            // will happily originate an authoritative extension — onto an item that
            // is past grace and still owned by the PREVIOUS holder. The exemption
            // then does exactly what R12-1 exists to prevent: isWithinGrace() flips
            // back to true and the dead holder's wallet record is un-masked, so the
            // name resolves to THEM while somebody else holds the registry record
            // and paid for it. Measured before this fix: a full walk from the real
            // config-#4 root returned the previous holder's address for a name the
            // new owner had just bought for 20.29 GRAM. It also restored the
            // previous holder's ability to sell the NFT (AskTransfer 410 -> 0).
            //
            // PushTerm is the cheapest door (permissionless, ~0.12 GRAM) but not
            // the only one — RenewName and MakePermanent emit the identical
            // authoritative message, so the new owner renewing their OWN name
            // triggers it with no attacker anywhere in the loop.
            //
            // The nonce is the only fact that separates the two cases, and it is
            // already the fact this system uses for exactly this question: F-12's
            // sentinel partitions the sync space by it, and AdoptItem carries it to
            // decide whether a repair is legitimate. An extension for the issuance
            // this item actually holds keeps R12-1-FIX's exemption in full; an
            // extension for a DIFFERENT issuance is not authoritative about this
            // item's records, because it is not about this item's holder at all.
            //
            // Pure tightening: in-step items are unaffected (same nonce), the
            // R12-1-FIX last-seconds-of-grace renewal is unaffected (same nonce),
            // and the admin path never had the exemption.
            val sameIssuance = msg.syncNonce == storage.syncNonce;
            if ((!msg.authoritative || !sameIssuance) && !storage.isWithinGrace()) {
                storage.records = null;
                storage.recordCount = 0;
            }
            storage.expiresAt = msg.newExpiresAt;
            storage.save();
        }

        AskTransfer => {
            assert (storage.owner != null) throw ERR_NOT_INIT;
            val owner = storage.owner!;
            assert (in.senderAddress == owner) throw ERR_NOT_OWNER;
            assert (!storage.isReserved) throw ERR_RESERVED;
            // ===== R17 CANDIDATE-1 PROPOSED FIX (audit copy only) =====
            assert (storage.syncNonce != 0) throw 423;
            assert (storage.isWithinGrace()) throw ERR_EXPIRED;
            // R9-5. BASECHAIN ONLY, like the reference nft-item.fc `force_chain`.
            //
            // The reference TEP-62 item throws 333 on a non-basechain owner. Ours
            // accepted any workchain, and a transfer is IRREVERSIBLE: the item
            // rebinds `owner` and relays SyncOwner up to the registrar, so a
            // masterchain destination puts the name — and its resolution record —
            // behind an address no basechain contract in this system can be sent
            // to. There is no admin recovery; the item obeys its owner.
            //
            // This codebase already reached the same conclusion once, from the
            // other direction: F-11 / R7-17 made partner payouts basechain-only
            // (ERR_BAD_PARTNER_WC) for exactly this reason. A holder losing their
            // own name to a typo'd workchain is the worse case of the two.
            assert (msg.newOwner.getWorkchainAndHash().0 == 0) throw ERR_BAD_WORKCHAIN;
            assert (in.valueCoins >= msg.forwardTonAmount + NOTIFY_VALUE + MIN_TRANSFER_GAS)
                throw ERR_INSUFFICIENT_VALUE;
            // R14B1-13. A TRUNCATED TEP-62 `transfer` MOVED THE NAME AND EMITTED A
            // NOTIFICATION NOBODY CAN PARSE.
            //
            // TEP-62's transfer body ends `forward_amount:(VarUInteger 16)
            // forward_payload:(Either Cell ^Cell)`, so at least ONE bit must remain
            // after `forward_amount`. `RemainingBitsAndRefs` accepts zero of them
            // happily, and the reference nft-item.fc does not:
            //
            //     throw_unless(708, slice_bits(in_msg_body) >= 1);
            //
            // Measured, with a body ending immediately after `forward_amount`:
            // EXIT 0, ownership moved, and the emitted `ownership_assigned` carried
            // 0 BITS AND 0 REFS where `forward_payload` must begin.
            //
            // That combination is the harm, not the missing bit. A conformant
            // reader on the other end does `in_msg_body~load_int(1)` (or the
            // equivalent Either parse) and UNDERFLOWS — exit 9 — while the transfer
            // that produced it has already succeeded. `ownership_assigned` is sent
            // NON-BOUNCEABLE by construction (it carries `forwardTonAmount` to a
            // possibly-uninit address), so the failure never travels back: an
            // escrow or marketplace contract holding the name is left never having
            // learned it received it, with no message to retry and no way to
            // release it. A stranded name, from a body a sloppy client can produce
            // by accident.
            //
            // Placed after the value assert so an underfunded transfer still reads
            // as 412 (the more common and more actionable failure) rather than as a
            // format error.
            assert (msg.forwardPayload.remainingBitsCount() >= 1) throw ERR_NO_FORWARD_PAYLOAD;

            // R12-2: wipe only on a REAL change of owner. Wiping unconditionally
            // also cleared the records of a holder transferring to THEMSELVES —
            // which is not a hypothetical: it is the shape of every no-op or
            // book-keeping transfer a wallet might make. The security property is
            // about the name changing hands, so condition it on exactly that.
            // (An escrow round-trip through a marketplace is two GENUINE owner
            // changes and still wipes, which is the correct, conservative answer.)
            val ownerChanged = msg.newOwner != owner;
            storage.owner = msg.newOwner;
            // R12. A SOLD NAME MUST NEVER RESOLVE TO THE SELLER.
            //
            // This is the property emoji_resolver_v2's SyncNameOwner wipe existed
            // to guarantee, and it is now enforced in the same transaction that
            // moves ownership rather than three messages later. That closes the
            // window the old design had by construction: the wipe used to travel
            // item -> collection -> registrar -> resolver with IGNORE_ERRORS on the
            // last hop, so an underfunded fan-out could leave the buyer owning a
            // name that still paid the seller (V7-1). Here it cannot be dropped,
            // cannot be underfunded, and cannot arrive late.
            //
            // Stricter than ENS, deliberately, and unchanged from v2's semantics:
            // the buyer sets their own record.
            if (ownerChanged) {
                storage.records = null;
                storage.recordCount = 0;
            }
            storage.save();

            // keep the registry of record in sync: item -> collection -> registrar
            // (bounceable + funded; a failed relay returns to onBouncedMessage)
            // V7-1: forward the sender's surplus so a multi-resolver fan-out is
            // actually funded, instead of a fixed amount sized for one resolver.
            storage.sendSyncOwner(msg.queryId,
                relayValue(in.valueCoins as int, msg.forwardTonAmount as int) as coins);

            if (msg.forwardTonAmount > 0) {
                val notify = createMessage({
                    bounce: BounceMode.NoBounce,
                    value: msg.forwardTonAmount,
                    dest: msg.newOwner,
                    body: OwnershipAssigned {
                        queryId: msg.queryId,
                        prevOwner: owner,
                        forwardPayload: msg.forwardPayload,
                    }
                });
                notify.send(SEND_MODE_PAY_FEES_SEPARATELY);
            }

            if (msg.responseDestination != null) {
                // V7-15: the Excesses message carries the REMAINING INBOUND VALUE
                // (mode 64), but the two sends above used PAY_FEES_SEPARATELY, so
                // their forward fees came off this item's own balance. Measured
                // before the fix: one transfer with a responseDestination left the
                // item at 0.0359 GRAM — BELOW its 0.05 rent floor. Repeat that and
                // the item drifts toward frozen, taking the name with it.
                //
                // Reserve the rent floor, then send what is genuinely left over.
                // RESERVE_MODE_AT_MOST clamps to the balance, so this can never
                // fail on a thin item; CARRY_ALL_BALANCE then sends exactly the
                // surplus above the floor. TEP-62 still gets its Excesses message
                // — which mode 64 alone would have skipped once the item was
                // short — and the item keeps its storage.
                reserveGramsOnBalance(ITEM_MIN_STORAGE as coins, RESERVE_MODE_AT_MOST);
                val excess = createMessage({
                    bounce: BounceMode.NoBounce,
                    value: 0,
                    dest: msg.responseDestination!,
                    body: Excesses { queryId: msg.queryId }
                });
                excess.send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
            }
        }

        ResyncOwner => {
            // Fix #1: permissionless desync heal. Requires the name to be
            // initialized; re-pushes the item's CURRENT owner. Cannot forge
            // ownership (reads storage.owner). Caller must fund the relay.
            assert (storage.owner != null) throw ERR_NOT_INIT;
            assert (in.valueCoins >= NOTIFY_VALUE + MIN_TRANSFER_GAS) throw ERR_INSUFFICIENT_VALUE;
            // V7-1: a healer who pays more heals more resolvers. This is the
            // only recovery path when a fan-out was skipped, so it must be able
            // to fund the full set.
            storage.sendSyncOwner(msg.queryId, relayValue(in.valueCoins as int, 0) as coins);
        }

        // R12: the holder writes their own records, directly on their own name.
        SetRecord => {
            // R12-3-GAP. THE OPCODE CHANGE ALONE DID NOT CLOSE THE CLASS.
            //
            // R12-3 gave this handler its own opcode so that the resolver's
            // prefix-compatible body — which carries an extra leading labelHash:256
            // — would fail loudly instead of being silently misread. That closed
            // *old opcode + old shape*. It did not close *NEW opcode + old shape*:
            // a front end that updates the opcode constant (a one-line change, and
            // the obvious response to a rejected message) but keeps the old builder
            // is back to exit 0 with an empty wallet category.
            //
            // Tolk's `lazy` union parsing does not assert the body was fully
            // consumed, so shape confusion can only be ruled out by measuring. The
            // body is exactly op(32) + queryId(64) + category(256) + Maybe(1) = 353
            // bits, with the record itself in a ref. Anything else is a different
            // message wearing this opcode.
            assert (in.body.remainingBitsCount() == 353) throw ERR_BAD_RECORD_BODY;
            assert (storage.owner != null) throw ERR_NOT_INIT;
            assert (in.senderAddress == storage.owner!) throw ERR_NOT_OWNER;
            // R12-5: category 0 is TEP-81's "return the whole record dict" selector,
            // so `dnsresolve` intercepts it before any lookup and a record stored
            // under it can never be read back. Accepting the write consumed one of
            // the eight slots and charged rent for data that is unreachable by
            // construction. Refuse it instead of storing an invisible record.
            assert (msg.category != 0) throw ERR_BAD_CATEGORY;
            // R14-6. A NAME CANNOT DELEGATE, SO IT MUST NOT BE ABLE TO CLAIM IT DOES.
            //
            // `sha256("dns_next_resolver")` is the slot a TEP-81 client reads to
            // continue resolution somewhere else. A holder could write it on their
            // own name and point at another name — or at their own — and a client
            // that follows the hop without bounding it walks in a circle. Measured
            // against our own contracts: item A's record pointing at item B and B's
            // back at A, walked with the hop cap removed, ran until the caller gave
            // up. Real clients bound their hops, but wrappers/tonDnsClient.ts is
            // the file we hand integrators and it must not be the thing that hangs.
            //
            // THE SAME ARGUMENT R12-5 MADE ABOUT CATEGORY 0: refuse a write that
            // can never be read back as its author intends, rather than store an
            // unreachable record, burn one of the eight slots and charge rent for
            // it. `dnsresolve` here returns `totalBits` for EVERY answer — the
            // whole query, always — because an item is one name and answers only
            // for itself; the branch above it returns (0, null) the moment any
            // label remains. So a next_resolver stored here can never be returned
            // as a PARTIAL resolution, which is the only form TEP-81 gives it
            // meaning in. It can only surface as a terminal answer for this
            // category, where it means nothing to a conforming client and means
            // "hop" to a naive one.
            //
            // IT BREAKS NO SUBDOMAIN DELEGATION, because there is none to break:
            // `sub.name.emoji` already resolves to (0, null) before the record dict
            // is consulted at all. `.ton`'s nft-item.fc does implement that shape —
            // return (8, next_resolver) for the residual label — and if a future
            // item version wants it, it ships as new item CODE, which moves every
            // item address anyway.
            //
            // The 0xba93 record TAG is deliberately NOT sniffed under other
            // categories. Records are opaque blobs by design, a tag check would be
            // incomplete (nest it one cell down and it disappears), and a
            // next_resolver-shaped cell filed under `wallet` is simply a malformed
            // wallet record, indistinguishable from any other garbage a holder is
            // free to store. The client-side hop bound and cycle detector are what
            // make the walk provably terminating; this closes the one slot that is
            // specifically an instruction to hop.
            assert (msg.category != CATEGORY_DNS_NEXT_RESOLVER) throw ERR_NEXT_RESOLVER_CAT;
            // V7-6: write access must not outlive ownership. A lapsed holder wrote
            // freely to the shared resolver for as long as the entry survived;
            // here the same rule is enforced against this name's own term.
            assert (storage.isWithinGrace()) throw ERR_NAME_EXPIRED_REC;

            var records: dict = storage.records;
            if (msg.record != null) {
                val rc = msg.record!;
                val rs = rc.beginParse();
                // bound the ROOT cell...
                assert (rs.remainingBitsCount() <= MAX_RECORD_BITS
                     && rs.remainingRefsCount() <= MAX_RECORD_REFS) throw ERR_RECORD_TOO_BIG;
                // ...and then the WHOLE TREE (V7-5: the root check alone is not a
                // bound — a root at the limits can carry an arbitrary subtree).
                // calculateSize returns not-ok once traversal exceeds maxCells,
                // which is itself the rejection.
                val (rCells, rBits, _rRefs, sizeOk) = rc.calculateSize(MAX_RECORD_CELLS);
                assert (sizeOk) throw ERR_RECORD_TOO_BIG;
                assert (rCells! <= MAX_RECORD_CELLS && rBits! <= MAX_RECORD_TOTAL_BITS)
                    throw ERR_RECORD_TOO_BIG;
                // V7-22: only a NEW category grows the state, so overwriting an
                // existing one is always allowed.
                val (_prev, existed) = records.uDictGetRef(256, msg.category as int);
                if (!existed) {
                    assert ((storage.recordCount as int) < MAX_CATEGORIES_PER_NAME)
                        throw ERR_TOO_MANY_RECORDS;
                    storage.recordCount = ((storage.recordCount as int) + 1) as uint8;
                }
                records.uDictSetRef(256, msg.category as int, rc);
            } else {
                val (_p2, had) = records.uDictGetRef(256, msg.category as int);
                if (had && (storage.recordCount as int) > 0) {
                    storage.recordCount = ((storage.recordCount as int) - 1) as uint8;
                }
                records.uDictDelete(256, msg.category as int);
            }
            storage.records = records;
            storage.save();
        }

        AskStaticData => {
            val report = createMessage({
                bounce: BounceMode.NoBounce,
                value: 0,
                dest: in.senderAddress,
                body: ReportStaticData {
                    queryId: msg.queryId,
                    index: storage.index,
                    collection: storage.collection,
                }
            });
            report.send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_IGNORE_ERRORS);
        }

        else => {
            throw 0xffff;
        }
    }
}

// ---- bounce handler ----
//
// Fix #1: if a SyncOwner relay bounces (collection rejected / under-gas), the
// ownership change on THIS item is still legitimate — we do NOT revert it.
// The desync is recoverable by anyone calling ResyncOwner. We deliberately
// no-op here (ownership stays as set) rather than silently dropping the fact.
fun onBouncedMessage(in: InMessageBounced) {
    // Ownership on the item is authoritative and already committed. A bounced
    // SyncOwner means the registry lags; heal via the permissionless
    // ResyncOwner op. No state change here (reverting would strand the NFT).
    return;
}

// ---- get methods ----

// TEP-62 required
get fun get_nft_data(): (bool, uint256, address, address?, cell?) {
    val storage = ItemStorage.load();
    return (storage.owner != null, storage.index, storage.collection, storage.owner, storage.content);
}

// project-specific: the rights record
get fun get_name_record(): (uint32, bool, bool) {
    val storage = ItemStorage.load();
    return (storage.expiresAt, storage.isReserved, storage.isWithinGrace());
}


/// Tier as stored on-chain, for marketplaces and indexers.
/// 1 Mythic · 2 Legendary · 3 Epic · 4 Rare · 5 Uncommon · 6-7 Common
get fun get_tier(): (int, int) {
    val st = ItemStorage.load();
    return (st.emojiCount, st.syncNonce);
}

/// Everything an indexer needs in one call.
get fun get_name_data(): (int, address?, int, int, bool) {
    val st = ItemStorage.load();
    return (st.index, st.owner, st.expiresAt, st.emojiCount, st.isReserved);
}

/**
 * R12. TEP-81 — THIS NAME ANSWERS FOR ITSELF.
 *
 * The shape `.ton`'s domain item uses, and the reason the whole namespace is no
 * longer bounded by one contract's state. The collection consumes the zone label
 * and this name's label, leaving the trailing separator, and points the client
 * here; this method then answers from its own storage.
 *
 *   root        "\0ton\0emojiverse\0<name>\0"  -> consumes "\0ton",        -> .ton collection
 *   .ton coll   "\0emojiverse\0<name>\0"       -> consumes "\0emojiverse", -> our zone
 *   our coll    "\0<name>\0"                   -> consumes "\0<name>",     -> THIS ITEM
 *   this item   "\0"                           -> resolved, returns records
 *
 * A leading \0 is the self-reference byte TEP-81 requires of every non-root
 * resolver; it is skipped if present, matching the reference nft-item.fc. Once it
 * is gone nothing must remain — this item is one name, not a zone, so a further
 * label is not something it can answer and it reports NOT FOUND rather than
 * guessing.
 *
 * F-6 / R8-2 PARITY: a name past expiry + grace is nobody's, so it must stop
 * resolving. That check lived in the resolver and is now local, which means it can
 * no longer be out of step with the term this contract actually holds.
 */
get fun dnsresolve(subdomain: slice, category: uint256): (int, cell?) {
    var s = subdomain;
    val totalBits = s.remainingBitsCount();
    // TEP-81: the internal representation is whole bytes. The reference root
    // resolver throws 70 rather than mis-parsing a ragged slice; match it.
    assert (totalBits % 8 == 0) throw ERR_BAD_SUBDOMAIN;
    if (totalBits == 0) {
        return (0, null);       // 0 resolved bits means LOOKUP FAILED
    }
    val storage = ItemStorage.load();
    // an unissued name resolves to nothing (the item may exist but hold no owner)
    if (storage.owner == null) {
        return (0, null);
    }
    // F-6: past expiry + grace this name is nobody's — never point at a former
    // holder's wallet.
    if (!storage.isWithinGrace()) {
        return (0, null);
    }
    // skip the self-reference byte if present
    if (s.preloadUint(8) == 0) {
        s.skipBits(8);
    }
    // anything left is a sub-subdomain, which one name cannot serve
    if (s.remainingBitsCount() != 0) {
        return (0, null);
    }
    if (storage.records == null) {
        // issued, live, but the holder has set no records yet: RESOLVED, empty.
        // Distinct from (0, null) — the name exists, it simply points nowhere.
        return (totalBits, null);
    }
    if (category == 0) {
        return (totalBits, storage.records);    // whole dict, per TEP-81
    }
    val records: dict = storage.records;
    val (recordCell, exists) = records.uDictGetRef(256, category as int);
    if (!exists) {
        return (totalBits, null);
    }
    return (totalBits, recordCell);
}

/// R12 observability: (recordCount, hasRecords). Lets an indexer see whether a
/// name carries records without decoding the dict.
get fun get_records(): (int, cell?) {
    val st = ItemStorage.load();
    return (st.recordCount, st.records);
}
