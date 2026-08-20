import { beginCell } from '@ton/core';
import { deployStack } from '../../../tests/_fixture';
const s = await deployStack({});
const raw = (b: Buffer) => beginCell().storeBuffer(b).endCell();
const q = async (x: string) => {
  try { const r = await s.bc.runGetMethod(s.collection, 'dnsresolve',
      [{type:'slice', cell: raw(Buffer.from(x,'latin1'))} as any, {type:'int', value:0n} as any]);
    return r.exitCode===0 ? `bits=${Number((r.stack[0] as any).value)} cell=${(r.stack[1] as any)?.type}` : `exit ${r.exitCode}`;
  } catch(e:any){ return `throw ${e?.exitCode ?? e?.message}`; }
};
for (const x of ['', '\0', '\0emoji', 'emoji', '\0emoji\0', '\0emoji\0\0', '\0\0', '\0a\0b\0', 'a\0b\0', '\0a', 'a']) {
  console.log(JSON.stringify(x).padEnd(16), await q(x));
}
