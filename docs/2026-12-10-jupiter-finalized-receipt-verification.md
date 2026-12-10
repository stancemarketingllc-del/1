# Jupiter isolated spot-settlement verifier — 2026-12-10

## Summary

Implemented a **read-only finalized receipt verifier** in the trading bot development branch. Verified against unit fixtures and against a real finalized Solana mainnet transaction that was **not** the prepared Jupiter order.

**No wallet keys were accessed, no transaction was signed, and no funds were sent.**

## Production code and version

- Repository: `forricherforpoorerllc-spec/v0-raydium-trading-bot`
- Branch: `fix/pump-trade-validation-2026-12-09`
- Commit: `493aaeea4ef3396646bd6bdffe3127f5949832e4`
- New module: `src/jupiterReceipt.ts`
- New regression tests: `tests/unit/jupiter-receipt.test.ts`

## Verified behavior

`reconcileFinalizedStandaloneJupiterOrder(rpc, originalPreparedOrder, policy)`:

1. Reads original signature status with `getSignatureStatuses([signature], { searchTransactionHistory: true })`. Unknown or not-finalized status is never treated as success and never grants permission to resend.
2. Reads version 0 transaction and metadata with `getTransaction(signature, { commitment:'finalized', maxSupportedTransactionVersion: 0 })`.
3. Checks signature, finalized slot, wallet fee payer, version, and **byte-for-byte equivalence of the on-chain transaction message to the originally prepared Jupiter order message** (includes instructions, accounts, lookup table references, and blockhash).
4. Distinguishes actual execution failure from successful execution with a user-policy violation.
5. For successful transactions, sums finalized pre/post token balances matching the taker's **owner pubkey and exact output mint**, not the quote or UI-formatted amount.
6. Calculates net SOL debit from the payer's finalized pre/post lamport balances, checks explicit maximum debit and minimum output, and reports the actual network fee.
7. Refuses to assert settlement if token-owner data, required balances, receipt or RPC data are absent or inconsistent.
8. Does not import signers or provide send/retry/sweep functions.

### Fully passing automated suite

- GitHub Actions: https://github.com/stancemarketingllc-del/1/actions/runs/48632396831
- **422/422 tests, 38/38 suites**.
- TypeScript compilation passed.
- The same run successfully fetched a real Jupiter assembled V0 order and simulated it against mainnet (`simulated-success`), without signing or broadcasting.

### Real-mainnet negative control

- GitHub Actions: https://github.com/stancemarketingllc-del/1/actions/runs/48632644213
- Existing funded QA wallet: `J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb`
- Mainnet finalized wallet history contained 1 transaction.
- Historical transaction signature: `4DrUY7sjPAmFnxu1xpyrp5pzU4rmUFFs19Wq43BLVNVZGP32sTMtDAHZhG7WStz5yXRtBhVc83NxQ6iQDxJnKTVB`
- The verifier compared it to a freshly assembled Jupiter order for `J8xJDFv4WL4JaFqWqiEwmE5NY44mYcCH7ZxjxmeJJXbU`.
- Actual result: `pending-or-unknown / FINALIZED_TRANSACTION_IDENTITY_MISMATCH`, `verifiedExactPreparedMessage=false`, `safeToResubmit=false`.
- This is an **intentionally rejected unrelated finalized chain transaction**, not a completed swap.

## Remaining requirements

- No real Jupiter swap has yet been signed, broadcast, finalized, or recovered.
- A positive real-mainnet acceptance test requires an authorized independent signer, an exact instruction/program review and actual per-wallet balance receipt.
- Read-only simulation cannot prove real settlement, future landing or realized token output.
- The Jupiter code remains isolated from the bot's automated multiwallet trading strategies; no integration into coordinated volume or holder generation.
- Changes are on the December development branch, not deployed to Render.

**Conclusion:** Real Jupiter order construction and simulation remain passing; the new receipt verifier now has strong unit coverage and real-mainnet evidence that unrelated transactions cannot be misclassified as its settlement. Positive finalized Jupiter settlement remains unproven.
