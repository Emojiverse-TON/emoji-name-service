// Is a call whose result is unused deleted? (Hack Challenge #1 in Tolk clothing)
fun authorize(sender: address, admin: address): int {
    if (sender != admin) { throw 401; }
    return 1;
}
@pure
fun pureAdd(a: int, b: int): int { return a + b; }
struct Storage { admin: address; n: uint32 }
fun onInternalMessage(in: InMessage) {
    var st = Storage.fromCell(contract.getData());
    authorize(in.senderAddress, st.admin);   // NOT pure -> must survive
    pureAdd(st.n, 1);                        // @pure, result unused -> may be deleted
    st.n = st.n + 1;
    contract.setData(st.toCell());
}
