// Control: a contract with NO onBouncedMessage handler. Question: does Tolk 1.4.2
// still emit the INMSG_BOUNCED guard, or does a bounced message fall into
// onInternalMessage's op dispatch (TON Hack Challenge #6 shape)?
struct (0x11111111) Pay { queryId: uint64 }
type Msg = Pay;

fun onInternalMessage(in: InMessage) {
    if (in.body.remainingBitsCount() < 32) { return; }
    val msg = lazy Msg.fromSlice(in.body);
    match (msg) {
        Pay => {
            contract.setData(beginCell().storeUint(0xBADBAD, 32).endCell());
        }
        else => { throw 0xffff; }
    }
}
get fun marker(): int {
    var s = contract.getData().beginParse();
    if (s.remainingBitsCount() < 32) { return 0; }
    return s.loadUint(32);
}
