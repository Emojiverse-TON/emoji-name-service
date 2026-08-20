# R17 reference: real TON audit findings, incidents, and reference-codebase design decisions

Compiled from published audits, post-mortems and the audited reference implementations.
Use this as the *external* yardstick: for each class below, decide whether this codebase
is exposed, immune, or immune-by-accident (and say which).

## A. Published TON audits — concrete findings

### TON Multisig v2 — Trail of Bits, Mar 2024 (in-tree PDF, ton-blockchain/multisig-contract-v2)
- **MSIG-1 (High)** `threshold` settable to 0; `approvals_num == threshold` exact equality can never hold → permanent brick. *Class: missing lower bound on a governance parameter.*
- **MSIG-2 (Info)** Docs claimed actions execute sequentially; only *send* order is guaranteed. Actual execution order depends on target shard and block limits.
- **MSIG-3 (Info)** "compromise of <N signers cannot hinder execution" only holds when N ≤ M/2.
- **MSIG-4 (Med)** `executed = true` set **before** knowing the message succeeded; bounce arrives after the flag → order permanently unexecutable. *Class: optimistic state commit before async confirmation.*
- **MSIG-5 (Med)** Balance of invalidated/expired orders unrecoverable — funded with CARRY_ALL_REMAINING and no drain path. *Class: no escape hatch for dead state.*
- **MSIG-6 (High)** A privileged contract can send `init` messages to sibling contracts, approving on behalf of any signer. *Class: confused deputy via self/sibling-addressed messages.*
- **MSIG-7 (High)** Order can add the multisig itself as signer w/ threshold 1, self-execute, revert params in the same action list.
- **MSIG-8** No upper bound on `expiration_date` → address reuse breaks indexers.
- **MSIG-9 (Info)** Invalidation not permanent.
- Fix review: outgoing `op::execute` made **non-bounceable**.

### TON Multisig v2 — Zellic, Mar 2024
- Orders not notified of signer updates (stale authorization set held in a child contract).
- Notification not sent when executing on init — **branch asymmetry between deploy path and normal path**.

### Empirical corpus — 34 reports / 29 projects / 233 findings (arXiv 2509.10823)
Severity: 11 Critical / 35 Major / 53 Medium / 71 Low / 49 Info / 14 Undetermined.
Categories: common errors 92 (logic 70, parsing/serialization 6, bounced-handlers 3, replay 3,
exit codes 2, upgrades 2, public data 2, carry-value 1); contract design 76 (authorization 25,
centralization 19, input validation 15, **partial transaction execution 6**, message generation 2);
gas control 18; async execution 6; language-specific 4; RNG 1.

Named real findings:
- **EVAA** — withdrawal max ignores per-asset collateral factors; and revert-capable helpers **missing `impure`** so the compiler elides them.
- **Storm Trade** — two concurrent referral rewards overwrite each other (5+5 credited as 5); bounce-path restoration ignores interim updates, losing 10 TON. *Canonical async race.*
- **TONCO** — delayed NFT position update creates stale state; incentive math computes `0-110` instead of `110-100`.
- **ThunderFinance** — supply counter increments on deposit, never decrements on withdraw → unbounded growth. Also no gas accounting on deposit/withdraw.
- **Onton Finance** — ledger zeroed **before** withdrawal confirmation, no rebound → permanent asset loss on failure.
- **TOM PUMP** — no gas charged when slippage protection triggers → protocol bleeds on every reverted swap.
- **TRS 404** — NFT levels from unseeded `random()`.

### CertiK — 8 named TON/Tact ecosystem mistakes
1. Optional address handling (`addr_none` for `response_destination` is legal; non-nullable typing strands value).
2. Serialization type mismatch (`Int` defaults to int257 where the standard wants uint256).
3. Signed integer misuse → negative amounts/fees.
4. Concurrent execution: storing a per-user amount in contract state then consuming it in a later handler.
5. **Missing bounced handlers** → supply/balance desync.
6. Return-flow deficiency: bouncing a notification instead of forwarding value back → value permanently blocked.
7. Insufficient gas management → partial execution ("rewards acquired but burn skipped").
8. **Unreliable delivery assumptions** — `Excesses` is not guaranteed; state machines that block on it hang.

## B. Real incidents

| Incident | Mechanism |
|---|---|
| TVM continuation-nesting DoS (TonBit) | Extraordinary continuations self-embed; 2–3 host stack frames per level; SIGSEGV on validators for <1 TON. |
| RUNVM instruction vuln (TonBit) | Second VM-level finding. |
| "Killing all nodes" (ChainLight) | Node-level DoS. |
| **False top-up attack (SlowMist)** | Attacker sends *bounceable* value to a throwing address; indexer reads `in_msg` only, misses the bounce, credits the deposit. Defence: reconcile **final balance delta**, not inbound messages. |
| TonConnect origin forgery (SlowMist) | dApp origin spoofable at SDK level → signature-request phishing. |
| Staking drain 2024-05-22 | 307,264 tokens via wrong staking parameter configuration. |
| Wallet comment-display spoofing 2024-05-10 | Transfer comment rendered as trusted UI text. |
| BookPad backdoor 2024-04-15 | Closed-source owner backdoor. |
| TAC bridge 2026 | ~$2.8M drained. |
| **Account freezing** | Live operational hazard; TON ships `ton-blockchain/unfreezer`. |
| **GetGems `.ton` mis-attribution** | Indexer returned the DNS *contract* address as NFT owner instead of `owner_address` → real owners could not list. Name-service-specific `get_nft_data` semantics bug. |

### TON Hack Challenge #1 — 8 intentionally vulnerable contracts
1. `authorize()` not `impure` → compiler deletes the auth check.
2. `.` vs `~` on `udict_delete_get?` → dict untouched, unlimited withdrawal.
3. Negative voting-power transfer → infinite votes.
4. Lottery seed from transaction `lt` → brute-forceable within the block.
5. Password hash on-chain, plaintext in history.
6. No bounce handler + no address validation; bounce arrives with an op that is not the expected one and **falls into the payout branch**.
7. Race: deposit once, withdraw twice concurrently; plus destroy-and-redeploy recovery.
8. Third-party code execution; **`out of gas` cannot be caught by CATCH**, attacker can `COMMIT` modified state before exhausting gas.

## C. Canonical secure-coding rules (docs.ton.org, SlowMist, Zellic, Tact, PositiveSecurity)

- Exit codes 0 and 1 mean **success** — never throw them. Use ≥100.
- `accept_message()` must be gated by signature+seqno first; otherwise gas-credit balance burn.
- **Out-of-gas cannot be caught.** Precompute worst case and assert on `valueCoins`.
- `CARRY_ALL_BALANCE | DESTROY` (128+32): "a contract cannot generally prove that no messages remain in flight."
- Randomness requires `randomize_lt()`; never randomize in external handlers.
- `force_chain(addr)` on every address you send value to. `throw_unless(333, wc == 0)`.
- **You cannot pull data from another contract** — request/response only; any local copy is stale.
- **Signed data must include the recipient**, else a mempool observer swaps `to` and front-runs.
- **Carry-value pattern**: debit your own state and carry the amount in the message body; never read a remote balance and act.
- **Bounce check must be first**, before op dispatch.
- Fake-jetton/NFT check: recompute the child address from `state_init` and compare with the sender.
- `0x18` bounceable vs `0x10` non-bounceable — `0x10` silently loses value on failure.
- Overflow **and** division-by-zero both surface as **TVM exit code 4**.
- Cells: ≤1023 bits, ≤4 refs, no cycles; external inputs can be surprisingly deep.
- Address derivation `hash(state_init{code,data})` is the authentication primitive — verify by recomputation, never by payload claim.
- Zellic: reentrancy-equivalent on TON is "an unexpected message is received, **or an expected message is not sent (or bounced), without properly resetting the logic flow**."

### PositiveSecurity ton-audit-guide — the sharpest statements on action-phase semantics
- `+2`/`SendIgnoreErrors` ignores many errors but does **not** make every malformed action safe.
- `+16`/bounce-on-action-failure is meaningful **only for failures not suppressed by `+2`** — do not describe `+2 +16` as two independent protections.
- Action-phase failure is not a single outcome: distinguish **rollback, skipped action, ignored error, bounce, successful later actions**.
- **Reserve actions are first-class action-phase effects; review them like sends.**
- `query_id` is a correlation key, **not** an authorization primitive.
- **Tolk-specific "lazy validation bypass"**: with `lazy Union.fromSlice(in.body)`, a field that exists but is never *read* is never validated. `assertEndAfterReading` disabled is a red flag.

### Storage/fee constants (gen-zerostate.fif)
`freeze_due_limit = 0.1 TON`, `delete_due_limit = 1.0 TON`,
`bit_price_ps 1`, `cell_price_ps 500`, `mc_bit_price_ps 1000`, `mc_cell_price_ps 500000`
→ **masterchain storage is 1000× basechain**. Frozen = code+data dropped, hashes+balance retained.
`gas_credit = 10000`, `gas_limit = 1M`, `flat_gas_limit = 1000`.

## D. Reference implementations — the decisions they actually made

### ton-blockchain/dns-contract (unaudited publicly, but the de-facto reference)
- `item_index = slice_hash(domain)`; `dnsresolve` on the collection **recomputes `slice_hash(top_subdomain)` from the query bytes**. Registration-time validation and resolution-time hashing must agree byte-for-byte.
- `check_domain_string()` allows **only** `a-z`, `0-9`, `-`. Comment: *"we can do it because additional UTF-8 character's octets >= 128"* — TON DNS **deliberately bans every multi-byte UTF-8 sequence.** An emoji NS is past this guardrail with no reference to copy.
- Length `> 3*8`, `<= 126*8`, `mod(len,8)==0` (guards 200–203).
- `get_top_domain_bits()` loops `load_uint(8)` to `\0` with **no length bound**.
- `read_domain_from_comment()` walks an arbitrary-depth ref chain.
- Bid = `op == 0` (plain transfer). Increment `msg_value >= muldiv(max_bid,105,100)` — **floor division, no absolute minimum step**.
- Auction duration decays with namespace age: 1 week at launch → 1 hour after a year. Anti-snipe extends to exactly 1h.
- **Outbid refund capped and lossy**: `min(max_bid, balance - min_tons_for_storage)`, sent **non-bounceable (0x10), mode 1**. Silent short-change if the balance dipped.
- Post-auction `op==0` restricted to owner: *"prevent coins lost right after the auction."*
- Winning bid forwarded to the collection with **mode 2 (ignore errors)** — silent failure, funds stay in the item.
- `min_tons_for_storage() = 1 TON`, subtracted before every payout.
- `op::dns_balance_release`: after 1 year since `last_fill_up_time`, **anyone** may pay ≥ `get_min_price` to force the domain back to auction; old owner refunded `balance - 1 TON` with **mode 2**.
- `last_fill_up_time` refreshed by transfer, edit_content, change_dns_record **and owner top-up** — so **any owner op renews for a full year at gas cost.** That is the whole renewal mechanism.
- **Records are NOT wiped on transfer.** `transfer_ownership()` passes `content` through unchanged. A seller can leave a `wallet` record pointing at themselves and receive the buyer's inbound funds after the sale.
- Collection has **no owner**, no `set_code`, no admin op. Immutable.
- Item honours `op::process_governance_decision` gated on `auction == null`, reading **config param 80**; `config_op 0` = forced transfer, `1` = destroy via `128+32`. **The sender is never checked** — authority derives from the config entry existing.
- `force_chain()` on `new_owner_address` **and** `response_destination`.
- Item `dnsresolve`: `throw_unless(70, mod(bits,8)==0)`, requires leading zero byte, and **if `subdomain_bits > 8` the category is overwritten with `"dns_next_resolver"H`**; always returns 8 bits consumed. Category 0 returns the whole dict.
- Unknown op → `throw(0xffff)`. Collection throws `0xffff` on empty body — **that check precedes the `flags & 1` bounce check**, so a bounced empty message throws.
- During auction `get_nft_data` reports `zero_address()` as owner.

### TelegramMessenger/telemint — the same problems solved differently
- **Bid step has an absolute floor and rounds up**: `max(new_bid + 1 TON, ceil(new_bid*(100+step)/100))` vs TON DNS's flooring muldiv (which rounds the increment to zero at small bids).
- **Auction config validated and bounded**: `initial_min_bid >= 2*min_tons_for_storage`, `max_bid == 0 || max_bid >= initial_min_bid`, `min_bid_step > 0`, `min_extend_time <= 7d`, `duration <= 365d`.
- Buy-it-now: `new_bid >= max_bid` sets `end_time = 0`.
- **Correctly gated external message**: `recv_external` returns *before* `accept_message()` if `now() < end_time`. Permissionless settle of a finished auction; nobody can burn balance poking a live one. **This is the pattern to copy.**
- Signed mint: `check_signature(slice_hash(cs), sig, pk)`, `subwallet_id`, `valid_since < now < valid_till`. **No seqno** — replay made harmless because the second deploy hits an initialised item and refunds. The preimage does **not** bind the bidder or the bid.
- Deploy path carries the comment *"Do not throw errors here!"* — returns null on bad config so the bid is refunded rather than bounced.
- Collection rejects all `op==0` unless body is exactly `"#topup"`: *"it is not possible to recover any money transferred to this account."*
- Cancel allowed only by owner and only while `last_bid` is null.
- Royalty `min(bid, muldiv(bid,num,den))`, skipped when royalty == beneficiary.
- Payouts use **mode 2**, capped at `balance - min_tons_for_storage`.
- Error codes 201–223, clean non-overlapping documented set.
- Forward-fee estimate `muldiv(fwd_fee, 3, 2)`; TON DNS uses the raw `fwd_fee`.

## E. Tooling worth pointing at this repo
Misti static analyzer (`CellBounds`, `DivideBeforeMultiply`, `EnsurePrgSeed`, `UnprotectedCall`,
`ArgCopyMutation`, `ExitCodeUsage`, `BranchDuplicate`, `SuboptimalSend`, …) — nowarp/misti.
TON Symbolic Analyzer tonsec.dev. Tolk fuzzer jubnzv/tolk-less. universalmutator (supports Tolk).
Trail of Bits ton-vulnerability-scanner skill.

## F. Highest-leverage seams for THIS project (researcher's own call)
1. **The hash-index seam.** Any emoji canonicalisation that runs at registration but not at
   resolution (or vice versa) creates names that are registrable but unresolvable, or resolvable
   to an address nobody controls. TON DNS bans multi-byte UTF-8 *on purpose*; there is no
   reference implementation past that guardrail.
2. **Records-on-transfer and rent-renewal semantics** are inherited defaults in TON DNS that
   should be decided explicitly, not copied.
3. **Mode `+2` on payout paths.** TON DNS and telemint both pay winning bids, royalties and
   release refunds with IGNORE_ERRORS. Same class as Onton, Storm Trade and TOB-MSIG-4/5.
