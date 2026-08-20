import { beginCell, Cell } from '@ton/core';
/** a forward_payload of `n` full cells, chained — what a marketplace order blob looks like */
export function bigPayloadCells(n: number): Cell {
    let c = beginCell().storeUint(0, 1).endCell();
    for (let i = 0; i < n; i++) {
        c = beginCell().storeBuffer(Buffer.alloc(126, 0xab)).storeRef(c).endCell();
    }
    return c;
}
