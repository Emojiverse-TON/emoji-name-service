/**
 * localnet-wallet.ts — GENERATE OR INSPECT THE DEPLOYER WALLET. NO NETWORK, NO SENDS.
 *
 *   npx tsx scripts/localnet-wallet.ts                 # generate a fresh 24-word mnemonic
 *   MNEMONIC="w1 … w24" npx tsx scripts/localnet-wallet.ts   # inspect an existing one
 *
 * Why this exists: three later steps each need a different form of the same
 * wallet and getting one of them wrong wastes a whole rehearsal.
 *
 *   - the FAUCET needs the NON-BOUNCEABLE (UQ…) form. A faucet send to the EQ
 *     form of a wallet that has not been deployed yet BOUNCES BACK on a real
 *     node. The sandbox never shows this, and it is the single most common way a
 *     localnet run appears to "lose" its funding (see fund-localnet.ts).
 *   - scripts/mine-vanity-address.ts needs ADMIN=<raw or EQ form>. The mined salt
 *     is only valid for THAT admin, because the collection address derives from
 *     the registrar address, which derives from the admin.
 *   - scripts/deploy-localnet.ts needs the MNEMONIC itself.
 *
 * WALLET_VERSION=v4 (default) or v5, matching the deploy script.
 *
 * LOCALNET ONLY. This prints a private mnemonic to stdout. Never run it to
 * create a wallet that will hold real value.
 */
import { mnemonicNew, mnemonicToPrivateKey } from '@ton/crypto';
import { WalletContractV4, WalletContractV5R1 } from '@ton/ton';

const V = process.env.WALLET_VERSION ?? 'v4';
const existing = process.env.MNEMONIC?.trim();

const words = existing ? existing.split(/\s+/) : await mnemonicNew(24);
if (words.length !== 24) {
    console.error(`\n  x MNEMONIC has ${words.length} words, expected 24.\n`);
    process.exit(1);
}

const kp = await mnemonicToPrivateKey(words);
const wallet = V === 'v5'
    ? WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey })
    : WalletContractV4.create({ workchain: 0, publicKey: kp.publicKey });

const eq = wallet.address.toString({ bounceable: true, urlSafe: true });
const uq = wallet.address.toString({ bounceable: false, urlSafe: true });

console.log(`\n  ${existing ? 'inspecting an existing' : 'GENERATED a new'} wallet  (${V})\n`);
if (!existing) {
    console.log('  MNEMONIC (save this — it is the only copy):\n');
    console.log('    ' + words.join(' ') + '\n');
}
console.log(`  raw     ${wallet.address.toRawString()}`);
console.log(`  EQ      ${eq}     <- ADMIN= for mine-vanity-address.ts`);
console.log(`  UQ      ${uq}     <- send the FAUCET here (non-bounceable)\n`);
console.log('  next:');
console.log(`    export MNEMONIC="${words.join(' ')}"`);
console.log(`    npx tsx scripts/fund-localnet.ts ${uq} 500\n`);
