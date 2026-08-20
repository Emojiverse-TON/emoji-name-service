import { announceMinterBody } from '../wrappers/EmojiNft';
import { deployStack, GRAM } from '../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2, defaultSigValidUntil,
    setNftCollectionBody, addResolverBody,
} from '../wrappers/EmojiRegistrarV4';

const s = await deployStack({ fund: '900' });
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
// R24-4: staging is only half the wiring — the collection must acknowledge.
await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });

const stat = async (a: any) => {
  const c = await s.bc.getContract(a);
  const u: any = (c.account as any)?.account?.storageStats?.used;
  return u ? { cells: Number(u.cells), bits: Number(u.bits) } : null;
};

const base = ['\u{1F680}','\u{1F319}','\u{1F525}','\u{1F40D}','\u{1F48E}','\u{1F31F}','\u{1F947}','\u{1F308}','\u{1F984}','\u{1F409}'];
const before = await stat(s.resolver);
const N = 12;
for (let i = 0; i < N; i++) {
  const name = base[i % base.length] + base[(i * 3 + 1) % base.length] + base[(i * 7 + 2) % base.length];
  const h = regNameHash(name);
  const content = uriSuffixCell(name);
  const buyer = await s.bc.treasury('b' + i);
  const salt = BigInt(9000 + i);
  await buyer.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
  s.bc.now! += 120;
  await buyer.send({ to: s.registrar, value: GRAM('60'), body: revealBody({
    nameHash: h, salt, emojiCount: 3, numYears: 1, newOwner: buyer.address, name, content,
    signature: signAttestationV2(h, 3, content, s.signer.secretKey, defaultSigValidUntil(), s.registrar, buyer.address) }) });
}
const after = await stat(s.resolver);
console.log('resolver storage before:', JSON.stringify(before));
console.log('resolver storage after :', JSON.stringify(after), `(${N} names)`);
const dCells = (after!.cells - before!.cells) / N;
const dBits = (after!.bits - before!.bits) / N;
console.log(`per name: ${dCells.toFixed(2)} cells, ${dBits.toFixed(0)} bits`);

// TON basechain storage price: 1 nanoton per cell per second /2^16, 1 per 8 bits per second /2^16
// (config 18: bit_price_ps=1, cell_price_ps=500 for basechain, scaled by 2^16)
const CELL_PS = 500, BIT_PS = 1, SCALE = 2 ** 16, YEAR = 31536000;
const perNameYear = (dCells * CELL_PS + dBits * BIT_PS) * YEAR / SCALE / 1e9;
console.log(`\nrent for one name-entry, one year: ~${perNameYear.toFixed(6)} GRAM`);
console.log(`endowment paid per registration:   ~0.039720 GRAM`);
console.log(`years of rent that endowment buys: ~${(0.03972 / perNameYear).toFixed(0)}`);
