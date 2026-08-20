// dns_parent.tolk — P1 ONLY. A stand-in for the `emojiverse.ton` domain item.
//
// NOT FOR DEPLOYMENT. This exists so the delegation chain that the product
// depends on can be walked end to end on a private network:
//
//     config #4 root  ->  .ton collection  ->  emojiverse.ton  ->  our resolver
//                                              ^^^^^^^^^^^^^^^
//                                              this contract stands here
//
// WHY IT IS NEEDED
// ----------------
// tests/DnsResolution.spec.ts calls our resolver's dnsresolve with a suffix
// slice THE TEST BUILDS ITSELF. Nothing in 606 tests has ever involved a real
// parent, so nothing has ever verified that the bytes a parent actually hands
// down are the bytes our resolver expects. That is the single largest gap
// between "the tests pass" and "the product works".
//
// THE OPEN QUESTION THIS CONTRACT LETS US SETTLE
// ---------------------------------------------
// TEP-81 says a resolver returns `resolved_bits` = the length of the prefix it
// resolved, and the client then re-queries the next resolver with ONLY the
// unresolved remainder. It also says a non-root resolver's initial request must
// begin with a `\0` self-reference byte. Those two rules interact, and the
// interaction decides exactly what our resolver receives.
//
// Rather than hard-code one reading of the spec, this contract implements BOTH
// plausible parent behaviours behind a storage flag, so scripts/p1-dns-walk.ts
// can run the walk under each and report which one our resolver is compatible
// with. An empirical answer beats a confident one.
//
//   mode 0 — CONSUME_SELF_REF: consume a leading \0 (8 bits) and delegate the
//            rest. This is what a .ton domain item appears to do: the parent
//            collection has already eaten "emojiverse\0", the item is handed
//            "\0<label>\0", and it passes "<label>\0" onward.
//
//   mode 1 — CONSUME_NOTHING_BUT_ONE_BIT: return resolved_bits = 8 without a
//            leading \0 present, i.e. claim one byte of the label itself. This
//            is the naive reading, and if our resolver only works under it that
//            is a finding, because real parents do not behave this way.
//
//   mode 2 — CONSUME_FIRST_LABEL: eat the first label including its \0 and
//            delegate the remainder. This models BOTH a native TLD root (a
//            config-#4 entry for `.emoji` consuming "emoji\0") AND a `.ton` NFT
//            collection consuming "emojiverse\0". It is the mode that makes the
//            ROOT-AGNOSTIC claim testable: a name registered once must resolve
//            identically whether it arrives via `.emojiverse.ton` or via a native
//            `.emoji` root, because that equivalence is the whole reason
//            pursuing `.emoji` later costs zero architecture. See
//            tests/R7RootAgnostic.spec.ts and docs/ROOT_STRATEGY.md.
//            NOTE: mode 2 eats the label's \0 too, which BREAKS a multi-hop
//            chain. Kept because that breakage is the finding — see mode 3.
//
//   mode 3 — CONSUME_LABEL_LEAVE_SEPARATOR: the shape a real parent must have.
//            Skips a leading \0, consumes its own label, and leaves the trailing
//            \0 in the remainder so the next hop has a self-reference byte to
//            consume. This is what makes a root -> collection -> item -> resolver
//            chain compose at all.
//
// SETTLED AGAINST PRODUCTION (2026-07-30)
// ---------------------------------------
// The modes above were written because the spec admits more than one reading. That
// is no longer necessary: tests/MainnetDnsChain.spec.ts loads mainnet's real
// config-#4 root, the real `.ton` collection and a real `.ton` domain item and
// measures what they do. The verdict:
//
//   mode 3 is the ZONE shape.  The root consumes "ton" out of "ton\0foundation\0";
//                              the collection consumes "\0foundation" out of
//                              "\0foundation\0sub\0". Both leave the separator.
//   mode 0 is the ITEM shape.  The domain item consumes exactly the leading "\0"
//                              and hands the remainder ("sub\0") on bare.
//   mode 2 matches NOTHING in production. Its breakage at hop 3 was the correct
//                              prediction; keep it as the negative control.
//   mode 1 matches nothing either — kept for the same reason.
//
// So both shapes really do occur, one above the other in the same chain, which is
// why our resolver's leading-\0 skip must stay conditional. This contract is still
// useful for exercising parents we can configure at will, but it is no longer the
// authority on what a parent does — the mainnet fixtures are.

tolk 1.4.2

const ERR_NOT_ADMIN: int = 401;

const DNS_NEXT_RESOLVER: int = 0xba93;

struct Storage {
    admin: address
    nextResolver: address    // our emoji resolver
    mode: uint8              // 0 = consume self-ref byte, 1 = consume one byte regardless
}

fun loadStorage(): Storage {
    return Storage.fromCell(contract.getData());
}

struct (0x00000001) SetNext {
    queryId: uint64
    nextResolver: address
    mode: uint8
}

type IncomingMessage = SetNext;

fun onInternalMessage(in: InMessage) {
    if (in.body.remainingBitsCount() < 32) {
        return;                     // plain top-up
    }
    var st = loadStorage();
    val msg = lazy IncomingMessage.fromSlice(in.body);
    match (msg) {
        SetNext => {
            assert(in.senderAddress == st.admin) throw ERR_NOT_ADMIN;
            st.nextResolver = msg.nextResolver;
            st.mode = msg.mode;
            contract.setData(st.toCell());
        }
        else => { return; }
    }
}

fun onBouncedMessage(in: InMessageBounced) {
    return;
}

/// TEP-81. Delegates everything below itself to `nextResolver`.
get fun dnsresolve(subdomain: slice, category: uint256): (int, cell?) {
    var s = subdomain;
    val totalBits = s.remainingBitsCount();
    if (totalBits % 8 != 0) {
        return (0, null);
    }
    val st = loadStorage();

    val nextRecord = beginCell()
        .storeUint(DNS_NEXT_RESOLVER, 16)
        .storeAddress(st.nextResolver)
        .endCell();

    // The self-reference case: a bare "\0" asks about THIS name, not a child.
    // A parent has no records of its own here, so report "resolved, nothing".
    if (totalBits == 8 && s.preloadUint(8) == 0) {
        return (8, null);
    }
    if (totalBits == 0) {
        return (0, null);
    }

    if (st.mode == 0) {
        // Consume a leading \0 if present, and delegate the remainder. If there
        // is no leading \0 the query did not come through a parent, so consume
        // nothing and delegate the whole thing — a client entering here directly
        // still resolves.
        if (s.preloadUint(8) == 0) {
            return (8, nextRecord);
        }
        return (0, nextRecord);
    }

    if (st.mode == 2) {
        // Consume the first label and its \0 terminator, then delegate whatever
        // remains. If nothing remains this query was about US, not a child.
        var s2 = subdomain;
        var consumed = 0;
        var done = false;
        while (!done && s2.remainingBitsCount() >= 8) {
            val b = s2.loadUint(8);
            consumed += 8;
            if (b == 0) { done = true; }
        }
        if (!done) { return (0, null); }
        if (s2.remainingBitsCount() == 0) { return (consumed, null); }
        return (consumed, nextRecord);
    }

    if (st.mode == 3) {
        // THE SHAPE A REAL PARENT MUST HAVE, discovered by running mode 2 in a
        // full chain and watching it break.
        //
        // Skip a leading \0 if present, then consume this parent's own label but
        // NOT its trailing \0 — leave the separator in the remainder.
        //
        // Why leaving it matters: TEP-81 says a non-root resolver's request must
        // begin with \0, and the client passes ONLY the unresolved remainder with
        // no opportunity to prepend anything. The separator therefore has to
        // survive as the first byte of the remainder, and the only way that
        // happens is if the parent above declines to eat it. A parent that
        // consumes "emojiverse\0" hands the next hop a bare label, which that hop
        // cannot delegate — it would have to return resolved_bits = 0, and 0 means
        // LOOKUP FAILED, not "nothing consumed". Mode 2 does exactly that and the
        // chain dies at the third hop.
        var s3 = subdomain;
        var used = 0;
        if (s3.preloadUint(8) == 0) { s3.loadUint(8); used += 8; }
        // Tolk 1.4.2 has no break, so drive the loop off a flag.
        var atSep = false;
        var labelBytes = 0;
        while (!atSep && s3.remainingBitsCount() >= 8) {
            if (s3.preloadUint(8) == 0) {
                atSep = true;
            } else {
                s3.loadUint(8);
                used += 8;
                labelBytes += 1;
            }
        }
        if (!atSep || labelBytes == 0) { return (0, null); }
        if (s3.remainingBitsCount() == 0) { return (used, null); }
        return (used, nextRecord);
    }

    // mode 1: always claim exactly one byte.
    return (8, nextRecord);
}

get fun parentNext(): address {
    return loadStorage().nextResolver;
}

get fun parentMode(): int {
    return loadStorage().mode;
}
