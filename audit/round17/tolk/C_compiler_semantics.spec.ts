// R17 · TOLK LANGUAGE LAYER · C — the Tolk 1.4.2 semantics this audit relies on,
// established against the PINNED compiler (@ton/tolk-js 1.4.2) rather than the docs.
//
// Every claim below is either (a) an assertion on the emitted Fift assembly, or
// (b) an assertion that the compiler REFUSES to compile the construct, or
// (c) a TVM run in the sandbox. Later rounds can re-run this file to confirm the
// facts still hold after a compiler bump.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Cell, beginCell, contractAddress } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
// eslint-disable-next-line @typescript-eslint/no-var-requires
import { runTolkCompiler } from '@ton/tolk-js';

const STDLIB = 'node_modules/@ton/tolk-js/dist/tolk-stdlib';
const PROBES = 'audit/round17/tolk/probes';

type Ok = { status: 'ok'; fiftCode: string; codeBoc64: string; codeHashHex: string; stderr: string };
type Err = { status: 'error'; message: string };

async function compile(name: string): Promise<Ok | Err> {
    return await runTolkCompiler({
        entrypointFileName: `${PROBES}/${name}.tolk`,
        fsReadCallback: (p: string) => readFileSync(
            p.startsWith('@stdlib/') ? join(STDLIB, p.slice(8) + (p.endsWith('.tolk') ? '' : '.tolk')) : p, 'utf-8'),
    }) as any;
}
async function compileSrc(src: string): Promise<Ok | Err> {
    return await runTolkCompiler({
        entrypointFileName: 'inline.tolk',
        fsReadCallback: (p: string) => p === 'inline.tolk' ? src
            : readFileSync(p.startsWith('@stdlib/') ? join(STDLIB, p.slice(8) + (p.endsWith('.tolk') ? '' : '.tolk')) : p, 'utf-8'),
    }) as any;
}
const ok = (r: Ok | Err): Ok => { if (r.status !== 'ok') throw new Error(r.message); return r; };

// run a probe against the sandbox and return the compute exit code
async function runOnce(codeB64: string, data: Cell, body: Cell): Promise<number> {
    const bc = await Blockchain.create();
    const code = Cell.fromBase64(codeB64);
    const addr = contractAddress(0, { code, data });
    const w = await bc.treasury('w');
    await bc.sendMessage((await import('@ton/sandbox')).internal({
        from: w.address, to: addr, value: 1_000_000_000n, body: beginCell().endCell(),
        stateInit: { code, data }, bounce: false,
    }));
    const r = await bc.sendMessage((await import('@ton/sandbox')).internal({
        from: w.address, to: addr, value: 1_000_000_000n, body, bounce: false,
    }));
    const tx: any = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals(addr) && t.inMessage?.body?.equals(body));
    return tx?.description?.computePhase?.exitCode ?? -999;
}

describe('C1 · `lazy` never loads, and therefore never validates, an unread field', () => {
    it('the MsgA arm emits exactly one skip + one read, and never touches unreadInt / unreadRef', async () => {
        const r = ok(await compile('p1_lazy_unread'));
        const arm = r.fiftCode.slice(r.fiftCode.indexOf('x{11111111}'), r.fiftCode.indexOf('x{22222222}'));
        console.log('\n  --- MsgA arm, verbatim Fift ---\n' + arm.split('\n').map(l => '  ' + l).join('\n'));
        expect(arm).toContain('64 LDU');       // skip queryId
        expect(arm).toContain('32 PLDU');      // read readField (PRELOAD: the tail is never even shifted past)
        // 2 more uint32-shaped reads and a LDREF would appear if the unread fields were validated
        expect((arm.match(/LDU|PLDU/g) || []).length).toBe(2);
        expect(arm).not.toContain('LDREF');
        expect(arm).not.toContain('ENDS');     // no assertEnd anywhere
    });

    it('so a body carrying ONLY opcode+queryId+readField (128 bits) is accepted', async () => {
        const r = ok(await compile('p1_lazy_unread'));
        const data = beginCell().storeUint(0, 32).endCell();
        const short = beginCell().storeUint(0x11111111, 32).storeUint(0, 64).storeUint(42, 32).endCell();
        const exit = await runOnce(r.codeBoc64, data, short);
        console.log(`\n  body = ${short.bits.length} bits, 0 refs (struct declares 32+64+32+32 bits AND a ref) -> exit ${exit}`);
        expect(exit).toBe(0);
    });

    it('...and so is the same body with 800 bits of trailing junk and two stray refs', async () => {
        const r = ok(await compile('p1_lazy_unread'));
        const data = beginCell().storeUint(0, 32).endCell();
        const b = beginCell().storeUint(0x11111111, 32).storeUint(0, 64).storeUint(42, 32);
        for (let i = 0; i < 800; i++) b.storeBit(1);
        b.storeRef(beginCell().storeUint(1, 8).endCell());
        b.storeRef(beginCell().storeUint(2, 8).endCell());
        const exit = await runOnce(r.codeBoc64, data, b.endCell());
        console.log(`  padded body = ${b.bits} bits, ${b.refs} refs -> exit ${exit}`);
        expect(exit).toBe(0);
    });
});

describe('C2 · the NON-lazy path DOES assert end-of-slice by default', () => {
    it('Point.fromSlice(cs) throws exit 9 on trailing data; { assertEndAfterReading: false } accepts it', async () => {
        const r = ok(await compile('p2_assert_end'));
        const data = beginCell().storeUint(0, 32).endCell();
        const strict = beginCell().storeUint(1, 8).storeUint(1, 8).storeUint(2, 8).storeUint(0xff, 8).endCell();
        const loose = beginCell().storeUint(2, 8).storeUint(1, 8).storeUint(2, 8).storeUint(0xff, 8).endCell();
        const a = await runOnce(r.codeBoc64, data, strict);
        const b = await runOnce(r.codeBoc64, data, loose);
        console.log(`\n  fromSlice(cs)                              -> exit ${a}`);
        console.log(`  fromSlice(cs, {assertEndAfterReading:false}) -> exit ${b}`);
        expect(a).toBe(9);
        expect(b).toBe(0);
        expect(r.fiftCode).toContain('ENDS');
    });
});

describe('C3 · @pure and call elision — the Tolk answer to Hack Challenge #1', () => {
    it('a @pure function containing `throw` is a COMPILE ERROR (the EVAA/authorize class is unrepresentable)', async () => {
        const r = await compileSrc(`
@pure
fun authorize(a: address, b: address): int { if (a != b) { throw 401; } return 1; }
fun onInternalMessage(in: InMessage) { authorize(in.senderAddress, in.senderAddress); }
`);
        console.log('\n  ' + (r.status === 'error' ? r.message.split('\n')[0] : 'COMPILED — the class IS representable'));
        expect(r.status).toBe('error');
        expect((r as Err).message).toContain('an impure operation in a pure function');
    });

    it('a NON-pure function whose result is discarded survives; a @pure one is deleted', async () => {
        const r = ok(await compile('p4_elide'));
        console.log('\n  --- p4_elide Fift ---\n' + r.fiftCode.split('\n').map(l => '  ' + l).join('\n'));
        expect(r.fiftCode).toContain('401 THROW');   // authorize() survived
        expect(r.fiftCode).toContain('INC');         // st.n + 1
        // pureAdd() was deleted: no standalone ADD opcode anywhere
        expect(r.fiftCode.split('\n').map(l => l.trim())).not.toContain('ADD');
    });

    it('createMessage IS @pure in the pinned stdlib, so an unsent message is deleted WITHOUT A WARNING', async () => {
        const stdlib = readFileSync(join(STDLIB, 'common.tolk'), 'utf8');
        expect(stdlib).toMatch(/@pure\s*\nfun createMessage<TBody>/);
        const r = ok(await compile('p6_unsent'));
        console.log('\n  --- p6_unsent Fift ---\n' + r.fiftCode.split('\n').map(l => '  ' + l).join('\n'));
        console.log(`  compiler stderr: ${JSON.stringify(r.stderr)}`);
        expect(r.fiftCode).toContain('222222');      // the sent one
        expect(r.fiftCode).not.toContain('111111');  // the unsent one is GONE
        expect((r.fiftCode.match(/SENDRAWMSG/g) || []).length).toBe(1);
        expect(r.stderr).toBe('');                   // and nothing warned about it
    });
});

describe('C4 · mutation cannot be silently discarded — the Tolk answer to Hack Challenge #2', () => {
    it('calling a `mutate self` method on an immutable receiver is a COMPILE ERROR', async () => {
        const r = await compileSrc(`
struct Storage { m: map<uint256, uint32> }
fun onInternalMessage(in: InMessage) {
    val st = Storage.fromCell(contract.getData());
    st.m.set(1, 2);
}
`);
        console.log('\n  ' + (r.status === 'error' ? (r as Err).message.split('\n')[0] : 'COMPILED'));
        expect(r.status).toBe('error');
        expect((r as Err).message).toContain('modifying immutable variable');
    });

    it('and discarding the RETURN value of map.set still applies the mutation', async () => {
        const r = ok(await compileSrc(`
struct Storage { m: map<uint256, uint32> }
fun onInternalMessage(in: InMessage) {
    var st = Storage.fromCell(contract.getData());
    st.m.set(in.body.loadUint(32), 7);     // return value discarded
    contract.setData(st.toCell());
}
get fun n(k: uint256): int {
    val st = Storage.fromCell(contract.getData());
    val e = st.m.get(k);
    return e.isFound ? e.loadValue() : -1;
}
`));
        expect(r.fiftCode).toContain('DICTUSETB');
        const bc = await Blockchain.create();
        const code = Cell.fromBase64(r.codeBoc64);
        const data = beginCell().storeMaybeRef(null).endCell();
        const addr = contractAddress(0, { code, data });
        const w = await bc.treasury('w');
        const { internal } = await import('@ton/sandbox');
        await bc.sendMessage(internal({ from: w.address, to: addr, value: 1_000_000_000n,
            body: beginCell().storeUint(5, 32).endCell(), stateInit: { code, data }, bounce: false }));
        const got = await bc.runGetMethod(addr, 'n', [{ type: 'int', value: 5n }]);
        const v = got.stackReader.readNumber();
        console.log(`\n  after a discarded-result set(5, 7): get n(5) = ${v}`);
        expect(v).toBe(7);
    });
});

describe('C5 · `as uintN` is a compile-time retype: no clamp, no truncation, no code', () => {
    it('the cast itself emits nothing; the range check lands on STU/STGRAMS and is exit 5', async () => {
        const r = ok(await compile('p7_cast'));
        const data = beginCell().storeUint(0, 32).endCell();
        const rows: [string, Cell, string][] = [
            ['0x1_0000_0000 -> uint32 field', beginCell().storeUint(1, 32).storeUint(0x100000000n, 64).endCell(), 'STU 32'],
            ['(3 - 9) -> coins field', beginCell().storeUint(2, 32).storeUint(3, 32).storeUint(9, 32).endCell(), 'STGRAMS'],
            ['0x1_0000 -> uint16 field', beginCell().storeUint(3, 32).storeUint(0x10000, 32).endCell(), 'STU 16'],
            ['cast NEVER serialized', beginCell().storeUint(4, 32).storeUint(0x100000000n, 64).endCell(), '(no store)'],
        ];
        console.log('');
        const exits: number[] = [];
        for (const [label, body, where] of rows) {
            const e = await runOnce(r.codeBoc64, data, body);
            exits.push(e);
            console.log(`  ${label.padEnd(32)} check at ${where.padEnd(10)} -> exit ${e}`);
        }
        expect(exits[0]).toBe(5);    // range check
        expect(exits[1]).toBe(5);    // negative into varuint16
        expect(exits[2]).toBe(5);
        expect(exits[3]).toBe(0);    // NOT serialized -> the `as uint32` claim is never checked
    });
});
