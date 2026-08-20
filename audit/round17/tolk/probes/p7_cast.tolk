// Does `as uintN` truncate, clamp, or emit nothing? Where does the check land?
struct S { a: uint32; b: coins; c: uint16 }
fun onInternalMessage(in: InMessage) {
    var cs = in.body;
    val mode = cs.loadUint(32);
    if (mode == 1) {                              // 64-bit value -> uint32 field
        val s: S = { a: cs.loadUint(64) as uint32, b: 0, c: 0 };
        contract.setData(s.toCell());
    } else if (mode == 2) {                       // negative -> coins field
        val x = cs.loadUint(32); val y = cs.loadUint(32);
        val s: S = { a: 0, b: (x - y) as coins, c: 0 };
        contract.setData(s.toCell());
    } else if (mode == 3) {                       // wide -> uint16 field
        val s: S = { a: 0, b: 0, c: cs.loadUint(32) as uint16 };
        contract.setData(s.toCell());
    } else if (mode == 4) {   // the cast is NEVER serialized: is the claim checked at all?
        val big = cs.loadUint(64) as uint32;
        contract.setData(beginCell().storeUint(big > 4294967295 ? 1 : 0, 8).endCell());
    }
}
