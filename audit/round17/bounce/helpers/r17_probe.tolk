// R17 audit probe. Lives OUTSIDE the repo tree (constraint: nothing new under
// contracts/). Two capabilities, both needed to measure things the sandbox
// cannot otherwise produce:
//
//   op 0x600d0001 FORGE  — emit an internal message with the `bounced` header bit
//                          SET to a chosen destination with a chosen body. Proves
//                          whether a bounced-flagged message is attacker-craftable
//                          on real TVM rules (the header field is written by the
//                          SENDER, not by the validator).
//   op 0x600d0002 ARM    — flip this contract into "always throw" mode, so that
//                          any value-bearing message addressed to it BOUNCES.
//   op 0x600d0003 DISARM — back to accepting.
//   op 0x600d0004 RELAY  — forward a body to a target, bounceable, from here.
//
// Storage: armed:bool

struct Storage { armed: bool }

fun load(): Storage {
    var s = contract.getData().beginParse();
    if (s.remainingBitsCount() < 1) { return Storage { armed: false }; }
    return Storage { armed: s.loadBool() };
}
fun save(st: Storage) {
    contract.setData(beginCell().storeBool(st.armed).endCell());
}

fun onInternalMessage(in: InMessage) {
    // (Tolk 1.4.2 InMessage has no isBounced field; the compiler dispatches bounces)
    if (in.body.remainingBitsCount() < 32) {
        // plain top-up: still throws when armed, so a bounce can be induced with
        // an empty body too
        if (load().armed) { throw 0xdead; }
        return;
    }
    var body = in.body;
    val op = body.loadUint(32);

    if (op == 0x600d0001) {
        val target = body.loadAddress();
        val amount = body.loadCoins();
        val payload = body.loadRef().beginParse();
        // int_msg_info$0 ihr_disabled:Bool bounce:Bool bounced:Bool
        //   src:MsgAddress dest:MsgAddressInt value:CurrencyCollection
        //   ihr_fee:Grams fwd_fee:Grams created_lt:uint64 created_at:uint32
        // then init:(Maybe ..) body:(Either X ^X)
        //   0b0 tag | 0b1 ihr_disabled | 0b0 bounce | 0b1 BOUNCED
        val m = beginCell()
            .storeUint(0b0101, 4)
            .storeUint(0, 2)            // src = addr_none, filled in by the node
            .storeAddress(target)
            .storeCoins(amount)
            .storeUint(0, 1)            // no extra currencies
            .storeCoins(0)              // ihr_fee
            .storeCoins(0)              // fwd_fee
            .storeUint(0, 64)           // created_lt
            .storeUint(0, 32)           // created_at
            .storeUint(0, 1)            // no init
            .storeUint(0, 1)            // body inline
            .storeSlice(payload)
            .endCell();
        sendRawMessage(m, 3);           // 1 (pay fees separately) + 2 (ignore errors)
        return;
    }
    if (op == 0x600d0002) { var st = load(); st.armed = true;  save(st); return; }
    if (op == 0x600d0003) { var st = load(); st.armed = false; save(st); return; }
    if (op == 0x600d0004) {
        val target = body.loadAddress();
        val amount = body.loadCoins();
        val payload = body.loadRef();
        createMessage({
            bounce: BounceMode.Only256BitsOfBody,
            value: amount,
            dest: target,
            body: payload,
        }).send(1);
        return;
    }
    if (load().armed) { throw 0xdead; }
}

fun onBouncedMessage(in: InMessageBounced) {
    // record nothing; measured externally
    return;
}

get fun armed(): bool { return load().armed; }
