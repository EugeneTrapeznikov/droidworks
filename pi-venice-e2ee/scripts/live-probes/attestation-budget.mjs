// Measures the Venice attestation budget: bucket size, recovery time, and whether the
// signature endpoint shares the bucket. Non-billable (no inference). Uses the real SDK
// client, because a hand-built request must send `x-no-aliasing: true` or Venice answers
// 404 and the measurement silently becomes "every request failed".
//
// Cost: one run empties the bucket, which blocks attestation for roughly a minute
// afterwards, including turns started in Pi. Run it deliberately.
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const PACKAGE_ROOT = new URL('../..', import.meta.url);
const API_KEY_FILE = process.env.VENICE_API_KEY_FILE ?? `${process.env.HOME}/.config/venice/e2ee-proxy.env`;
const ALIAS = process.argv[2] ?? 'e2ee-deepseek-v4-1-flash-1017-abliterated';

const apiKey = parseEnv(readFileSync(API_KEY_FILE, 'utf8')).VENICE_API_KEY;
const sdk = await import(new URL('node_modules/@nearai/inference-sdk/dist/index.js', PACKAGE_ROOT));

const scopedFetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.pathname === '/api/v1/attestation/report') url.pathname = '/api/v1/tee/attestation/near/4';
  const headers = new Headers(request.headers);
  headers.set('X-Venice-TEE-E2EE-Version', 'near-v4');
  const response = await fetch(url, { method: 'GET', headers, redirect: 'error' });
  return new Response(await response.text(), { status: response.status, headers: response.headers });
};

const client = new sdk.AttestationClient({ apiKey, baseUrl: 'https://api.venice.ai/api/v1', fetch: scopedFetch });
const statusOf = (error) => error?.cause?.upstreamStatus ?? error?.failure?.details?.status ?? error?.status ?? String(error?.code);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const attest = async () => {
  try { await client.fetchModelAttestations({ model: ALIAS, signingAlgo: 'ed25519' }); return 200; }
  catch (error) { return statusOf(error); }
};
const signature = async (completionId) => {
  try { await client.fetchCompletionSignature({ completionId, signingAlgo: 'ed25519' }); return 200; }
  catch (error) { return statusOf(error); }
};

const started = Date.now();
const elapsed = () => ((Date.now() - started) / 1000).toFixed(1);

let fetches = 0;
for (; fetches < 40; fetches++) {
  const status = await attest();
  if (status !== 200) { console.log(`bucket holds ${fetches} fetches; blocked at ${elapsed()}s with HTTP ${status}`); break; }
}
if (fetches === 40) console.log('no wall within 40 fetches');

// An unknown completion id answers 404, so a 429 here means the bucket is shared.
console.log(`signature while blocked -> ${await signature('00000000-0000-0000-0000-000000000000')}`);

const recoveryStart = Date.now();
for (let attempt = 0; attempt < 24; attempt++) {
  const status = await attest();
  const at = ((Date.now() - recoveryStart) / 1000).toFixed(0);
  console.log(`  +${at}s -> ${status}`);
  if (status === 200) { console.log(`recovered after ${at}s`); break; }
  await sleep(5000);
}
