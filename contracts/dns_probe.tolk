// dns_probe.tolk — a minimal TEP-81 resolver.
//
// Answers any subdomain query with one admin-set address. That is all it does.
//
// Its only purpose is to verify that a DNS delegation chain terminates here:
//   config #4 root -> <a .ton domain> -> this contract
//
// There is deliberately nothing here about names, registries, ownership,
// pricing or normalization. It is a wildcard: it does not store which labels
// exist, so its state reveals nothing about what anyone intends to register.
// Its code hash is unrelated to any production contract, so a deployment cannot
// be correlated with one later.

tolk 1.4.2

const ERR_NOT_ADMIN: int = 401;

// TON DNS record prefixes (TEP-81)
const DNS_SMC_ADDRESS: int = 0x9fd3;

struct Storage {
    admin: address
    target: address     // every query resolves here
}

fun loadStorage(): Storage {
    return Storage.fromCell(contract.getData());
}

struct (0x00000001) SetTarget {
    queryId: uint64
    target: address
}

type IncomingMessage = SetTarget;

fun onInternalMessage(in: InMessage) {
    if (in.body.remainingBitsCount() < 32) {
        return;                     // plain top-up
    }
    var st = loadStorage();
    val msg = lazy IncomingMessage.fromSlice(in.body);

    match (msg) {
        SetTarget => {
            assert(in.senderAddress == st.admin) throw ERR_NOT_ADMIN;
            st.target = msg.target;
            contract.setData(st.toCell());
        }
        else => {
            return;
        }
    }
}

fun onBouncedMessage(in: InMessageBounced) {
    return;
}

/**
 * TEP-81. Returns (bitsConsumed, record).
 *
 * Wildcard by design — any label resolves to the same address. That is what
 * makes it information-free: the contract cannot tell you which names matter,
 * because it does not know.
 */
get fun dnsresolve(subdomain: slice, category: uint256): (int, cell?) {
    var s = subdomain;
    val totalBits = s.remainingBitsCount();

    if (totalBits == 0) {
        return (0, null);
    }

    // Some clients prefix a \0 self-reference byte; tolerate it either way.
    if (totalBits >= 8 && s.preloadUint(8) == 0) {
        s.loadUint(8);
    }

    val st = loadStorage();
    val walletRecord = beginCell()
        .storeUint(DNS_SMC_ADDRESS, 16)
        .storeAddress(st.target)
        .storeUint(0, 8)            // flags: no capabilities
        .endCell();

    // Category 0 means "return ALL records", and the standard requires a
    // DICTIONARY of category -> record ref. Returning the bare record here made
    // real clients fail with "not enough refs" — they try to load refs that a
    // plain record cell does not have. Caught against tonapi, not in sandbox.
    if (category == 0) {
        var records = createEmptyMap<uint256, cell>();
        records.set(stringSha256("wallet") as uint256, walletRecord);
        return (totalBits, records.toLowLevelDict());
    }

    if (category == stringSha256("wallet")) {
        return (totalBits, walletRecord);
    }

    // label recognised, nothing stored for that category
    return (totalBits, null);
}

get fun probeTarget(): address {
    return loadStorage().target;
}

get fun probeAdmin(): address {
    return loadStorage().admin;
}
