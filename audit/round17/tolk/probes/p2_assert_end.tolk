// Default UnpackOptions.assertEndAfterReading for the NON-lazy path.
struct Point { x: uint8; y: uint8 }
fun onInternalMessage(in: InMessage) {
    var cs = in.body;
    val mode = cs.loadUint(8);
    if (mode == 1) {
        val p = Point.fromSlice(cs);                                   // default: assert end
        contract.setData(beginCell().storeUint(p.x + p.y, 32).endCell());
    } else {
        val p = Point.fromSlice(cs, { assertEndAfterReading: false }); // explicitly off
        contract.setData(beginCell().storeUint(p.x + p.y, 32).endCell());
    }
}
