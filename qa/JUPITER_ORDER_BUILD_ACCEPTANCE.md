# Jupiter Order + Build — funded acceptance gate (not yet approved)

Status: **NOT READY FOR FUNDED EXECUTION**. The GitHub Actions funded job is deliberately disabled until the harness is fully implemented, reviewed, and independently verified. No proof may be claimed on the strength of a quote, simulation, or provider HTTP response.

## Scope

Prove distinct legitimate single-wallet spot paths rather than a one-transaction smoke test, while **not** starting legacy maker, wash-volume, holder-boosting, or multiwallet strategies.

### Minimum independently signed and finalized transactions

| Leg | API | Intent | Proof required |
| --- | --- | --- | --- |
| 1 | Jupiter Order → Execute | Independently authorized SOL→USDC purchase | Finalized signature, exact message and ownership/balance deltas |
| 2 | Jupiter Build → own RPC submission | Independently authorized SOL→USDC purchase | Finalized signature, exact message and ownership/balance deltas |
| 3 | Jupiter Build → own RPC submission | Sell only the verified acquisition from leg 2 | Finalized original signature, exact debit/credit and fee |
| 4 | Jupiter Order → Execute | Sell only the verified acquisition from leg 1 | Finalized original signature, exact debit/credit and fee |

For each leg, obtain new quotes and validate the actual API response. Verify funds after settlement before constructing the next leg. Stop completely on an unknown or failed outcome: do not generate or broadcast a replacement transaction. No looping. User approval and spend limits are mandatory. Do not claim the closing sale restored original SOL: report net SOL loss and any rent.

## Router-specific evidence

The unrestricted `/order` API chooses its own winner from Metis, JupiterZ, DFlow, and OKX. Log the router **actually selected** and verify the transaction's top-level program/signers against the route before signing. The operator cannot guarantee each router is selected, and a different winning router is **not** proof of the requested router. Distinct router acceptance is earned only with independently finalized trades and matching original messages.

The `/build` API is **Metis-only**. Build instructions are submitted through the operator's own RPC (or Jupiter transaction submit if specifically configured); they are **not** sent to `/execute`. A `forJitoBundle=true` Build quote is *Jito-compatible route filtering only*: it does not prove a bundle was actually sent to Jito.

## Go/no-go checks

1. Exact source commit pinned; no production merge or deployment.
2. Independent preflight for all paths, signed-transaction safety review including RFQ cosigners.
3. Per-leg hard input cap and total wallet debit cap; preserve fee reserve.
4. Fsync evidence checkpoint before each single submission, with no automatic repost on unknown status.
5. Independent chain reconciliation for each signature, mint ownership, token deltas, net native SOL and fees.
6. Per-run balance reconciliation: total tokens sold must match acquired tokens, no leftover unaccounted position or unresolved signature.
7. Live proof includes four unique signatures, finalization slots, selected router, input/output base units, network fees, net wallet change and explorer URLs.
8. CI gate must pass before the funded job is re-enabled. Any failure = not accepted.

## Existing evidence

Earlier funded tests independently proved Raydium and Jupiter Metis execution through the QA harness. They do not prove Jupiter Build, JupiterZ, DFlow, OKX, mixed Order/Build session custody or the original production bot's entire workflow.

The previous one-order funded action was not sufficient and is disabled. Do not run it.
