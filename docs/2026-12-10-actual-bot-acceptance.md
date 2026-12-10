# Actual bot acceptance — 2026-12-10

## Scope and provenance

**Actual bot source:** `forricherforpoorerllc-spec/v0-raydium-trading-bot` development commit `204a6498c678fb2f273518d0437805a753c7250c` (NOT deployed `main`).

**QA workflow:** `.github/workflows/configured-bot-rpc-verification.yml` at Stance commit `8b08d1c835de4d5524a84a8384625bd86381a6d2`.

**Evidence:** https://github.com/stancemarketingllc-del/1/actions/runs/48619617581 — completed **success**, including the actual-bot job. No user wallet key, API key, or signing seed was used or printed.

## Actual results (from job 149414074064 logs)

| Verification | Evidence/result |
|---|---|
| Real bot TypeScript compilation | PASS |
| Real bot `preflight.ts` against configured RPCs | 6 pass, 2 expected warnings, 0 failures |
| Configured RPC blockhash health | 3 distinct configured endpoints tested; 3 healthy; 149–150 blocks remaining at check |
| Production `RaydiumSwap.create()` failover | PASS when primary intentionally set to unreachable loopback; selected configured fallback; no transaction |
| Production Raydium `buildTx('buy', ...)` | PASS, BONK/WSOL Raydium CLMM pool `GtKKKs3yaPdHbQd2aZS4SfWhy8zQ988BJGnKNndLxYsN`, V0 serialized bytes=922, instructions=7 |
| Cryptographic signature verification | PASS for ephemeral fee-payer Ed25519 signature on the actual SDK-built transaction |
| Actual bot unit test suite + expanded custody tests | **366 tests passed in 36 suites** |
| Real in-process Solana bank | PASS, actual System Program transfer of synthetic lamports submitted by production `submitCustodyTransfer`, credited and journaled; no mainnet send |
| Ack-loss recovery | PASS, bank executes, simulated ack lost, original signature reconciled, no duplicate submission |
| Blockhash expiration / GitHub audit 500 handling | Incident regression checks PASS |
| Real mainnet transfer/swaps | **NOT PERFORMED** |
| Real user SOL spent | **0 SOL** |

Mainnet RPC endpoints came from the previously existing GitHub Environment **ENV** secrets. A missing `RPC_URL_2` was immaterial: `RPC_URL` and the configured fallback variables supplied three distinct working endpoints.

## Acceptance boundaries

A production code module passing in-process Solana bank does **not** prove all venue programs execute: Raydium AMM/CPMM/CLMM full program execution, Pump.fun bonding curve, PumpSwap, Jito bundles, token-account rent, transaction landing under congestion, network confirmation and real wallet sweeping remain separately unverified on mainnet.

The GitHub Actions test is not the currently deployed Render release: Render `v0-raydium-trading-bot` still targets `main` at historical commit `4ab80dcd07ea14bc82d0f3941936652c9b1d3ffe` as of this audit. The December changes remain on draft PR #1 in the development branch. Deployment was not changed.

The existing synchronous `new RaydiumSwap(swapConfig.RPC_URL, ...) ` callsites still bypass asynchronous factory failover. The new acceptance run proves the factory works; it does not show every callsite uses it.

**Interpretation:** configured-RPC integration, signed CLMM instruction construction, and in-process custody execution are verified. Claiming complete real-mainnet venue/volume/custody functionality would go beyond the evidence.

**Safety:** No live trading loops or coordinated artificial-volume activity were executed. No previously exposed credentials or test-wallet key was used.
