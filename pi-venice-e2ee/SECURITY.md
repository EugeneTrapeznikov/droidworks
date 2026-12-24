# Security and privacy

This is an experimental client integration. Its verification and encryption use the official `@nearai/inference-sdk`; it implements no cryptographic primitives.

## What is protected

For every inference turn through `venice-e2ee-v4`, native conversation content is encrypted between the local helper and the remote inference TEE: system/user messages, conversation history, tool schemas, call arguments, tool results, and answer/reasoning content. Public model/routing identifiers, authentication, stream mode, timing, sizes, and some usage metadata remain visible to their service recipients. Catalog, attestation, and receipt requests use HTTPS.

The helper verifies nonce/key bindings, CPU TCB `UpToDate`, required GPU evidence, and the expected canonical model label. All returned attestation reports must pass. A completed response is accepted only with a `provider_tee` receipt matching an originally verified worker and binding the exact encrypted request and response bytes. Gateway receipts are rejected.

## Evidence freshness

Venice throttles the attestation lookup to 6–9 fetches per rolling ~60 s window, so fetching once per model call limited a session to roughly seven model calls per minute. Pi now keeps one fetched evidence bundle per model for 45 s and hands it to the per-completion helper.

What this does and does not change:

- **Unchanged:** the helper re-verifies the reused bundle on every turn against the same policy — TCB `UpToDate`, required GPU evidence, canonical model, nonce binding. Reuse never skips verification and never means "previously verified".
- **Unchanged:** the response receipt still binds the exact encrypted request and response bytes to the verified worker signer, per turn.
- **Changed:** evidence freshness is per 45 s window rather than per request. A reused bundle carries the nonce it was fetched with, so it proves the worker's state at fetch time, not at request time.
- **Failure mode:** a rotated model key fails closed. Reused evidence names the old signer, so decrypt or the receipt check rejects the turn and the entry is cleared; the next turn fetches fresh evidence. Inference is not replayed automatically.
- **Cleared:** any `upstream`, `verification`, or `protocol` failure drops the entry, as does a request for a different model.

Only the non-billable attestation and receipt lookups retry (four attempts, 2 s/8 s/20 s/32 s backoff, HTTP 429/503 only), and a persistent throttle reports as `upstream` rather than as a verification failure. A rejected response may still have incurred provider charges.

Pi receives answer content and native tool calls only after those checks complete. The upstream stream is buffered. Failed verification produces an error; it does not select a different provider, use plaintext inference, or automatically replay inference.

## Trust assumptions and limits

- Genuine hardware/key evidence and signed byte receipts do not independently approve the workload's source code, container image, deployment, or model weights. This integration does not configure an independently approved deployment/weights allowlist. The deployment operator remains trusted for that layer. It is not a proof of answer correctness or an independently security-audited product.
- Pi, extensions, sessions, local files, and the private local pipe handle plaintext. Install only extensions you trust. Model calls through another provider and a tool's own network requests have their own protections.
- The remote TEE decrypts model content to perform inference. The ordinary gateway carries its encrypted envelope. Privacy depends on the SDK implementation, vendor trust roots/services, the endpoint workload, and the local machine.
- Verification needs access to Venice and the SDK's Intel/NVIDIA verification services. Unavailable evidence fails closed. SDK-default model-key mode is used; explicit ephemeral mode is not enabled.
- The API key is resolved locally and delivered through the private helper pipe. It is not placed in process arguments, model content, or child environment variables. A user-selected key file is checked as an owner-private regular file on supported POSIX systems. Pi stores credentials only when the user explicitly uses its login flow.
- A helper is isolated per completion. Cancellation terminates it; loss of its parent stops pending work. Request/frame/response bounds are enforced, including a 1 MiB bound on reused evidence. The evidence cache lives in the Pi process, holds one entry, and is never persisted.
- Runtime dependencies are version-pinned directly. The repository lockfile records the tested development graph; ordinary consumers may resolve indirect dependencies differently. Review the actual installed graph and update deliberately.

## Diagnostics and reports

`/venice-e2ee doctor` checks local setup without running billable inference. Progress contains fixed stage names only. Error messages exclude raw provider bodies, credentials, headers, prompts, and tool contents. Do not enable external HTTP tracing or share session transcripts when reporting a problem.

For ordinary bugs, open an issue with package/Pi/Node versions, the failing stage, and a synthetic reproduction. Keep keys, private prompts, tool outputs, raw attestation evidence, and request identifiers out of public issues. For a suspected vulnerability, use GitHub's private vulnerability reporting when available or contact the repository maintainer privately before posting details.
