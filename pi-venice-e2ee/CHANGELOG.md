# Changelog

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
