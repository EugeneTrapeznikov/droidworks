# Changelog

## 0.1.0-beta.3

- Extend the non-billable retry tail to 2 s/8 s/20 s/32 s. The measured attestation budget is 6–9 fetches per rolling ~60 s window and recovers ~50 s after a burst, so the previous 30 s of backoff still surfaced a freshly hit wall as an `upstream` failure.
- Make the retry delays injectable so the engine suite no longer waits out the real backoff: `npm test` dropped from 222 s to 1.8 s.
- Reuse one fetched attestation bundle per model for 45 s in the Pi process. Venice allows 6–9 attestation fetches per rolling ~60 s window, which capped a session at roughly seven model calls per minute; six consecutive turns now spend one fetch. The worker re-verifies the bundle on every turn, so reuse never means "previously verified", and rotation fails closed. `SECURITY.md` documents the freshness change.
- Add `scripts/live-probes/` with the non-billable attestation-budget probe and the measured ceiling, including the `x-no-aliasing: true` header a hand-built request needs.

## 0.1.0-beta.2

- Report upstream throttling and unavailability as `upstream` instead of a verification failure. The NEAR SDK wraps transport errors, so the HTTP status is now recovered through the cause chain.
- Retry the non-billable attestation and receipt lookups up to three times with 2 s/8 s/20 s backoff on HTTP 429/503, covering Venice's rate limit on those endpoints. Inference is never retried.
- Keep the Pi-facing error message digit-free so Pi does not treat a throttled turn as retryable.
- Clarify the retry policy in `README.md` and `SECURITY.md`.

## 0.1.0-beta.1

- Venice `near-v4` full-payload E2EE with native Pi tools and the official inference SDK.
- Required CPU/GPU and nonce/key checks, canonical-model checks, and worker-signed exact encrypted-body receipts before content release.
- Isolated supported-Node helper, bounded private IPC, cancellation, explicit failure, and metadata-only progress.
- Native Pi API-key authentication, environment configuration, optional owner-private key-file input, model discovery, and a local setup diagnostic.
- Experimental release with explicit workload-approval and privacy limits.
