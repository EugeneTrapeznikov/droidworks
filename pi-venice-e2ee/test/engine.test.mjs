import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { RETRY_DELAYS_MS, execute, readBounded, validatePayload } from '../src/engine.mjs';
import { readRequestFrame } from '../src/worker.mjs';
import { BASE_URL, CHAT_URL, MAX_ATTESTATION_BYTES, MAX_REQUEST_BYTES, MAX_REQUEST_FRAME_BYTES, MODEL_ROUTES, STAGES, MAX_PROGRESS_FRAMES, supportsNode } from '../src/protocol.mjs';

const alias = Object.keys(MODEL_ROUTES)[0], secret = 'SYNTHETIC_TEST_VALUE';
const payload = (stream = false) => ({ model: alias, stream, messages: [
  { role: 'system', content: secret }, { role: 'assistant', content: null, tool_calls: [{ id: 'old', type: 'function', function: { name: 'read', arguments: '{"path":"sample.txt"}' } }] },
  { role: 'tool', tool_call_id: 'old', content: 'prior result' }, { role: 'user', content: [{ type: 'text', text: 'next' }] }],
  tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }], tool_choice: 'auto', temperature: 0.3,
  stream_options: { include_usage: true }, venice_parameters: { custom: true } });
const completion = { id: 'completion-1', choices: [{ message: { content: 'verified output' }, finish_reason: 'stop' }] };
const jsonBytes = Buffer.from(`  ${JSON.stringify(completion)} \n`);
const sseBytes = Buffer.from(': keepalive\r\n\r\ndata: {"id":"completion-1","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read","arguments":"{"}}]},"finish_reason":null}]}\r\n\r\ndata: {"id":"completion-1","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"}"}}]},"finish_reason":"tool_calls"}]}\r\n\r\ndata: {"id":"completion-1","choices":[],"usage":{"total_tokens":3}}\r\n\r\ndata: [DONE]\r\n\r\n');

function fixture(options = {}) {
  const calls = [], posts = [], stages = [], verified = [], rawReports = [{ slot: 1 }, { slot: 2 }];
  const binding = { nonce: 'sdk-nonce' }, encryptedResponse = Buffer.from(' EXACT ENCRYPTED RESPONSE\n');
  let encryptedRequest;
  const sdk = {
    AttestationClient: class {
      constructor(config) { this.config = config; assert.equal(config.baseUrl, BASE_URL); }
      async fetchModelAttestations(args) {
        calls.push('fetchAttestation'); assert.deepEqual(args, { model: alias, signingAlgo: 'ed25519' });
        if (options.throttle?.[0] === 'attestation' && options.throttle[1]-- > 0) throw sdkFailure(options.throttle[2]);
        if (options.badMetadata) await this.config.fetch(options.badMetadata, { headers: { Authorization: `Bearer ${secret}` } });
        await this.config.fetch(`${BASE_URL}/attestation/report?model=${alias}&signing_algo=ed25519&nonce=abc`, { headers: { Authorization: `Bearer ${secret}` } });
        return { attestations: options.noReports ? [] : rawReports, clientBinding: options.noBinding ? undefined : binding };
      }
      async fetchCompletionSignature(args) {
        calls.push('signature'); assert.deepEqual(args, { completionId: 'completion-1', signingAlgo: 'ed25519' });
        if (options.throttle?.[0] === 'signature' && options.throttle[1]-- > 0) throw sdkFailure(options.throttle[2]);
        await this.config.fetch(`${BASE_URL}/signature/completion-1?signing_algo=ed25519`, { headers: { Authorization: `Bearer ${secret}` } });
        if (options.noReceipt) throw new Error(secret);
        return { kind: options.kind ?? 'provider_tee', signer: 'attested' };
      }
    },
    createTdxQuoteVerifier: () => 'tdx-default', createGpuEvidenceVerifier: () => 'gpu-default',
    async verifyModelAttestation(args) {
      calls.push('verifyAttestation'); assert.equal(args.clientBinding, binding); assert.ok(rawReports.includes(args.attestation));
      assert.deepEqual(args.policy, { acceptedTcbStatuses: ['UpToDate'], gpuEvidence: 'required' });
      assert.deepEqual(args.verifiers, { tdxQuote: 'tdx-default', gpuEvidence: 'gpu-default' });
      if (options.badAttestation || (options.badLastAttestation && args.attestation === rawReports.at(-1))) throw new Error(secret);
      const value = { gpuEvidence: options.gpu ?? 'verified', signingPublicKey: options.key ?? 'model-key', report: { modelName: options.model ?? MODEL_ROUTES[alias] } };
      verified.push(value); return value;
    },
    async prepareE2eeV4Request(args) {
      calls.push('prepare'); assert.equal(verified.length, 2);
      assert.deepEqual(args.modelKey, { signingAlgo: 'ed25519', publicKey: 'model-key' });
      assert.deepEqual(Object.keys(args).sort(), ['endpointPath', 'modelKey', 'request']);
      assert.equal(args.endpointPath, '/v1/chat/completions');
      assert.deepEqual(await args.request.json(), { ...payload(options.stream), model: MODEL_ROUTES[alias] });
      encryptedRequest = Buffer.from(JSON.stringify({ model: MODEL_ROUTES[alias], stream: !!options.stream, encrypted_request: 'SDK-CIPHERTEXT', ...options.outer }));
      return { request: new Request(CHAT_URL, { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json',
        'X-Client-Pub-Key': 'client-key', 'X-Model-Pub-Key': 'model-key', 'X-Signing-Algo': 'ed25519', 'Sdk-Keep': 'retained' }, body: encryptedRequest }),
      async decryptResponse(response) {
        calls.push('decrypt'); assert.deepEqual(Buffer.from(await response.arrayBuffer()), encryptedResponse);
        if (options.decryptError) throw new Error(secret);
        return new Response(options.plaintext ?? (options.stream ? sseBytes : jsonBytes));
      } };
    },
    findModelAttestationsForSignature(args) {
      calls.push('candidates'); assert.equal(args.attestations[0], verified[0]);
      return options.candidates === 'none' ? [] : options.candidates === 'foreign' ? [{ ...verified[0] }] : verified;
    },
    async verifyModelResponse(args) {
      calls.push('receipt'); assert.ok(verified.includes(args.attestation));
      assert.deepEqual(Buffer.from(args.requestBody), encryptedRequest); assert.deepEqual(Buffer.from(args.responseBody), encryptedResponse);
      if (options.badReceipt || (options.badLastReceipt && args.attestation === verified.at(-1))) throw Object.assign(new Error(secret), { code: secret });
    },
  };
  const fetch = async (input, init) => {
    const url = new URL(input); calls.push(url.pathname);
    assert.equal(url.origin, 'https://api.venice.ai'); assert.equal(init.redirect, 'error');
    assert.equal(init.headers.get('X-Venice-TEE-E2EE-Version'), 'near-v4');
    assert.equal(init.headers.get('Authorization'), `Bearer ${secret}`);
    if (options.signal) assert.equal(init.signal, options.signal);
    if (options.fetchError) throw new Error(secret);
    if (init.method === 'POST') {
      posts.push(init); assert.equal(url.href, CHAT_URL); assert.equal(verified.length, 2);
      assert.deepEqual(Buffer.from(init.body), encryptedRequest);
      assert.equal(init.headers.get('X-Venice-Model-Id'), alias);
      assert.equal(init.headers.get('Accept-Encoding'), 'identity'); assert.equal(init.headers.get('Sdk-Keep'), 'retained');
      for (const name of ['Client-Pub-Key', 'Model-Pub-Key', 'Signing-Algo']) assert.equal(init.headers.get(`X-${name}`), init.headers.get(`X-Venice-TEE-${name}`));
      assert.equal(Buffer.from(init.body).includes(Buffer.from(secret)), false);
      assert.equal(Buffer.from(init.body).includes(Buffer.from('tool_choice')), false);
      return new Response(encryptedResponse, { status: options.status ?? 200 });
    }
    if (url.pathname.endsWith('/near/4')) {
      assert.equal(url.searchParams.get('nonce'), 'abc'); assert.equal(url.searchParams.get('model'), alias);
    } else {
      assert.equal(url.pathname, '/api/v1/tee/signature'); assert.equal(url.searchParams.get('request_id'), 'completion-1'); assert.equal(url.searchParams.get('model'), alias);
    }
    assert.equal(url.searchParams.get('signing_algo'), 'ed25519');
    return new Response('{}');
  };
  return { sdk, fetch, apiKey: secret, signal: options.signal, calls, posts, stages, rawReports, binding, onProgress(stage) {
    assert.equal(arguments.length, 1); assert.ok(STAGES.includes(stage));
    stages.push(stage); calls.push(`stage:${stage}`);
  } };
}

for (const stream of [false, true]) test(`engine preserves exact native ${stream ? 'SSE' : 'JSON'} after all receipts`, async () => {
  const f = fixture({ stream }); const result = await execute(payload(stream), f);
  assert.equal(result.type, 'response'); assert.equal(result.status, 200);
  assert.equal(result.contentType, stream ? 'text/event-stream' : 'application/json');
  assert.deepEqual(Buffer.from(result.body, 'base64'), stream ? sseBytes : jsonBytes);
  assert.equal(f.calls.filter(call => call === 'receipt').length, 2);
  assert.ok(f.calls.indexOf('prepare') > f.calls.lastIndexOf('verifyAttestation'));
  assert.ok(f.calls.indexOf('signature') > f.calls.indexOf('decrypt'));
});

for (const [name, options, code, postCount] of [
  ['missing nonce binding', { noBinding: true }, 'verification', 0],
  ['last report rejection', { badLastAttestation: true }, 'verification', 0],
  ['missing reports', { noReports: true }, 'verification', 0], ['attestation rejection', { badAttestation: true }, 'verification', 0],
  ['noncanonical report', { model: 'other' }, 'verification', 0], ['GPU absent', { gpu: 'missing' }, 'verification', 0],
  ['key absent', { key: '' }, 'verification', 0], ['plaintext outer field', { outer: { messages: [] } }, 'verification', 0],
  ['outer model mismatch', { outer: { model: alias } }, 'verification', 0], ['outer stream mismatch', { outer: { stream: true } }, 'verification', 0],
  ['no receipt', { noReceipt: true }, 'verification', 1], ['gateway receipt', { kind: 'gateway' }, 'verification', 1],
  ['wrong signer', { candidates: 'none' }, 'verification', 1], ['foreign candidate', { candidates: 'foreign' }, 'verification', 1],
  ['exact byte binding rejected', { badReceipt: true }, 'verification', 1], ['last matched receipt rejected', { badLastReceipt: true }, 'verification', 1],
  ['JSON null finish reason', { plaintext: JSON.stringify({ ...completion, choices: [{ ...completion.choices[0], finish_reason: null }] }) }, 'verification', 1],
  ['JSON missing finish reason', { plaintext: JSON.stringify({ ...completion, choices: [{ message: completion.choices[0].message }] }) }, 'verification', 1],
  ['JSON empty finish reason', { plaintext: JSON.stringify({ ...completion, choices: [{ ...completion.choices[0], finish_reason: '' }] }) }, 'verification', 1],
  ['JSON whitespace finish reason', { plaintext: JSON.stringify({ ...completion, choices: [{ ...completion.choices[0], finish_reason: ' ' }] }) }, 'verification', 1],
  ['truncated decrypted JSON', { plaintext: '{' }, 'verification', 1],
  ['SDK decrypt error', { decryptError: true }, 'verification', 1], ['upstream 503', { status: 503 }, 'upstream', 1],
  ['network secret exception', { fetchError: true }, 'verification', 0],
  ['empty answer', { plaintext: JSON.stringify({ ...completion, choices: [{ message: { content: ' ', tool_calls: [{ function: { name: '' } }] }, finish_reason: 'stop' }] }) }, 'empty', 1],
  ['ignored JSON secondary choice', { plaintext: JSON.stringify({ ...completion, choices: [{ message: { content: '' }, finish_reason: 'stop' }, { message: { content: 'ignored' }, finish_reason: 'stop' }] }) }, 'empty', 1],
  ['ignored SSE secondary choice', { stream: true, plaintext: 'data: {"id":"completion-1","choices":[{"delta":{},"finish_reason":"stop"},{"delta":{"content":"ignored"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n' }, 'empty', 1],
  ['truncated SSE', { stream: true, plaintext: sseBytes.subarray(0, sseBytes.length - 20) }, 'verification', 1],
  ['invalid SSE JSON', { stream: true, plaintext: 'data: {\n\ndata: [DONE]\n\n' }, 'verification', 1],
]) test(`engine rejects ${name} without plaintext or exception disclosure`, async () => {
  const f = fixture(options), result = await execute(payload(!!options.stream), f);
  assert.equal(result.type, 'error'); assert.equal(result.code, code); assert.equal(f.posts.length, postCount);
  assert.equal(JSON.stringify(result).includes(secret), false); assert.equal(Object.hasOwn(result, 'body'), false);
  if (options.status) assert.equal(result.upstreamStatus, options.status);
});

for (const [label, stage] of [['attestation', 'attest'], ['signature', 'receipt']]) for (const status of [429, 503]) test(`engine reports SDK-surfaced ${label} HTTP ${status} as upstream, not verification`, async () => {
  const f = fixture();
  const sdk = { ...f.sdk, AttestationClient: class extends f.sdk.AttestationClient {
    async fetchModelAttestations(args) { if (stage === 'attest') throw sdkFailure(status); return super.fetchModelAttestations(args); }
    async fetchCompletionSignature(args) { if (stage === 'receipt') throw sdkFailure(status); return super.fetchCompletionSignature(args); }
  } };
  const result = await execute(payload(), { ...f, sdk, retryDelaysMs: [1, 1, 1, 1] });
  assert.deepEqual(result, { type: 'error', code: 'upstream', stage, upstreamStatus: status });
});

for (const [label, stage, successes] of [['attestation', 'attest', 2], ['signature', 'receipt', 2], ['attestation', 'attest', 1], ['signature', 'receipt', 1]]) test(`engine retries a throttled ${label} call and still verifies (${successes} retries)`, async () => {
  const f = fixture({ throttle: [label, successes, 429] });
  const result = await execute(payload(), { ...f, retryDelaysMs: [1, 1, 1, 1] });
  assert.equal(result.type, 'response');
  assert.equal(f.calls.filter((c) => c === (label === 'attestation' ? 'fetchAttestation' : 'signature')).length, successes + 1);
});

for (const [label, stage] of [['attestation', 'attest'], ['signature', 'receipt']]) test(`engine exhausts bounded ${label} retries and reports upstream`, async () => {
  const f = fixture({ throttle: [label, 99, 429] });
  assert.deepEqual(await execute(payload(), { ...f, retryDelaysMs: [1, 1, 1, 1] }), { type: 'error', code: 'upstream', stage, upstreamStatus: 429 });
  assert.equal(f.calls.filter((c) => c === (label === 'attestation' ? 'fetchAttestation' : 'signature')).length, 5); // four retries
});

test('default retry budget outlasts the measured attestation recovery window', () => {
  // Live measurement: ~6-7 fetches per rolling ~60 s window, recovering ~50 s after it empties.
  assert.equal(RETRY_DELAYS_MS.length, 4);
  assert.ok(RETRY_DELAYS_MS.reduce((total, ms) => total + ms, 0) >= 60_000);
});

test('engine reuses provided evidence without fetching and still verifies every candidate', async () => {
  const f = fixture();
  const result = await execute(payload(), { ...f, attestation: { attestations: f.rawReports, clientBinding: f.binding } });
  assert.equal(result.type, 'response');
  assert.equal(f.calls.includes('fetchAttestation'), false);
  assert.equal(f.calls.filter((call) => call === 'verifyAttestation').length, 2);
  assert.deepEqual(result.attestation, { attestations: [{ slot: 1 }, { slot: 2 }], clientBinding: { nonce: 'sdk-nonce' } });
});

for (const [name, attestation] of [
  ['no candidates', { attestations: [], clientBinding: { nonce: 'n' } }],
  ['no binding', { attestations: [{ slot: 1 }], clientBinding: undefined }],
  ['non-object candidate', { attestations: ['report'], clientBinding: { nonce: 'n' } }],
  ['oversized', { attestations: [{ slot: 'x'.repeat(MAX_ATTESTATION_BYTES) }], clientBinding: { nonce: 'n' } }],
]) test(`engine refuses reused evidence with ${name} before inference`, async () => {
  const f = fixture();
  const result = await execute(payload(), { ...f, attestation });
  assert.deepEqual(result, { type: 'error', code: 'request', stage: 'attest' });
  assert.equal(f.posts.length, 0);
  assert.equal(f.calls.includes('fetchAttestation'), false);
});

test('engine never retries billable inference on HTTP 429', async () => {
  const f = fixture({ status: 429 });
  const result = await execute(payload(), f);
  assert.deepEqual(result, { type: 'error', code: 'upstream', stage: 'inference', upstreamStatus: 429 });
  assert.equal(f.posts.length, 1);
});

function sdkFailure(status) {
  return Object.assign(new Error(secret), { failure: { code: 'api.http_status', details: { resource: 'venice', status } } });
}

for (const destination of ['http://api.venice.ai/api/v1/attestation/report', 'https://untrusted.example/api/v1/attestation/report', `${BASE_URL}/unknown`]) test(`engine metadata refuses ${destination}`, async () => {
  const f = fixture({ badMetadata: destination }); assert.equal((await execute(payload(), f)).code, 'verification'); assert.equal(f.posts.length, 0);
});

test('engine forwards abort signal, aborts active fetch, and refuses pre-aborted requests', async () => {
  const controller = new AbortController(), f = fixture({ signal: controller.signal });
  assert.equal((await execute(payload(), f)).type, 'response');
  const pending = execute(payload(), { ...f, fetch: (_input, init) => new Promise((_, reject) => {
    assert.equal(init.signal, controller.signal);
    init.signal.addEventListener('abort', () => reject(new Error(secret)), { once: true });
    controller.abort();
  }) });
  assert.equal((await pending).code, 'aborted');
  assert.equal((await execute(payload(), f)).code, 'aborted');
});

test('engine malformed native SSE never logs decrypted data', async () => {
  const messages = [], originalError = console.error;
  console.error = (...args) => messages.push(args);
  try {
    const f = fixture({ stream: true, plaintext: `data: {"private":"${secret}"\n\ndata: [DONE]\n\n` });
    assert.equal((await execute(payload(true), f)).code, 'verification');
    assert.deepEqual(messages, []);
  } finally { console.error = originalError; }
});

test('engine rejects unsupported raw payloads before SDK use', async () => {
  for (const value of [null, { ...payload(), model: 'toString' }, { ...payload(), model: 'unknown' }, { ...payload(), stream: undefined },
    { ...payload(), messages: [{ role: 'user', content: [{ type: 'image_url', image_url: 'sample' }] }] },
    { ...payload(), messages: [{ role: 'user', content: 'x'.repeat(MAX_REQUEST_BYTES) }] }]) {
    assert.equal((await execute(value, { apiKey: secret })).code, 'request');
  }
  assert.equal((await execute(payload(), {})).code, 'configuration');
  assert.doesNotThrow(() => validatePayload(payload()));
});

test('engine maps each public model alias to its canonical SDK route without changing native fields', () => {
  for (const [model, canonical] of Object.entries(MODEL_ROUTES)) {
    const native = { ...payload(), model };
    assert.deepEqual(JSON.parse(validatePayload(native)), { ...native, model: canonical });
    assert.equal(native.model, model);
  }
});

test('engine bounded response reader cancels oversized bodies and pending reads on abort', async () => {
  let cancelled = false;
  await assert.rejects(readBounded(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(5)); }, cancel() { cancelled = true; } }), 4));
  assert.equal(cancelled, true);
  const controller = new AbortController();
  const pending = readBounded(new ReadableStream({}), 4, controller.signal); controller.abort(); await assert.rejects(pending);
});

const packet = (nativePayload = payload(), apiKey = secret) => ({ type: 'request', payload: nativePayload, apiKey });
const workerUrl = new URL('../src/worker.mjs', import.meta.url);
const frames = (stdout) => stdout.trim().split('\n').map(line => JSON.parse(line));
function assertProgressOnly(values) {
  assert.ok(values.length <= MAX_PROGRESS_FRAMES);
  for (const value of values) {
    assert.deepEqual(Object.keys(value).sort(), ['stage', 'type']);
    assert.equal(value.type, 'progress'); assert.ok(STAGES.includes(value.stage));
  }
}

for (const stream of [false, true]) test(`engine progress is phase-only before verified ${stream ? 'SSE' : 'JSON'} bytes`, async () => {
  const f = fixture({ stream });
  const result = await execute(payload(stream), f);
  assert.equal(result.type, 'response');
  assert.deepEqual(f.stages, ['request', 'attest', 'verify', 'encrypt', 'inference', 'decrypt', 'receipt', 'verify', 'response']);
  assert.ok(f.calls.indexOf('stage:verify') < f.calls.indexOf('verifyAttestation'));
  assert.ok(f.calls.lastIndexOf('stage:verify') < f.calls.indexOf('receipt'));
  assert.ok(f.calls.lastIndexOf('receipt') < f.calls.indexOf('stage:response'));
  assert.equal(f.stages.some(stage => stage.includes(secret)), false);
});

test('engine reports all SDK verifier exceptions as verification without upstream metadata', async () => {
  for (const method of ['verifyModelAttestation', 'verifyModelResponse']) {
    const f = fixture();
    f.sdk[method] = async () => { throw Object.assign(new Error(secret), { safeCode: 'upstream', upstreamStatus: 503 }); };
    assert.deepEqual(await execute(payload(), f), { type: 'error', code: 'verification', stage: 'verify' });
    assert.equal(f.stages.at(-1), 'verify');
  }
});

test('engine requires visible ASCII credentials of at most 512 bytes before SDK use', async () => {
  for (const apiKey of [undefined, null, '', ' ', 'sample key', '\tkey', 'key\n', 'key\r', '\u0000', '\u007f', '\u00e9', 'x'.repeat(513)]) {
    const f = fixture();
    assert.deepEqual(await execute(payload(), { ...f, apiKey }), { type: 'error', code: 'configuration', stage: 'request' });
    assert.deepEqual(f.calls, ['stage:request']);
  }
});

test('worker reads exactly one bounded credential-bearing packet across chunks', async () => {
  const valid = new PassThrough(), parsed = readRequestFrame(valid), line = JSON.stringify(packet()) + '\n';
  valid.write(line.slice(0, 11)); valid.write(line.slice(11));
  assert.deepEqual(await parsed, packet()); valid.destroy();
  for (const bytes of ['{', '{}\n', '{"type":"request"}\n', `${line}${line}`, `${line} `,
    JSON.stringify({ type: 'request', payload: payload() }) + '\n',
    JSON.stringify({ ...packet(), unexpected: true }) + '\n',
    JSON.stringify({ ...packet(), type: 'other' }) + '\n',
    'x'.repeat(MAX_REQUEST_FRAME_BYTES + 1),
    Buffer.concat([Buffer.from('{"type":"request","apiKey":"'), Buffer.from([0xff]), Buffer.from('"}\n')])]) {
    const input = new PassThrough(), result = readRequestFrame(input);
    input.end(bytes); await assert.rejects(result, { message: 'Invalid worker input' }); input.destroy();
  }
});

test('worker refuses invalid credentials without echoing values', async () => {
  for (const apiKey of [null, '', ' ', 'sample key', '\tkey', 'key\n', 'key\r', '\u0000', '\u007f', '\u00e9', 'x'.repeat(513)]) {
    const input = new PassThrough(), result = readRequestFrame(input);
    input.end(JSON.stringify(packet(payload(), apiKey)) + '\n');
    await assert.rejects(result, { message: 'Invalid worker input' }); input.destroy();
  }
  const input = new PassThrough(), result = readRequestFrame(input), value = packet(payload(), '~'.repeat(512));
  input.write(JSON.stringify(value) + '\n'); assert.deepEqual(await result, value); input.destroy();
});

test('worker 10 MiB payload boundary reserves separate credential and packet metadata space', async () => {
  const raw = payload(); raw.messages = [{ role: 'user', content: '' }];
  raw.messages[0].content = 'x'.repeat(MAX_REQUEST_BYTES - Buffer.byteLength(JSON.stringify(raw)));
  assert.equal(Buffer.byteLength(JSON.stringify(raw)), MAX_REQUEST_BYTES);
  assert.doesNotThrow(() => validatePayload(raw));
  const input = new PassThrough(), result = readRequestFrame(input), value = packet(raw, 'x'.repeat(512));
  const line = JSON.stringify(value) + '\n';
  assert.ok(Buffer.byteLength(line) <= MAX_REQUEST_FRAME_BYTES);
  input.write(line); assert.deepEqual(await result, value); input.destroy();
  raw.messages[0].content += 'x'; assert.throws(() => validatePayload(raw));
  const oversized = new PassThrough(), rejected = readRequestFrame(oversized);
  oversized.write(JSON.stringify(packet(raw)) + '\n'); await assert.rejects(rejected); oversized.destroy();
});

test('worker Node minimum includes patch-level floor', () => {
  for (const version of ['24.22.1', 'v24.22.2', '25.0.0', '26.4.0']) assert.equal(supportsNode(version), true);
  for (const version of ['24.22.0', '24.21.99', '22.99.99', 'bad', '24.22']) assert.equal(supportsNode(version), false);
});

function startWorker(sdkSource) {
  const hook = `import { registerHooks } from 'node:module'; registerHooks({ resolve(specifier, context, next) {
    if (specifier === '@nearai/inference-sdk/node') return { url: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(sdkSource)}`)}, shortCircuit: true };
    return next(specifier, context);
  } });`;
  const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, workerUrl.pathname], { stdio: ['pipe', 'pipe', 'pipe'], env: {} });
  const output = { stdout: '', stderr: '' };
  child.stdout.on('data', chunk => { output.stdout += chunk; });
  child.stderr.on('data', chunk => { output.stderr += chunk; });
  const closed = new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal })));
  return { child, output, closed };
}

for (const event of ['EOF', 'extra line', 'SIGTERM']) test(`worker ${event} terminates in-flight SDK work without content or credentials`, {
  timeout: 5000, skip: !supportsNode(process.versions.node),
}, async () => {
  // The module hook is test-only; the shipped worker has no SDK injection option.
  const run = startWorker('process.stderr.write("sdk-pending\\n"); await new Promise(() => {});');
  run.child.stderr.on('data', () => {
    if (!run.output.stderr.includes('sdk-pending\n')) return;
    if (event === 'EOF') run.child.stdin.end();
    else if (event === 'extra line') run.child.stdin.write('{}\n');
    else run.child.kill('SIGTERM');
  });
  run.child.stdin.write(JSON.stringify(packet()) + '\n');
  try {
    assert.deepEqual(await run.closed, { code: null, signal: 'SIGTERM' });
    assert.equal(run.output.stderr, 'sdk-pending\n');
    assertProgressOnly(frames(run.output.stdout));
    assert.equal(run.output.stdout.includes(secret), false);
  } finally { run.child.kill('SIGKILL'); }
});

for (const input of ['{}\n', '{', JSON.stringify({ type: 'request', payload: payload() }) + '\n']) test(`worker rejects invalid packet or EOF (${input.length} bytes) before SDK import`, { timeout: 5000 }, async () => {
  const run = startWorker('throw new Error("SDK must not load");');
  run.child.stdin.end(input);
  try {
    assert.deepEqual(await run.closed, { code: 0, signal: null }); assert.equal(run.output.stderr, '');
    const values = frames(run.output.stdout), terminal = values.pop(); assertProgressOnly(values);
    assert.deepEqual(terminal, supportsNode(process.versions.node)
      ? { type: 'error', code: 'protocol', stage: 'request' }
      : { type: 'error', code: 'runtime', stage: 'runtime' });
    assert.equal(run.output.stdout.includes(secret), false);
  } finally { run.child.kill('SIGKILL'); }
});

test('worker unsupported Node runtime refuses even a valid packet before SDK import', {
  timeout: 5000, skip: supportsNode(process.versions.node),
}, async () => {
  const run = startWorker('throw new Error("SDK must not load");');
  run.child.stdin.write(JSON.stringify(packet()) + '\n');
  try {
    assert.deepEqual(await run.closed, { code: 0, signal: null }); assert.equal(run.output.stderr, '');
    const values = frames(run.output.stdout), terminal = values.pop(); assertProgressOnly(values);
    assert.deepEqual(terminal, { type: 'error', code: 'runtime', stage: 'runtime' });
  } finally { run.child.kill('SIGKILL'); }
});

function workerSdkSource({ stream = false, rejectReceipt = false } = {}) {
  return `
    import { setTimeout as delay } from 'node:timers/promises';
    const reports = [{ slot: 1 }, { slot: 2 }];
    const encrypted = 'SYNTHETIC_CIPHERTEXT';
    globalThis.fetch = async () => new Response(encrypted);
    export class AttestationClient {
      async fetchModelAttestations() { return { attestations: reports, clientBinding: { nonce: 'synthetic-nonce' } }; }
      async fetchCompletionSignature() { return { kind: 'provider_tee' }; }
    }
    export const createTdxQuoteVerifier = () => 'tdx-default';
    export const createGpuEvidenceVerifier = () => 'gpu-default';
    export async function verifyModelAttestation() {
      return { gpuEvidence: 'verified', signingPublicKey: 'model-key', report: { modelName: ${JSON.stringify(MODEL_ROUTES[alias])} } };
    }
    export async function prepareE2eeV4Request({ request }) {
      const native = await request.json();
      return { request: new Request(${JSON.stringify(CHAT_URL)}, { method: 'POST', headers: {
        Authorization: request.headers.get('Authorization'), 'X-Client-Pub-Key': 'client-key',
        'X-Model-Pub-Key': 'model-key', 'X-Signing-Algo': 'ed25519'
      }, body: JSON.stringify({ model: native.model, stream: native.stream, encrypted_request: encrypted }) }),
      async decryptResponse() { return new Response(Buffer.from(${JSON.stringify((stream ? sseBytes : jsonBytes).toString('base64'))}, 'base64')); } };
    }
    export function findModelAttestationsForSignature({ attestations }) { return attestations; }
    export async function verifyModelResponse() {
      process.stderr.write('receipt-pending\\n'); await delay(25);
      ${rejectReceipt ? `throw new Error(${JSON.stringify(secret)});` : ''}
    }
  `;
}

for (const [name, options] of [['JSON', {}], ['SSE', { stream: true }], ['invalid receipt', { rejectReceipt: true }]]) {
  test(`worker emits only enum progress before ${name} verification and one terminal frame`, {
    timeout: 5000, skip: !supportsNode(process.versions.node),
  }, async () => {
    const run = startWorker(workerSdkSource(options));
    let pendingCount = 0;
    run.child.stderr.on('data', chunk => {
      pendingCount += chunk.toString().split('receipt-pending\n').length - 1;
      assertProgressOnly(frames(run.output.stdout));
      assert.equal(run.output.stdout.includes(secret), false);
      assert.equal(run.output.stdout.includes('verified output'), false);
    });
    run.child.stdin.write(JSON.stringify(packet(payload(!!options.stream))) + '\n');
    try {
      assert.deepEqual(await run.closed, { code: 0, signal: null });
      const values = frames(run.output.stdout), terminal = values.pop(); assertProgressOnly(values);
      assert.equal(run.output.stdout.includes(secret), false);
      assert.equal(pendingCount, options.rejectReceipt ? 1 : 2);
      assert.equal(run.output.stderr, 'receipt-pending\n'.repeat(pendingCount));
      if (options.rejectReceipt) assert.deepEqual(terminal, { type: 'error', code: 'verification', stage: 'verify' });
      else {
        assert.deepEqual(terminal, { type: 'response', status: 200, contentType: options.stream ? 'text/event-stream' : 'application/json',
          body: (options.stream ? sseBytes : jsonBytes).toString('base64'),
          // Evidence for the next turn to reuse; it is re-verified, never trusted as pre-verified.
          attestation: { attestations: [{ slot: 1 }, { slot: 2 }], clientBinding: { nonce: 'synthetic-nonce' } } });
      }
    } finally { run.child.kill('SIGKILL'); }
  });
}

test('worker closed output pipe terminates silently without raw stream errors', { timeout: 5000 }, async () => {
  const run = startWorker('throw new Error("SDK must not load");');
  run.child.stdout.destroy();
  try {
    assert.deepEqual(await run.closed, { code: null, signal: 'SIGTERM' });
    assert.equal(run.output.stderr, '');
  } finally { run.child.kill('SIGKILL'); }
});
