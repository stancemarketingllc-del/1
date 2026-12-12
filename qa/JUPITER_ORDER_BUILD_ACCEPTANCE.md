# Jupiter Order / Build — Eight-leg funded acceptance specification

## Status
Eight-leg acceptance logic committed and 22 read-only contract tests passed.
**No eight-leg funded run has executed.** The obsolete four-leg funded job is disabled.
The earlier real-money job (GitHub Actions run 48987361042) completed only one
Order/Metis SOL→USDC buy (signature
4oLbNCA7qo6gjrfhsV8zE73B9iak7LNEdSQERc28e6jPEyVYnqTEkAxnGTiwSzPXHkXohK1s99tQkww2XgdALUeG,
0.001005437 SOL total debit and 58154 base units of USDC received); the Build
buy stopped during signed simulation with no Build broadcast. That previously
received USDC must remain a separately accounted baseline, never included in a
new test's purchases.

## Eight legitimate single-wallet mainnet transactions

1. **order-buy-a**: Jupiter unrestricted Order buy, 0.001 SOL.
2. **build-buy-a**: Jupiter Metis Build buy, 0.001 SOL.
3. **build-sell-a**: Build sell exactly the USDC finalized in #2.
4. **order-sell-a**: Order sell exactly the USDC finalized in #1.
5. **order-buy-cross**: Order buy, 0.001 SOL.
6. **build-sell-cross**: Build sell only the USDC finalized in #5.
7. **build-buy-cross**: Build buy, 0.001 SOL.
8. **order-sell-cross**: Order sell only the USDC finalized in #7.

This exercises two execution paths for both buy and sell, plus opposite-path
settlement and independent routing changes. No wash-volume, multiwallet, maker,
holder-boosting, or scheduled-loop behavior is included.

## Acceptance proof required
- Exactly eight distinct chain-finalized signatures, each with its own slot.
- Exact on-chain original message match, correct wallet signer, mint and receipt deltas.
- Each sale amount equals the bought amount from its named acquisition leg.
- No duplicated signature, no retry of any submitted transaction of unknown outcome.
- Final USDC balance equals **this run's** starting USDC balance, which may
  include historical holdings from the failed earlier run.
- Four buys each capped at 1,000,000 lamports of swap input; cumulative
  observed native SOL debit on purchases limited to 12,000,000 lamports,
  including potential rent and fee overhead. Report actual balances and fees.
- Jupiter Order router must be recorded exactly as selected: Metis, JupiterZ,
  DFlow, or OKX. Never claim any router that wasn't selected and finalized.
- Build always uses Metis instructions and independent signed submission via
  Solana RPC. This is not a Jito bundle test.
- On RPC 429, expired blockhash, failed signed simulation, or ambiguous
  confirmation, abort safely without creating duplicate transactions.
- One full end-to-end funded job and a sanitized receipt artifact, not only
  simulated receipts or separate non-funded quotes.

## Current validation
The eight-leg ledger unit suite passes 22 tests. The earlier live API probe
verified actual Order and Build quote/instruction shapes. The Build code now
refreshes its blockhash from its own submission RPC, because the previous
Jupiter-provided hash was unknown to that RPC in the failure investigation.
This particular change still requires a successful **funded** Build receipt
before it can be declared proven.

Funding: manual, explicit user approval only. No automatic push-triggered
transactions. Production bot is unchanged.
