# Pi Venice E2EE

[![CI](https://github.com/EugeneTrapeznikov/droidworks/actions/workflows/ci.yml/badge.svg)](https://github.com/EugeneTrapeznikov/droidworks/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/tag/EugeneTrapeznikov/droidworks?filter=pi-venice-e2ee%40*&label=release)](https://github.com/EugeneTrapeznikov/droidworks/releases?q=pi-venice-e2ee&expanded=true)

An **unofficial, experimental** Venice `near-v4` provider for Pi. It encrypts native conversation/tool content and checks hardware evidence and worker-signed response receipts before Pi receives an answer or tool call.

```text
Pi native messages and tools
           │ private local pipe
           ▼
Isolated Node helper · official NEAR AI SDK
           │ encrypted native conversation
           ▼
Venice gateway → remote CPU/GPU inference TEE
           │ encrypted response + worker receipt
           ▼
Helper verifies complete response → Pi executes local tool
```

The model runs remotely. The helper runs locally for SDK compatibility, verification, and encryption. Pi's built-in OpenAI adapter owns message conversion, native tools, hooks, and usage accounting. This route uses native tool fields throughout.

## Requirements

- Pi **1.11.0** API compatibility, with Node **22.22.2 or newer** for the host.
- An existing Node **≥24.22.1** for the helper; Node 26 is supported. When Pi already uses a supported Node, its executable is used by default.
- A Venice API key with access to the listed models.
- HTTPS access to Venice and the SDK's Intel/NVIDIA verification services.

macOS and Linux are the release targets. Native Windows is unverified. The extension never downloads Node, upgrades global software, or changes default models.

## Install from a tagged Droidworks release

Use a supported Node ≥24.22.1 for dependency installation. This can be selected for these commands without changing a global default.

```bash
git clone --depth 1 --branch pi-venice-e2ee@0.1.0-beta.1 \
  https://github.com/EugeneTrapeznikov/droidworks.git
cd droidworks/pi-venice-e2ee
npm ci --omit=dev --ignore-scripts --legacy-peer-deps
pi install .
```

Pi manages the local package declaration. Keep this checkout at a stable location. From an existing checkout, use the same dependency/install commands in this directory. The GitHub release also supplies a standalone npm-format tarball and SHA-256 checksums. Verify the checksum, extract the `package/` directory, run `npm install --omit=dev --ignore-scripts --legacy-peer-deps` there, then `pi install /absolute/path/to/package`. The npm-format tarball excludes the development lockfile; the tagged checkout includes it.

For managed npm registry installation, use an explicitly published package version. A GitHub release and npm registry publication are separate distribution channels; the tagged checkout/tarball instructions work without a registry publication.

Restart Pi or `/reload`. Configure credentials and select **`venice-e2ee-v4`** in `/model`.

## Credentials

Choose one source:

1. **Pi login:** `/login`, then choose the Venice E2EE API-key entry. Pi owns its credential store.
2. **Environment:** supply `VENICE_API_KEY` securely to the Pi process.
3. **Key file:** set `VENICE_API_KEY_FILE` to an absolute path to an owner-only dotenv file containing `VENICE_API_KEY`. The file must be a current-owner regular file with owner-only permissions (normally mode `600`) and no symlink. This is opt-in; the package assumes no private directory layout.

The resolver prefers a stored Pi key, then `VENICE_API_KEY`, then the explicit key file. Never put a real key in a command argument, project configuration, public issue, or source control. The extension resolves it locally and sends it to its helper through a private pipe, separately from model content.

For a Pi host using Node 22, select the existing compatible helper executable:

```bash
export VENICE_E2EE_NODE=/absolute/path/to/supported/node
```

A missing or unsupported helper produces a setup error. The package has no Python installer, runtime manifest, local HTTP listener, or background daemon.

## Use and diagnose

- `/model`: select `venice-e2ee-v4` and a listed model.
- `/venice-e2ee doctor`: inspect local runtime/authentication setup without billable inference. Configured credentials are reported without their value.
- The status line shows fixed verification/generation phases. Provider payloads are excluded.

Each model completion uses a fresh helper. The entire encrypted upstream response is buffered, decrypted, and receipt-verified before Pi receives content. **Expect a quiet generation interval followed by buffered output**, with progress explaining the stage. A tool-result follow-up is another complete verified model request.

Attestation evidence is fetched once and reused for 45 s per model, because Venice throttles that lookup to 6–9 fetches per rolling ~60 s window. Reused evidence is still verified locally on every turn, and the per-turn receipt still binds the exact encrypted request and response bytes. See `SECURITY.md` for what reuse does and does not weaken.

There are no automatic inference retries or alternate-provider/plaintext fallbacks. A verification rejection may follow billable inference. Retry deliberately after resolving the cause.

Only the two non-billable lookups are retried: each attestation and receipt fetch gets up to four retries with 2 s, 8 s, 20 s, and 32 s backoff on HTTP 429 or 503, because Venice throttles those endpoints. The total outlasts the measured ~60 s attestation window. The turn itself is never replayed. A throttle that outlasts the retries is reported as `upstream`, never as a verification failure.

## Models

Discovery uses the public Venice catalog. An eligible model must advertise online text inference, `near-v4`, E2EE, TEE attestation, and native function calling, and have a reviewed route/canonical-name mapping in this package. Unknown canonical mappings are excluded.

The initial mappings cover the standard and abliterated DeepSeek V4.1 Flash variants. Censorship metadata is a model attribute, separate from encryption eligibility. The default output cap is 16,384 tokens. Image input is unsupported.

Online startup completes bounded public catalog discovery before provider registration, so explicit model selection works in a fresh agent directory. Offline startup avoids catalog requests. Catalog failure leaves this provider empty and available for a later refresh; it does not invent models or interfere with other providers. User model overrides remain Pi-owned.

## Verification and privacy

Every accepted completion requires:

1. All returned model attestations verified by the official SDK, with CPU TCB `UpToDate`, required and verified GPU evidence, nonce/key bindings, and an expected canonical model-name check.
2. Official SDK full-payload request encryption and authenticated response decryption.
3. A `provider_tee` receipt matching an originally verified worker and binding the **exact encrypted request and response bytes**.

Conversation content includes messages, native tool schemas, arguments, results, and answer/reasoning text. Authentication, routing/model identifiers, timing, sizes, some usage metadata, and catalog/proof requests retain their ordinary HTTPS handling.

Pi/plugins/sessions/local tools handle plaintext. A tool's external network traffic and model calls through another provider have their own protections. This integration does **not** configure an independently approved software/weights allowlist; the endpoint operator remains trusted for that layer. Hardware evidence and byte receipts are not a proof of answer correctness or an independent security audit.

Read [SECURITY.md](SECURITY.md) for the full trust assumptions, failure policy, and reporting guidance. SDK-default model-key mode is used; explicit ephemeral mode is not enabled.

## Existing installations

The npm package name is `pi-venice-e2ee`; the provider ID is `venice-e2ee-v4`. Disable an existing private/custom extension registering that ID before enabling this package. Pi package-source deduplication does not resolve two different extensions registering one provider.

Back up configuration before a migration. Review obsolete placeholder credentials or endpoint overrides for this provider; they can shadow its native authentication. Preserve user model overrides, credentials, default selections, and unrelated providers. This extension performs no automatic migration or configuration rewriting.

## Development

Use an existing supported Node ≥24.22.1 for the complete worker suite:

```bash
npm ci --ignore-scripts --legacy-peer-deps
npm test
npm run typecheck
npm run test:package
npm pack --dry-run
```

Tests use synthetic fixtures and credential-free fakes. Real-service smoke tests are an explicit, separate release check on a credentialed machine; credentials and results stay outside the public checkout. Test the packed artifact with a clean Pi agent directory, not only source imports.

Runtime dependencies are pinned directly, Pi modules are host-provided peers, and the repository lockfile records the tested development graph. Inspect the actual consumer dependency graph when evaluating a release. See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## Sources

- [Venice TEE/E2EE documentation](https://docs.venice.ai/guides/features/tee-e2ee-models.md)
- [Official inference SDK](https://github.com/nearai/inference-sdk/tree/main/js), pinned here to 0.5.0
- [E2EE protocol](https://github.com/nearai/inference-proxy/blob/main/docs/e2ee.md)

Current upstream documentation can describe features beyond the pinned SDK and this package's explicit policy.
