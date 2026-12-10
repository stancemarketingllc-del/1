# 2026-12-10 — Mainnet custody QA incident and acceptance record

**Scope:** A one-time, authorized test of a Solana System Program SOL transfer and recovery. This is not evidence of Raydium, Pump.fun, PumpSwap, or Jito execution. Do not use this record as production readiness approval.

## Evidence from actual run

- GitHub Actions: https://github.com/stancemarketingllc-del/1/actions/runs/48601131835
- Requested signing blockhash: `GUvkjCvbjnspM9cgr1KU8Jws837bangtqnV1fAZWttYz`
- `getLatestBlockhash` used at **2026-12-10 17:09:22.296 UTC**, recording `lastValidBlockHeight=457886279`.
- Signed 0.005 SOL transfer attempted at **17:10:07.829 UTC** — **45.533 seconds after request**.
- RPC preflight returned `-32002 Transaction simulation failed`, with `data.err=BlockhashNotFound`. The transfer did not produce a confirmed receipt.
- Attempted signature: `48hXmMhKhnxsecxzFREwYG1M5XEEGsPXvkPqwNMuS9BL3Mim55AfespBsrRqJERJvUoHeF68G4jHwTmR8LvDnZ73`.
- Prior harness accepted a 115,000 ms clock-based delay without enforcing block-height validity or `isBlockhashValid`. This was unsafe for an externally signed non-durable-nonce Solana transaction.
- The old harness subsequently returned `RECEIPT_UNRESOLVED_NO_AUTOMATIC_RETRY`, and its error-reporting step encountered a separate `GITHUB_PUT_500` response.

## Independent read-only chain reconciliation

GitHub Actions: https://github.com/stancemarketingllc-del/1/actions/runs/48601454833

Read at **17:12:33 UTC**:
- Source wallet `J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb`: **60,000,000 lamports**.
- Destination `5p5xq2ziGg5LvXowe22WMSL8FC5LsB24xhexGdFqtR7t`: **0 lamports**.
- Queried transaction signature status: **null**.
- Conclusion at the checked finalized slot: no funds moved; do not infer successful transaction or recovery.

## Completed mitigations

1. Removed `.github/workflows/live-custody-test.yml`, which had the obsolete push-triggered mainnet submission procedure.
2. Removed `.qa/live-roundtrip.js`. Preserved the GitHub run logs and historical evidence for the incident.
3. Added `guards/blockhashGuard.js`, which rejects expired clock leases, insufficient remaining block height, invalid RPC recognition, bad/missing blockheight data, and inappropriate safety thresholds **without submitting a transaction**.
4. Added `guards/auditWriter.js`, which verifies durable evidence, retries transient write errors, and refuses conflicting/overwritten records.
5. Added `tests/transaction-freshness-incident.test.ts`: **11 regression cases** covering the real 45-second failure and audit-write errors.

Updated GitHub Actions: https://github.com/stancemarketingllc-del/1/actions/runs/48602759218

- TypeScript: **PASS**
- Jest: **36 suites, 366 tests passed**
- The test suite includes production custody signature journaling against an isolated local Solana bank runtime, but does **not** include new mainnet submissions.

## Unresolved acceptance gates — do not claim complete

- A new authorized live test requires a permitted signer/runner with private keys securely kept out of GitHub files, GitHub logs, and chat. The attempted secure-signing workflow was blocked; do not bypass that control.
- Any signer-to-broadcaster handoff must stay inside the current blockhash validity window, verify `lastValidBlockHeight` and the receiving RPC's `isBlockhashValid`, and **halt** on any unknown receipt without blindly reconstructing or retrying.
- Actual first-transfer and return-transfer **finalized** signatures, exact recipient balances, observed network fees, and durable journal reconciliation are **not yet available** for this test.
- Full venue-specific swap or bundle execution is **not** established by the custody tests.
- The new audit writer's transient-error handling passed mock regression tests; GitHub's transient 500 itself is an external service response and cannot be guaranteed never to recur.

**Safety**: Do not fund additional wallets or reuse the expired signed transaction. Do not perform automated volume-generating trading or claim production readiness based on offline tests.

## Follow-up read-only mainnet verification (2026-12-10 17:22:37 UTC)

GitHub Actions: https://github.com/stancemarketingllc-del/1/actions/runs/48603233699

- Primary Solana RPC returned a **valid fresh blockhash** confirmed by `isBlockhashValid=true`.
- At the time of the check, `lastValidBlockHeight=457889971`, `getBlockHeight=457889821`: **150 blocks remaining**. Read-only probe completed in **1,112 ms**.
- Funding wallet remained at **60,000,000 lamports**; receiver remained at **0 lamports**.
- The prior failed signature was still absent from the queried status history.
- This establishes normal fresh-blockhash recognition on the tested endpoint, supporting the stale-signing-handoff diagnosis. The failed-run submission-time height was not recorded, so the exact expiry height of the earlier transaction cannot be independently reconstructed from the workflow logs alone.
