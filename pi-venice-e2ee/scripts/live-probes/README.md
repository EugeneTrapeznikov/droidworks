# Live probes

These scripts call the real Venice endpoints. They are release checks, not tests: the suites in `test/` never touch the network.

Run one only when you have decided to spend its cost.

## The attestation budget is the throughput ceiling

Measured 2026-12-24 against the live endpoint for `e2ee-deepseek-v4-1-flash-1017-abliterated`:

- `GET /api/v1/tee/attestation/near/4` holds **6–9 successful fetches per rolling ~60 s window**, then answers HTTP 429 (`{"error":"Rate limit exceeded."}`) for every request.
- A 429 does not extend the window. A blocked call recovers in **~50 s** once the burst stops.
- `GET /api/v1/tee/signature` answered 20 rapid requests without a 429, so it is not subject to the same bucket.

Consequences:

- Every model call spends one attestation, so an agentic Pi turn costs one attestation per tool round. Turns with more than ~7 model calls per minute reach the wall.
- Every run of a probe here blocks attestation for about a minute afterwards, including turns started in Pi in another window.

## Traps that produced wrong measurements

- A hand-built attestation request **must** send `x-no-aliasing: true` and `X-Venice-TEE-E2EE-Version: near-v4`. Without the first header Venice answers 404, which reads as "the bucket was already empty" if a probe only looks for 200.
- Building the URL by hand in general drifts from what the SDK sends. Import the SDK and pass it a scoped `fetch`, as `attestation-budget.mjs` does.

## `attestation-budget.mjs`

Non-billable: no inference, only attestation and signature lookups. Prints the bucket size, whether the signature endpoint shares it, and the recovery time.

```bash
/opt/homebrew/bin/node scripts/live-probes/attestation-budget.mjs [model-alias]
```

Cost: one run empties the bucket and blocks attestation for roughly a minute.
