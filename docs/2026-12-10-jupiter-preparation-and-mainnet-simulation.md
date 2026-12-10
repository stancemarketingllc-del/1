# Jupiter standalone spot-order preparation & read-only mainnet simulation — Dec 10, 2026

## Evidence

- Trading bot repository: `forricherforpoorerllc-spec/v0-raydium-trading-bot`
- Bot development branch: `fix/pump-trade-validation-2026-12-09`
- Bot acceptance source commit: `9ee526cbe77f3015dc53fff02220392384c46360`
- QA workflow: `stancemarketingllc-del/1/.github/workflows/jupiter-quote-acceptance.yml`
- Successful GitHub Actions run: https://github.com/stancemarketingllc-del/1/actions/runs/48630248503
- **Completed successfully**: `404 passed, 404 total`; `37 passed, 37 total` test suites. TypeScript compile succeeded.

## Implemented in bot development branch

1. `src/jupiterQuote.ts`: quote-only Jupiter V2 route discovery, including multi-DEX quotes.
2. `src/spotRouteDiscovery.ts`: preserve direct Raydium and Pump.fun/PumpSwap pool candidates side by side with Jupiter's priced quote; do **not** treat discovery and a priced executable quote as equivalent.
3. `src/jupiterOrder.ts`: Jupiter V2 assembled V0 order retrieval with explicit single-wallet public taker, capped exact input amount, capped Jupiter fee, requested slippage bounds, correct signer and fee-payer validation. Does **not** sign or submit.
4. `src/jupiterOrderSimulation.ts`: deserialize and simulate an already prepared unsigned order using Solana `simulateTransaction` with `sigVerify:false`, `replaceRecentBlockhash:true`. Records simulation outcome and compute units. No transaction broadcast.
5. `tests/unit/jupiter-quote.test.ts`, `tests/unit/spot-route-discovery.test.ts`, `tests/unit/jupiter-order.test.ts`, `tests/unit/jupiter-simulation.test.ts`: regression cases for malformed inputs, token mismatches, wrong signer, excessive fees, RPC errors, failed simulation, and nonexecution guarantees.

## Actual current mainnet acceptance case

- Requested output mint: `J8xJDFv4WL4JaFqWqiEwmE5NY44mYcCH7ZxjxmeJJXbU` (Token-2022).
- Input amount: `1,000,000` lamports = `0.001 SOL`; input safety cap: `5,000,000` lamports.
- Public taker: `J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb`. **Only public address loaded**.
- Router selected for final simulated transaction: `dflow`.
- Quoted expected output: `178,618,135` output base units. **Quote is not a confirmed balance.**
- Jupiter fee: `10` bps.
- Assembled V0 transaction: `830` bytes, one required signer, fee payer verified.
- Quote lastValidBlockHeight: `457927879`. No execution occurred.
- Read-only Solana simulation: **simulated-success**, `err: null`, bank slot `479919775`, `155,012` compute units.
- Real SOL spent: **0 SOL**. No signing, no submitting, no `/execute` calls. No trading loops.
- **No output-token balance reconciliation**: `simulateTransaction` does not expose confirmed pre/post token balance sheets in the installed Solana SDK. True deltas require a finalized real transaction receipt.

## Observed issues and corrections

- An ephemeral unfunded taker obtained a quote but no assembled order; Jupiter documents router-specific `errorCode` for insufficient funds. The live acceptance switched to the existing funded QA wallet's **public address only**.
- The current Jupiter /order response serializes `lastValidBlockHeight` as a decimal string; the bot now validates both numeric and canonical decimal string heights, rejecting unsafe values.
- A first simulation implementation wrongly assumed `SimulatedTransactionResponse` included token pre/post balances. Removed that inference after real TypeScript failed.
- Jest installs of `@solana/web3.js` differed between the root and trading subprocess, so a valid versioned transaction failed constructor identity comparison. Tests now compare actual serialized bytes.

## Remaining gates

- The trading-loop pipeline is deliberately **not connected** to this module.
- The new Jupiter order has **not** been signed, sent or finalized on mainnet.
- No direct Meteora or Orca SDK implementation was added: Jupiter V2 handles quoted multivenue routing where available.
- Order response basic signer/fee checks are **not** a comprehensive on-chain instruction/program audit and do **not** establish automatic execution safety.
- Before any independent live swap, use an authorized secure external signer and review the exact returned transaction, current quote, minimum output, fees, transaction expiry and destination accounts. Do not reuse old or expired transactions.
- This acceptance is on the December development branch. Render production release was not changed.

**Conclusion:** Actual Jupiter transaction construction and read-only Solana mainnet simulation passed for user's token, using the working API/RPC stack. Full real trade settlement and recovery remain unproven.
