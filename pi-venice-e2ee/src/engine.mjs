import { BASE_URL, CHAT_URL, ERROR_CODES, MAX_ATTESTATION_BYTES, MAX_BODY_BYTES, MAX_REQUEST_BYTES, MODEL_ROUTES, STAGES } from './protocol.mjs';

const signingAlgo = 'ed25519';
const fail = (code) => { throw Object.assign(new Error('Venice request failed'), { safeCode: code }); };

// Retryable upstream conditions on the non-billable attestation/receipt lookups.
const RETRY_STATUSES = Object.freeze([429, 503]);
// Measured 2026-12-24 against the live endpoint: the attestation bucket holds ~6-7 fetches per
// rolling ~60 s window and recovers ~50 s after it empties. A 429 does not extend the window, so
// these waits are free; the tail must outlast the recovery or a wall hit at the window's start
// still surfaces as an upstream failure.
export const RETRY_DELAYS_MS = Object.freeze([2000, 8000, 20000, 32000]);

/** SDK failures nest the original transport error, so the status can sit at any depth. */
function upstreamStatusOf(error) {
  for (let current = error, depth = 0; current && depth < 4; current = current.cause, depth++) {
    if (Number.isInteger(current.upstreamStatus) && current.upstreamStatus >= 400 && current.upstreamStatus <= 599) return current.upstreamStatus;
    const status = current.failure?.details?.status ?? current.status;
    if (Number.isInteger(status) && status >= 400 && status <= 599) return status;
  }
  return undefined;
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(done, ms);
  const abort = () => { clearTimeout(timer); reject(Object.assign(new Error('Aborted'), { safeCode: 'aborted' })); };
  function done() { signal?.removeEventListener('abort', abort); resolve(); }
  if (signal?.aborted) return abort();
  signal?.addEventListener('abort', abort, { once: true });
});

/** Attestation and signature lookups are not billable, so a bounded retry is safe there. */
async function withRateLimitRetry(operation, signal, delays) {
  for (let attempt = 0; ; attempt++) {
    try { return await operation(); } catch (error) {
      if (attempt >= delays.length || !RETRY_STATUSES.includes(upstreamStatusOf(error))) throw error;
      signal?.throwIfAborted();
      await sleep(delays[attempt], signal);
    }
  }
}

export async function readBounded(body, limit = MAX_BODY_BYTES, signal) {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader(), chunks = [];
  let size = 0, abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => { reject(new Error('Aborted')); void reader.cancel().catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
  });
  try {
    signal?.throwIfAborted();
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), cancelled]);
      signal?.throwIfAborted();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) fail('protocol');
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}

/** Reused evidence from an earlier turn: re-verified locally, never trusted as already verified. */
export function validateAttestation(attestation) {
  const valid = attestation && typeof attestation === 'object' && !Array.isArray(attestation) &&
    Array.isArray(attestation.attestations) && attestation.attestations.length > 0 &&
    attestation.attestations.every(entry => entry && typeof entry === 'object' && !Array.isArray(entry)) &&
    attestation.clientBinding && typeof attestation.clientBinding === 'object' &&
    typeof attestation.clientBinding.nonce === 'string';
  if (!valid || Buffer.byteLength(JSON.stringify(attestation)) > MAX_ATTESTATION_BYTES) fail('request');
  return { attestations: attestation.attestations, clientBinding: attestation.clientBinding };
}

export function validatePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      typeof payload.model !== 'string' || !Object.hasOwn(MODEL_ROUTES, payload.model) || typeof payload.stream !== 'boolean' ||
      !Array.isArray(payload.messages) || !payload.messages.length) fail('request');
  for (const message of payload.messages) {
    if (!message || typeof message !== 'object' || typeof message.role !== 'string') fail('request');
    const content = message.content;
    if (content != null && typeof content !== 'string' &&
        !(Array.isArray(content) && content.every(part => part?.type === 'text' && typeof part.text === 'string'))) fail('request');
  }
  if (Buffer.byteLength(JSON.stringify(payload)) > MAX_REQUEST_BYTES) fail('request');
  return JSON.stringify({ ...payload, model: MODEL_ROUTES[payload.model] });
}

async function inspectCompletion(bytes, stream) {
  let id, actionable = false, finished = false;
  const inspect = (completion) => {
    if (completion.id !== undefined) {
      if (typeof completion.id !== 'string' || !completion.id || (id && id !== completion.id)) fail('verification');
      id = completion.id;
    }
    if (!Array.isArray(completion.choices)) fail('verification');
    // Pi's native adapter consumes only the first choice.
    for (const choice of completion.choices.slice(0, 1)) {
      const message = stream ? choice.delta : choice.message;
      if (message?.content != null && typeof message.content !== 'string') fail('verification');
      if (message?.content?.trim()) actionable = true;
      if (message?.tool_calls?.some(call => typeof call.function?.name === 'string' && call.function.name.trim())) actionable = true;
      if (typeof choice.finish_reason === 'string' && choice.finish_reason.trim()) finished = true;
    }
  };
  if (stream) {
    const { Stream } = await import('openai/core/streaming');
    if (!/(?:^|\r?\n)data:\s*\[DONE\](?:\r?\n|$)/.test(bytes.toString('utf8'))) fail('verification');
    // Without a quiet client the official parser logs malformed decrypted chunks.
    for await (const event of Stream.fromSSEResponse(new Response(bytes), new AbortController(), { logLevel: 'off' })) inspect(event);
  } else inspect(JSON.parse(bytes.toString('utf8')));
  if (!id || !finished) fail('verification');
  return { id, actionable };
}

// Only this injected seam is used by tests; the CLI always imports the actual SDK.
export async function execute(payload, { sdk, fetch: fetchImpl = globalThis.fetch, apiKey, signal, onProgress, retryDelaysMs = RETRY_DELAYS_MS, attestation } = {}) {
  let stage = 'request';
  const enterStage = (next) => {
    stage = next;
    if (STAGES.includes(stage)) onProgress?.(stage);
  };
  try {
    enterStage('request');
    const body = validatePayload(payload), alias = payload.model;
    if (typeof apiKey !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(apiKey)) fail('configuration');
    signal?.throwIfAborted();
    const scopedFetch = async (input, init) => {
      const req = new Request(input, init), url = new URL(req.url);
      if (url.origin !== 'https://api.venice.ai' || url.username || url.password || req.method !== 'GET') fail('verification');
      if (url.pathname === '/api/v1/attestation/report') url.pathname = '/api/v1/tee/attestation/near/4';
      else if (url.pathname.startsWith('/api/v1/signature/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/v1/signature/'.length));
        if (!id) fail('verification');
        url.pathname = '/api/v1/tee/signature';
        url.searchParams.set('model', alias);
        url.searchParams.set('request_id', id);
      } else fail('verification');
      const headers = new Headers(req.headers);
      headers.set('X-Venice-TEE-E2EE-Version', 'near-v4');
      const response = await fetchImpl(url, { method: 'GET', headers, redirect: 'error', signal });
      if (!response.ok) throw Object.assign(new Error('Upstream failed'), { safeCode: 'upstream', upstreamStatus: response.status });
      return new Response(await readBounded(response.body, MAX_BODY_BYTES, signal), { status: response.status, headers: response.headers });
    };
    enterStage('attest');
    const client = new sdk.AttestationClient({ apiKey, baseUrl: BASE_URL, fetch: scopedFetch });
    const cached = attestation === undefined ? undefined : validateAttestation(attestation);
    const fetched = cached ?? await withRateLimitRetry(() => client.fetchModelAttestations({ model: alias, signingAlgo }), signal, retryDelaysMs);
    enterStage('verify');
    if (!fetched.attestations?.length || !fetched.clientBinding) fail('verification');
    const verified = [];
    for (const attestation of fetched.attestations) {
      const result = await sdk.verifyModelAttestation({ attestation, clientBinding: fetched.clientBinding,
        policy: { acceptedTcbStatuses: ['UpToDate'], gpuEvidence: 'required' },
        verifiers: { tdxQuote: sdk.createTdxQuoteVerifier(), gpuEvidence: sdk.createGpuEvidenceVerifier() } });
      if (result.gpuEvidence !== 'verified' || typeof result.signingPublicKey !== 'string' || !result.signingPublicKey ||
          result.report?.modelName !== MODEL_ROUTES[alias]) fail('verification');
      verified.push(result);
    }
    enterStage('encrypt');
    const prepared = await sdk.prepareE2eeV4Request({ request: new Request(CHAT_URL, { method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, body, signal }),
      modelKey: { signingAlgo, publicKey: verified[0].signingPublicKey }, endpointPath: '/v1/chat/completions' });
    const requestBody = await readBounded(prepared.request.body, MAX_BODY_BYTES, signal);
    const outer = JSON.parse(requestBody.toString('utf8'));
    if (prepared.request.url !== CHAT_URL || prepared.request.method !== 'POST' ||
        Object.keys(outer).some(key => !['model', 'stream', 'encrypted_request'].includes(key)) ||
        outer.model !== MODEL_ROUTES[alias] || outer.stream !== payload.stream ||
        typeof outer.encrypted_request !== 'string' || !outer.encrypted_request) fail('verification');
    const headers = new Headers(prepared.request.headers);
    headers.set('X-Venice-TEE-E2EE-Version', 'near-v4');
    headers.set('X-Venice-Model-Id', alias);
    headers.set('Accept-Encoding', 'identity');
    for (const name of ['Client-Pub-Key', 'Model-Pub-Key', 'Signing-Algo']) {
      if (!headers.has(`X-${name}`)) fail('verification');
      headers.set(`X-Venice-TEE-${name}`, headers.get(`X-${name}`));
    }
    enterStage('inference');
    signal?.throwIfAborted();
    const response = await fetchImpl(CHAT_URL, { method: 'POST', headers, body: requestBody, redirect: 'error', signal });
    if (!response.ok) throw Object.assign(new Error('Upstream failed'), { safeCode: 'upstream', upstreamStatus: response.status });
    const responseBody = await readBounded(response.body, MAX_BODY_BYTES, signal);
    enterStage('decrypt');
    const decrypted = await prepared.decryptResponse(new Response(responseBody, { status: response.status, headers: response.headers }));
    const plaintext = await readBounded(decrypted.body, MAX_BODY_BYTES, signal);
    const completion = await inspectCompletion(plaintext, payload.stream);
    enterStage('receipt');
    const signature = await withRateLimitRetry(() => client.fetchCompletionSignature({ completionId: completion.id, signingAlgo }), signal, retryDelaysMs);
    enterStage('verify');
    if (signature.kind !== 'provider_tee') fail('verification');
    const candidates = sdk.findModelAttestationsForSignature({ attestations: verified, signature });
    if (!candidates?.length || candidates.some(candidate => !verified.includes(candidate))) fail('verification');
    for (const attestation of candidates) await sdk.verifyModelResponse({ requestBody, responseBody, signature, attestation });
    enterStage('response');
    signal?.throwIfAborted();
    if (!completion.actionable) fail('empty');
    // Evidence that verified here, so a later turn can skip the fetch and re-verify it locally.
    return { type: 'response', status: 200, contentType: payload.stream ? 'text/event-stream' : 'application/json',
      body: plaintext.toString('base64'), attestation: { attestations: fetched.attestations, clientBinding: fetched.clientBinding } };
  } catch (error) {
    // The SDK wraps HTTP failures in its own ApiError, which carries the status under failure.details.
    const upstreamStatus = upstreamStatusOf(error);
    const result = { type: 'error', code: signal?.aborted ? 'aborted' : stage === 'verify' ? 'verification' : ERROR_CODES.includes(error?.safeCode) ? error.safeCode :
      upstreamStatus !== undefined ? 'upstream' : (['attest', 'verify', 'encrypt', 'decrypt', 'receipt'].includes(stage) ? 'verification' : 'runtime'), stage };
    if (result.code === 'upstream') result.upstreamStatus = upstreamStatus;
    return result;
  }
}
