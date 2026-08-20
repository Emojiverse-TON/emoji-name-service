// stdlib annotates createMessage @pure. A message never .send()-ed is a dropped
// @pure result. Does the compiler delete it?
fun onInternalMessage(in: InMessage) {
    createMessage({ bounce: false, value: 111111, dest: in.senderAddress });
    createMessage({ bounce: false, value: 222222, dest: in.senderAddress }).send(0);
}
