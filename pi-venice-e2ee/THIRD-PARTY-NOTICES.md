# Third-party notices

The extension's original code is MIT-licensed; see [LICENSE](LICENSE). Cryptographic primitives and attestation verification are supplied by the official `@nearai/inference-sdk`, not implemented or vendored here. The directly imported OpenAI SSE parser is separately declared as a dependency.

| Direct dependency | Version | License |
| --- | --- | --- |
| `@nearai/inference-sdk` | 0.5.0 | MIT |
| `openai` | 7.72.0 | Apache-2.0 |

Pi packages are host-provided peers; they are not bundled. Dependencies installed by the package manager retain their own license and notice files. Their licenses do not relicense this extension or each other. Preserve applicable upstream notices when redistributing dependencies.

## NEAR AI inference SDK notice

MIT License

Copyright (c) 2026 NEAR AI

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## OpenAI SDK

The OpenAI SDK is distributed under the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0). Its complete license is included in the installed `openai/LICENSE`. This extension imports its SSE parsing interface; it does not distribute a copied parser implementation.

## Runtime dependency inventory

This inventory records package-declared licenses in the repository lockfile's dependency graph. It is an aid to review, not an independent legal audit. npm consumers can resolve indirect dependencies differently; inspect the actual installed graph and retain the accompanying license files.

| Package | Version | Declared license |
| --- | --- | --- |
| `@adraffy/ens-normalize` | 1.11.1 | MIT |
| `@anthropic-ai/sdk` | 1.19.0 | Apache-2.0 |
| `@babel/runtime` | 7.29.20 | MIT |
| `@freedomofpress/crypto-browser` | 0.3.0 | Apache-2.0 |
| `@freedomofpress/sigstore-browser` | 0.3.1 | MIT |
| `@freedomofpress/tuf-browser` | 0.3.0 | MIT |
| `@nearai/inference-sdk` | 0.5.0 | MIT |
| `@noble/ciphers` | 1.3.0 | MIT |
| `@noble/curves` | 1.2.0; 2.5.2 | MIT |
| `@noble/hashes` | 1.3.2; 1.8.2; 2.5.1 | MIT |
| `@opentelemetry/api` | 1.10.0 | Apache-2.0 |
| `@peculiar/asn1-schema` | 2.11.1 | MIT |
| `@peculiar/asn1-x509` | 2.11.1 | MIT |
| `@peculiar/utils` | 2.0.3 | MIT |
| `@phala/dcap-qvl` | 0.7.5 | Apache-2.0 |
| `@stablelib/base64` | 1.0.1 | MIT |
| `@types/node` | 22.7.5 | MIT |
| `@typesafe-ai/sdk` | 0.7.0 | MIT |
| `aes-js` | 4.0.0-beta.5 | MIT |
| `asn1.js` | 5.4.1 | MIT |
| `asn1js` | 3.1.0 | BSD-3-Clause |
| `base64-js` | 1.5.1 | MIT |
| `bn.js` | 4.12.5; 5.2.5 | MIT |
| `brorand` | 1.1.0 | MIT |
| `buffer` | 6.0.3 | MIT |
| `ed2curve` | 0.3.0 | Unlicense |
| `elliptic` | 6.6.1 | MIT |
| `ethers` | 6.18.0 | MIT |
| `fast-sha256` | 1.3.0 | Unlicense |
| `hash.js` | 1.1.7 | MIT |
| `hmac-drbg` | 1.0.1 | MIT |
| `hpke` | 1.1.10 | MIT |
| `ieee754` | 1.2.1 | BSD-3-Clause |
| `inherits` | 2.0.4 | ISC |
| `jose` | 6.3.1 | MIT |
| `json-schema-to-ts` | 3.1.1 | MIT |
| `minimalistic-assert` | 1.0.1 | ISC |
| `minimalistic-crypto-utils` | 1.0.1 | MIT |
| `ohttp-ts` | 0.7.3 | MIT |
| `openai` | 7.72.0 | Apache-2.0 |
| `pvtsutils` | 1.3.6 | MIT |
| `pvutils` | 1.2.0 | MIT |
| `quicvarint` | 0.2.2 | MIT |
| `safer-buffer` | 2.1.2 | MIT |
| `standardwebhooks` | 1.3.0 | MIT |
| `ts-algebra` | 2.0.0 | MIT |
| `tslib` | 2.7.0; 2.9.1 | 0BSD |
| `tweetnacl` | 1.0.3 | Unlicense |
| `undici-types` | 6.19.8 | MIT |
| `valibot` | 1.6.0 | MIT |
| `ws` | 8.23.1 | MIT |
| `yaml` | 2.9.1 | ISC |
