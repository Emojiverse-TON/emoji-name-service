// Does `lazy` load / validate a field that is never read on the matched arm?
struct (0x11111111) MsgA {
    queryId: uint64
    readField: uint32
    unreadInt: uint32       // never read
    unreadRef: Cell<Tail>   // never read
}
struct Tail { x: uint256 }
struct (0x22222222) MsgB { queryId: uint64 }
type Incoming = MsgA | MsgB;
struct Storage { n: uint32 }

fun onInternalMessage(in: InMessage) {
    var st = Storage.fromCell(contract.getData());
    val msg = lazy Incoming.fromSlice(in.body);
    match (msg) {
        MsgA => { st.n = msg.readField; }
        MsgB => { st.n = 7; }
        else => { throw 0xffff; }
    }
    contract.setData(st.toCell());
}
