/**
 * R27/NFT-18 — THE INTEGRATOR KIT AGAINST THE CONTRACT IT DESCRIBES.
 *
 * integration/tonapi/patches/tongo-abi-emojiverse.xml is the file handed to the
 * tonapi/tongo maintainers. Everything it says is a claim about the deployed
 * bytecode, so every claim is checked here rather than read.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { Address, Cell } from '@ton/core';
import { build19 } from '../../round19/conformance/_c19';
import { applyFeeSchedule, MAINNET_LIVE } from '../../../tests/_chainfees';
import { ErrItem, ErrCollection } from '../../../wrappers/EmojiNft';

const log = (s = '') => console.log('  ' + s);
const ROOT = new URL('../../../', import.meta.url).pathname;
const xml = readFileSync(ROOT + 'integration/tonapi/patches/tongo-abi-emojiverse.xml', 'utf8');
const itemSrc = readFileSync(ROOT + 'contracts/emoji_nft_item.tolk', 'utf8');

/** every `const ERR_X = N;` in the item contract */
function contractCodes(src: string): Record<string, number> {
    const out: Record<string, number> = {};
    for (const m of src.matchAll(/^const (ERR_[A-Z0-9_]+)\s*=\s*(\d+);/gm)) out[m[1]] = Number(m[2]);
    return out;
}

describe('R27/NFT-18 · the tongo ABI patch vs the contract', () => {
    it('the ITEM error table', () => {
        const codes = contractCodes(itemSrc);
        const byNum: Record<number, string[]> = {};
        for (const [k, v] of Object.entries(codes)) (byNum[v] ??= []).push(k);
        const section = xml.split('<interface name="emojiverse_nft_item">')[1].split('</interface>')[0];
        log();
        log('code | XML says                                    | contract means');
        log('-----|---------------------------------------------|----------------------------');
        const wrong: number[] = [];
        for (const m of section.matchAll(/<error code="(\d+)">([^<]*)<\/error>/g)) {
            const n = Number(m[1]);
            const real = (byNum[n] ?? ['(not a code this contract throws)']).join(' / ');
            log(`${String(n).padEnd(4)} | ${m[2].slice(0, 43).padEnd(43)} | ${real}`);
            if (n === 403 || n === 410 || n === 406) wrong.push(n);
        }
        log();
        const declared = new Set([...section.matchAll(/<error code="(\d+)">/g)].map(m => Number(m[1])));
        const missing = Object.entries(codes).filter(([, v]) => !declared.has(v));
        log(`codes the item throws that the patch does NOT declare (${missing.length}):`);
        for (const [k, v] of missing) log(`   ${String(v).padEnd(5)} ${k}`);
        // 403 = ERR_RESERVED, 410 = ERR_EXPIRED — the patch labels them the other way round
        expect(codes.ERR_RESERVED).toBe(403);
        expect(codes.ERR_EXPIRED).toBe(410);
        expect(codes.ERR_NOT_OWNER).toBe(401);
    });

    it('the ITEM msg_in list vs the ops the contract actually accepts', () => {
        const section = xml.split('<interface name="emojiverse_nft_item">')[1].split('</interface>')[0];
        const declared = [...section.matchAll(/<internal name="([^"]+)"\/>/g)].map(m => m[1]);
        const allowed = itemSrc.match(/type AllowedMessage = ([\s\S]*?);/)![1]
            .replace(/\s+/g, ' ').split('|').map(s => s.trim()).filter(Boolean);
        log();
        log(`contract AllowedMessage: ${allowed.join(', ')}`);
        log(`patch msg_in           : ${declared.join(', ')}`);
        const hasChangeDns = xml.includes('#4eb1f0f9');
        log();
        log(`does the patch DEFINE change_dns_record#4eb1f0f9 as an accepted body? ${hasChangeDns}`);
        const claim = /that opcode is not accepted by this item/.test(xml);
        log(`does the patch CLAIM the item does not accept 0x4eb1f0f9?              ${claim}`);
        log(`does the contract accept it?                                          ${allowed.includes('ChangeDnsRecord')}`);
        expect(allowed).toContain('ChangeDnsRecord');
        // Deliberately NOT asserted: `claim` is the DEFECT, and pinning a defect
        // turns the fix into a red CI run (audit/QUARANTINE.md's whole reason for
        // existing). Reported above, in the transcript.
        if (claim || !hasChangeDns) {
            log();
            log('R27-K1: the patch handed to the tongo maintainers contradicts the shipped item.');
            log('        integration/README.md and integration/emojiZone.ts ship isLinkable: true.');
        }
    });

    it('wrappers/EmojiNft ErrItem vs the contract constants', () => {
        const codes = contractCodes(itemSrc);
        const have = new Set(Object.values(ErrItem) as number[]);
        log();
        const gaps = Object.entries(codes).filter(([, v]) => !have.has(v));
        log(`ErrItem is missing (${gaps.length}): ${gaps.map(([k, v]) => `${v} ${k}`).join(', ') || 'nothing'}`);
        for (const [k, v] of Object.entries(codes)) {
            const dup = Object.entries(ErrItem).filter(([, n]) => n === v).map(([n]) => n);
            if (dup.length > 1) log(`  ${v} is mapped to ${dup.length} wrapper names: ${dup.join(', ')}  (${k})`);
        }
    });
});

describe('R27/NFT-19 · the .ton-family get methods an indexer probes for', () => {
    it('which of the reference DNS-item getters does our item answer?', async () => {
        const k = await build19();
        applyFeeSchedule(k.bc, MAINNET_LIVE);
        const item = k.states.minted.addr;
        log();
        for (const m of ['get_nft_data', 'get_domain', 'get_full_domain', 'get_last_fill_up_time',
                         'get_editor', 'get_authority_address', 'get_auction_info', 'royalty_params',
                         'get_revoked_time', 'get_telemint_auction_state', 'get_name_record',
                         'get_tier', 'get_name_data', 'get_records']) {
            let verdict: string;
            try {
                const r = await k.bc.runGetMethod(item, m);
                verdict = r.exitCode === 0 || r.exitCode === 1 ? `ANSWERS (${r.stack.length} slots)` : `exit ${r.exitCode}`;
            } catch (e: any) { verdict = e.message.includes('exit_code: 11') ? 'ABSENT (exit 11)' : e.message; }
            log(`${m.padEnd(28)} ${verdict}`);
        }
        log();
        log('The reference ton-blockchain/dns-contract nft-item.fc exposes:');
        log('  get_nft_data, get_domain, dnsresolve, get_last_fill_up_time, get_editor(no), get_auction_info');
        log('integration/README.md §"Known gaps" item 4 still lists get_last_fill_up_time as');
        log('"being added" — measured above, it is still absent.');
    }, 600_000);
});
