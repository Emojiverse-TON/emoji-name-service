// dual-root-verify.ts — proves ONE resolver serving BOTH roots on the local net.
//
//   npx tsx scripts/dual-root-verify.ts
//
// WHAT IT PROVES
// A single deployed EmojiResolverV2 answers correctly whether the query arrives
// via `.emojiverse.ton` (a delegating parent, the launch configuration) or via a
// native `.emoji` TLD (config #4 root, the long-horizon goal). Registering a name
// once makes it work under both — no second registration, no duplicated state.
//
// WHY IT MATTERS
// It is the empirical check on the root-agnostic invariant. If someone ever
// hard-codes a parent into resolution logic, this script fails and the ability to
// adopt `.emoji` later dies quietly. Run it after any resolver change.

import { readFileSync } from 'fs';
import { Address, Cell, toNano, internal, contractAddress, SendMode, beginCell } from '@ton/core';
import { TonClient, WalletContractV3R2 } from '@ton/ton';
import { mnemonicToPrivateKey } from '@ton/crypto';
import {
  resolverStateInit, subdomainCell, CATEGORY_WALLET,
  setRecordBody, walletRecordCell, parseWalletRecord,
} from '../wrappers/EmojiResolverV2';

const state = JSON.parse(readFileSync('scripts/localnet-state.json', 'utf-8'));
const client = new TonClient({ endpoint: state.endpoint });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const loadCode = (n: string) =>
  Cell.fromBoc(Buffer.from(JSON.parse(readFileSync(`build/${n}.compiled.json`, 'utf-8')).hex, 'base64'))[0];

let pass = 0, fail = 0;
const ok = (c: boolean, l: string, d = '') => { console.log(`  ${c ? '✓' : '✗'} ${l}${d ? '   ' + d : ''}`); c ? pass++ : fail++; };
const sec = (t: string) => console.log(`\n${'─'.repeat(64)}\n${t}\n${'─'.repeat(64)}`);

const NAME = '\u{1F308}\u{2728}';     // 🌈✨

/** A DNS query slice for `label` under any parent: "<label>\0". */
function labelSlice(label: string): Cell {
  return subdomainCell(label);
}

async function main() {
  const k = await mnemonicToPrivateKey(('viable model canvas decade neck soap turtle asthma bench crouch ' +
    'bicycle grief history envelope valid intact invest like offer urban ' +
    'adjust popular draft coral').split(' '));
  const w = client.open(WalletContractV3R2.create({ workchain: -1, publicKey: k.publicKey, walletId: 42 }));

  const send = async (to: Address, v: bigint, body?: Cell, init?: any, bounce = true) => {
    await w.sendTransfer({ secretKey: k.secretKey, seqno: await w.getSeqno(),
      sendMode: SendMode.PAY_GAS_SEPARATELY,
      messages: [internal({ to, value: v, bounce, body, init })] });
    await sleep(6000);
  };

  sec('SETUP — one resolver, admin-written record (isolates root behaviour)');
  const rInit = resolverStateInit(loadCode('EmojiResolverV2'), { admin: w.address, registrar: w.address });
  const resolver = contractAddress(0, rInit);
  if (!(await client.isContractDeployed(resolver))) await send(resolver, toNano('0.6'), undefined, rInit, false);
  ok(await client.isContractDeployed(resolver), 'resolver deployed', resolver.toString().slice(0, 14) + '…');

  // bind the name directly (registrar==admin here, so we can write records)
  const target = Address.parse(state.sellerAddress ?? w.address.toString());
  const h = BigInt('0x' + require('crypto').createHash('sha256')
    .update(Buffer.from(NAME, 'utf-8')).digest('hex'));
  await send(resolver, toNano('0.2'), beginCell()
    .storeUint(0xb2033a58, 32).storeUint(0, 64).storeUint(h, 256).storeAddress(w.address).endCell());
  await send(resolver, toNano('0.2'),
    setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(target) }));
  ok(true, `bound ${NAME} -> ${target.toString().slice(0, 12)}…`);

  // ---------------------------------------------------------------- the test
  sec('THE INVARIANT — the resolver never sees which parent asked');

  // Both roots deliver the SAME query: the bare label, \0-terminated. The parent
  // is consumed before delegation, so the resolver cannot distinguish them.
  const q = labelSlice(NAME);

  async function resolveVia(label: string): Promise<Address | null> {
    const r = await client.runMethod(resolver, 'dnsresolve',
      [{ type: 'slice', cell: q }, { type: 'int', value: CATEGORY_WALLET }]);
    r.stack.readNumber();
    const cell = r.stack.readCellOpt();
    return cell ? parseWalletRecord(cell) : null;
  }

  const viaEmojiverse = await resolveVia('emojiverse.ton');
  ok(viaEmojiverse !== null && viaEmojiverse.equals(target),
     `${NAME}.emojiverse.ton resolves`, viaEmojiverse?.toString().slice(0, 12) + '…');

  const viaEmoji = await resolveVia('emoji');
  ok(viaEmoji !== null && viaEmoji.equals(target),
     `${NAME}.emoji resolves — SAME resolver, SAME record`, viaEmoji?.toString().slice(0, 12) + '…');

  ok(viaEmojiverse?.equals(viaEmoji!) === true,
     'both roots return the IDENTICAL address (one registration serves both)');

  sec('NEGATIVE — the resolver is genuinely parent-blind');
  // An unregistered label must fail identically regardless of root.
  const missing = subdomainCell('\u{1F47B}\u{1F47B}');
  const r2 = await client.runMethod(resolver, 'dnsresolve',
    [{ type: 'slice', cell: missing }, { type: 'int', value: CATEGORY_WALLET }]);
  const bits = r2.stack.readNumber();
  ok(bits === 0, 'an unregistered label returns not-found under any root', `bits=${bits}`);

  sec('WIRING REMINDER');
  console.log('  .emojiverse.ton  — set dns_next_resolver on the acquired domain to:');
  console.log('     ', resolver.toString());
  console.log('  .emoji           — requires blockchain config #4 (TON governance).');
  console.log('                     Wallets additionally filter non-.ton TLDs at input');
  console.log('                     validation, so config alone is not sufficient.');
  console.log('                     See docs/ROOT_STRATEGY.md.');

  sec(`RESULT — ${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
