// mock_registrar.tolk — sandbox stand-in for emoji_registrar.tolk
// Implements EXACTLY the NFT-layer + resolver interface from
// NFT_LAYER_INTEGRATION.md, so the four-contract chain can be proven before
// the patch is merged into the real registrar:
//
//   RegisterStub (test admin)  -> Mint to collection + SyncNameOwner to resolver
//   OwnerSynced (collection)   -> SyncNameOwner to resolver   [the wipe path]
//
// The real registrar replaces this contract 1:1: same opcodes, same bodies.

tolk 1.4

const ERR_NOT_ADMIN = 401;
const ERR_NOT_COLLECTION = 402;

struct MockRegistrarStorage {
    admin: address
    collection: address
    resolver: address
}

fun MockRegistrarStorage.load(): MockRegistrarStorage {
    return MockRegistrarStorage.fromCell(contract.getData());
}

// test-only: simulates a successful paid registration
struct (0xf0011234) RegisterStub {
    queryId: uint64
    nameHash: uint256
    owner: address
    expiresAt: uint32
    isReserved: bool
    individualContent: cell
}

// from collection (item transfer happened)
struct (0x5ea3cc24) OwnerSynced {
    queryId: uint64
    nameHash: uint256
    newOwner: address
}

// to collection
struct (0x1f04537a) Mint {
    queryId: uint64
    nameHash: uint256
    owner: address
    expiresAt: uint32
    isReserved: bool
    emojiCount: uint8       // tier — must byte-match the real registrar
    syncNonce: uint32       // F-12
    adopt: bool             // R14-3 — must byte-match the real registrar's MintFwd
    individualContent: cell
    label: cell?            // R20-7 — must byte-match the real registrar's MintFwd
}

// to resolver
struct (0xb2033a58) SyncNameOwner {
    queryId: uint64
    labelHash: uint256
    newOwner: address
    expiresAt: uint32       // F-6: the resolver now gates resolution on the term
}

const MINT_VALUE = 50000000;        // 0.05 GRAM
const SYNC_VALUE = 30000000;        // 0.03 GRAM

type AllowedMessage = RegisterStub | OwnerSynced;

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

    val storage = MockRegistrarStorage.load();
    val msg = lazy AllowedMessage.fromSlice(in.body);

    match (msg) {
        RegisterStub => {
            assert (in.senderAddress == storage.admin) throw ERR_NOT_ADMIN;
            // 1. mint/reassign the NFT
            val toColl = createMessage({
                bounce: BounceMode.NoBounce,
                value: MINT_VALUE,
                dest: storage.collection,
                body: Mint {
                    queryId: msg.queryId,
                    nameHash: msg.nameHash,
                    owner: msg.owner,
                    expiresAt: msg.expiresAt,
                    isReserved: msg.isReserved,
                    emojiCount: 2,          // stub tier; the mock has no registry
                    syncNonce: 1,           // first issuance
                    adopt: false,           // R14-3: a stub mint is an issuance, never a repair

                    individualContent: msg.individualContent,
                    label: null,            // R20-7: the stub has no rawName to bind
                }
            });
            toColl.send(SEND_MODE_PAY_FEES_SEPARATELY);
            // 2. bind ownership in the resolver (wipes any stale records)
            val toResolver = createMessage({
                bounce: BounceMode.NoBounce,
                value: SYNC_VALUE,
                dest: storage.resolver,
                body: SyncNameOwner {
                    queryId: msg.queryId,
                    labelHash: msg.nameHash,
                    newOwner: msg.owner,
                    expiresAt: msg.expiresAt,
                }
            });
            toResolver.send(SEND_MODE_PAY_FEES_SEPARATELY);
        }

        OwnerSynced => {
            assert (in.senderAddress == storage.collection) throw ERR_NOT_COLLECTION;
            // NFT changed hands -> rebind owner + wipe records in the resolver
            val toResolver = createMessage({
                bounce: BounceMode.NoBounce,
                value: 0,
                dest: storage.resolver,
                body: SyncNameOwner {
                    queryId: msg.queryId,
                    labelHash: msg.nameHash,
                    newOwner: msg.newOwner,
                    // the mock does not track terms; 0 = never expires, which
                    // keeps the transfer path testable in isolation
                    expiresAt: 0,
                }
            });
            toResolver.send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_IGNORE_ERRORS);
        }

        else => {
            throw 0xffff;
        }
    }
}

get fun config(): (address, address, address) {
    val storage = MockRegistrarStorage.load();
    return (storage.admin, storage.collection, storage.resolver);
}
