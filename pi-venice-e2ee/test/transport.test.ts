import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { createVerifiedFetch } from "../src/transport.ts";
import { ATTESTATION_TTL_MS, CHAT_URL, ERROR_CODES, STAGES, MAX_REQUEST_BYTES, MAX_BODY_BYTES, MAX_FRAME_BYTES, MAX_PROGRESS_FRAMES } from "../src/protocol.mjs";

const KEY = "synthetic-stdin-only-key";
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const responseFrame = (body: string | Buffer = 'data: {"content":"你好 🦄"}\n\ndata: [DONE]\n\n', contentType = "text/event-stream") => ({
  type: "response", status: 200, contentType, body: Buffer.from(body).toString("base64"),
});
class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  input = "";
  signals: string[] = [];
  constructor(onRequest: (child: FakeChild) => void) {
    super();
    this.stdin.on("data", (chunk) => {
      this.input += chunk.toString();
      if (this.input.endsWith("\n")) queueMicrotask(() => onRequest(this));
    });
  }
  kill(signal: string) { this.signals.push(signal); return true; }
  respond(frame: unknown = responseFrame(), code: number | null = 0) {
    this.stdout.once("end", () => this.emit("close", code));
    this.stdout.end(JSON.stringify(frame) + "\n");
  }
}
function harness(onRequest: (child: FakeChild) => void = (child) => child.respond(), onProgress?: (stage: string) => void) {
  const children: FakeChild[] = [], invocations: unknown[][] = [];
  const fakeSpawn = (...args: unknown[]) => {
    invocations.push(args);
    const child = new FakeChild(onRequest); children.push(child); return child;
  };
  return { fetch: createVerifiedFetch({ apiKey: KEY, node: process.execPath, onProgress }, fakeSpawn as unknown as typeof spawn), children, invocations };
}
const call = (fetch: typeof globalThis.fetch, body: unknown = { model: "synthetic-model", messages: [] }, init: RequestInit = {}) => fetch(CHAT_URL, {
  method: "POST", body: JSON.stringify(body), ...init,
});
async function errorResponse(response: Response, code?: string, stage?: string) {
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("x-venice-e2ee-verification"), null);
  const value = await response.json();
  assert.ok(ERROR_CODES.includes(value.error.code));
  assert.ok(STAGES.includes(value.error.stage));
  if (code) assert.equal(value.error.code, code);
  if (stage) assert.equal(value.error.stage, stage);
  assert.doesNotMatch(JSON.stringify(value), /429|503|timeout|EPIPE|rate.?limit|overload|synthetic-secret|synthetic-stdin-only-key/i);
  assert.equal(isRetryableAssistantError({
    stopReason: "error", errorMessage: `${response.status} ${JSON.stringify(value)}`,
  } as Parameters<typeof isRetryableAssistantError>[0]), false);
  return value;
}

test("createVerifiedFetch preserves native history, tools, unknown fields and verified SSE bytes", async () => {
  const payload = {
    model: "synthetic-model", stream: true,
    messages: [{ role: "system", content: "system" }, { role: "user", content: "你好" },
      { role: "assistant", content: null, reasoning_content: "native reasoning", tool_calls: [{ id: "synthetic-call", type: "function", function: { name: "read_file", arguments: '{"path":"example"}' } }] },
      { role: "tool", tool_call_id: "synthetic-call", content: "file content" }],
    tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
    tool_choice: "auto", parallel_tool_calls: false, stream_options: { include_usage: true }, metadata: { native: true },
  };
  const h = harness();
  const result = await call(h.fetch, payload, { headers: { authorization: "Bearer unused-placeholder" } });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("x-venice-e2ee-verification"), "provider_tee");
  assert.equal(await result.text(), 'data: {"content":"你好 🦄"}\n\ndata: [DONE]\n\n');
  assert.deepEqual(JSON.parse(h.children[0].input), { type: "request", payload, apiKey: KEY });
  assert.equal(h.children[0].input.split("\n").length, 2);
  assert.equal(h.children[0].stdin.writableEnded, true);
  assert.deepEqual(h.children[0].signals, []);
  assert.equal(h.invocations.length, 1);
});

test("createVerifiedFetch handles URL and Request inputs but rejects all other scopes before launch", async () => {
  const h = harness();
  for (const input of [CHAT_URL, new URL(CHAT_URL), new Request(CHAT_URL, { method: "POST", body: "{}" })]) {
    assert.equal((await h.fetch(input, { method: "POST", body: "{}" })).status, 200);
  }
  for (const url of ["https://example.invalid/chat/completions", CHAT_URL.replace("https:", "http:"), CHAT_URL + "?x=1", CHAT_URL + "/", CHAT_URL + "#fragment", CHAT_URL.replace("api.venice.ai", "api.venice.ai.example.invalid")]) {
    await errorResponse(await h.fetch(url, { method: "POST", body: "{}" }), "request", "request");
  }
  await errorResponse(await h.fetch(CHAT_URL), "request");
  await errorResponse(await h.fetch(CHAT_URL, { method: "PUT", body: "{}" }), "request");
  await errorResponse(await h.fetch("invalid URL"), "request");
  assert.equal(h.children.length, 3);
});

test("createVerifiedFetch bounds JSON bytes including streamed bodies and invalid UTF-8 before launch", async () => {
  const h = harness();
  for (const body of ["not json", '"' + "x".repeat(MAX_REQUEST_BYTES) + '"', new Uint8Array([0xff]), '"' + "é".repeat(MAX_REQUEST_BYTES / 2) + '"']) {
    await errorResponse(await h.fetch(CHAT_URL, { method: "POST", body }), "request", "request");
  }
  const body = new ReadableStream({ start(c) { c.enqueue(Buffer.alloc(MAX_REQUEST_BYTES + 1)); c.close(); } });
  await errorResponse(await h.fetch(CHAT_URL, { method: "POST", body, duplex: "half" } as RequestInit), "request");
  assert.equal(h.children.length, 0);
  assert.equal((await h.fetch(CHAT_URL, { method: "POST", body: '"' + "x".repeat(MAX_REQUEST_BYTES - 2) + '"' })).status, 200);
});

test("createVerifiedFetch preserves verified Unicode and binary native SSE and JSON bytes", async () => {
  for (const contentType of ["text/event-stream", "application/json"]) {
    const bytes = Buffer.concat([Buffer.from('data: {"content":"你好 🦄"}\n\n'), Buffer.from([0, 255, 128])]);
    const h = harness((child) => child.respond(responseFrame(bytes, contentType)));
    const result = await call(h.fetch);
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
    assert.equal(result.headers.get("content-type"), contentType);
  }
});

test("createVerifiedFetch puts keys only in private stdin, fixes worker path and ignores stderr", async () => {
  const names = ["VENICE_API_KEY", "NODE_OPTIONS", "NODE_DEBUG", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NODE_TLS_REJECT_UNAUTHORIZED", "SSL_CERT_FILE", "SSL_CERT_DIR"];
  const before = Object.fromEntries(names.map((key) => [key, process.env[key]]));
  try {
    for (const key of names) process.env[key] = "synthetic-environment-value";
    const h = harness();
    assert.equal((await call(h.fetch)).status, 200);
    const [node, args, options] = h.invocations[0] as [string, string[], { env: NodeJS.ProcessEnv; stdio: string[] }];
    assert.equal(node, process.execPath);
    assert.deepEqual(args, [fileURLToPath(new URL("../src/worker.mjs", import.meta.url))]);
    assert.deepEqual(options.stdio, ["pipe", "pipe", "ignore"]);
    assert.deepEqual(Object.keys(options.env).sort(), ["HOME", "PATH", "LANG", "LC_ALL", "TMPDIR", "SSL_CERT_FILE", "SSL_CERT_DIR"].filter((key) => process.env[key] !== undefined).sort());
    assert.equal(JSON.stringify(h.invocations).includes(KEY), false);
    for (const key of names.filter((key) => !key.startsWith("SSL_CERT_"))) assert.equal(options.env[key], undefined);
  } finally {
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test("createVerifiedFetch rejects invalid configuration and sanitized spawn failures without fallback", async () => {
  let spawns = 0;
  const throwingSpawn = (() => { spawns++; throw new Error("synthetic-secret EPIPE 503"); }) as unknown as typeof spawn;
  for (const apiKey of ["", "a b", "x".repeat(513), undefined]) {
    const fetch = createVerifiedFetch({ apiKey: apiKey as string }, throwingSpawn);
    await errorResponse(await call(fetch), "configuration", "runtime");
  }
  assert.equal(spawns, 0);
  await errorResponse(await call(createVerifiedFetch({ apiKey: KEY, node: "relative-node" }, throwingSpawn)), "runtime", "runtime");
  assert.equal(spawns, 0);
  await errorResponse(await call(createVerifiedFetch({ apiKey: KEY, node: process.execPath }, throwingSpawn)), "runtime", "runtime");
  assert.equal(spawns, 1);
});

test("createVerifiedFetch only reports known bounded progress stages, isolates callback failures", async () => {
  const seen: string[] = [];
  const h = harness((child) => {
    const raw = STAGES.map((stage) => JSON.stringify({ type: "progress", stage, message: "synthetic-secret 503 timeout" }) + "\n").join("") + JSON.stringify(responseFrame()) + "\n";
    for (let i = 0; i < raw.length; i += 7) child.stdout.write(Buffer.from(raw).subarray(i, i + 7));
    child.stdout.once("end", () => child.emit("close", 0)); child.stdout.end();
  }, (stage) => { seen.push(stage); throw new Error("synthetic-secret callback"); });
  assert.equal((await call(h.fetch)).status, 200);
  assert.deepEqual(seen, STAGES);
  for (const frames of [
    [{ type: "progress", stage: "synthetic-secret" }],
    [{ type: "progress", stage: { toString: "verify" } }],
    [{ type: "progress", stage: "verify", message: "x".repeat(1024) }],
    Array.from({ length: MAX_PROGRESS_FRAMES + 1 }, () => ({ type: "progress", stage: "verify" })),
  ]) {
    const bad = harness((child) => child.stdout.end(frames.map((value) => JSON.stringify(value) + "\n").join("") + JSON.stringify(responseFrame()) + "\n"));
    await errorResponse(await call(bad.fetch), "protocol", "response");
  }
  const max = harness((child) => {
    child.stdout.write(Array.from({ length: MAX_PROGRESS_FRAMES }, () => '{"type":"progress","stage":"verify"}\n').join(""));
    child.respond();
  });
  assert.equal((await call(max.fetch)).status, 200);
  const asyncCallback = harness((child) => {
    child.stdout.write('{"type":"progress","stage":"verify"}\n');
    child.respond();
  }, async () => { throw new Error("synthetic-secret async callback"); });
  assert.equal((await call(asyncCallback.fetch)).status, 200);
  await tick();
});

test("createVerifiedFetch never releases early progress or terminal bytes before EOF and successful close", async () => {
  let current!: FakeChild;
  const h = harness((child) => { current = child; });
  let released = false;
  const pending = call(h.fetch).then((value) => { released = true; return value; });
  await tick();
  current.stdout.write('{"type":"progress","stage":"verify"}\n');
  await tick(); assert.equal(released, false);
  current.stdout.write(JSON.stringify(responseFrame()) + "\n");
  current.emit("exit", 0);
  await tick(); assert.equal(released, false);
  current.stdout.end();
  await tick(); assert.equal(released, false);
  current.emit("close", 0);
  assert.equal((await pending).status, 200);

  const closeBeforeEnd = harness((child) => {
    child.stdout.write(JSON.stringify(responseFrame()) + "\n");
    child.emit("close", 0);
    setImmediate(() => child.stdout.end());
  });
  assert.equal((await call(closeBeforeEnd.fetch)).status, 200);
});

test("createVerifiedFetch rejects malformed frames, extra frames, false early success and invalid base64", async () => {
  const valid = responseFrame();
  const frames = ["", "not json\n", JSON.stringify(valid), JSON.stringify(valid) + "\n\n", JSON.stringify(valid) + "\n" + JSON.stringify(valid) + "\n", JSON.stringify(valid) + '\n{"type":"progress","stage":"verify"}\n',
    ...[null, [], {}, { ...valid, status: 201 }, { ...valid, status: 500 }, { ...valid, status: "200" }, { ...valid, contentType: "text/plain" },
      { ...valid, body: "%%%=" }, { ...valid, body: "YQ" }, { ...valid, body: "YR==" }, { ...valid, body: "Y Q==" }, { ...valid, body: 42 },
      { type: "error", code: "synthetic-secret", stage: "verify" }, { type: "error", code: "verification", stage: "synthetic-secret" }].map((frame) => JSON.stringify(frame) + "\n")];
  for (const raw of frames) {
    const h = harness((child) => { child.stdout.once("end", () => child.emit("close", 0)); child.stdout.end(raw); });
    await errorResponse(await call(h.fetch), "protocol", "response");
    assert.deepEqual(h.children[0].signals, ["SIGTERM"]);
    assert.equal(h.children.length, 1);
  }
  const badUtf8 = harness((child) => child.stdout.end(Buffer.from([0xff, 10])));
  await errorResponse(await call(badUtf8.fetch), "protocol");
});

test("createVerifiedFetch has fixed non-retryable errors and no numeric SDK or child detail leaks", async () => {
  for (const code of ERROR_CODES) {
    const h = harness((child) => child.respond({ type: "error", code, stage: "verify", upstreamStatus: 503, sdkCode: "EPIPE", message: "synthetic-secret timeout rate limit" }));
    const value = await errorResponse(await call(h.fetch), code, "verify");
    if (code === "empty") assert.equal(value.error.message, "Venice returned no answer or tool call.");
    if (code === "verification") assert.match(value.error.message, /verification failed/);
    if (code === "runtime") assert.equal(value.error.message, "Venice E2EE runtime unavailable. Node 24.22.1 or newer is required.");
    if (code === "upstream") assert.match(value.error.message, /upstream refused the request/);
    assert.equal(h.children.length, 1);
  }
});

test("createVerifiedFetch bounds terminal and aggregate stdout bytes", async () => {
  const huge = harness((child) => child.stdout.write(Buffer.alloc(MAX_FRAME_BYTES + 1, 120)));
  await errorResponse(await call(huge.fetch), "protocol");
  const oversized = harness((child) => child.respond(responseFrame(Buffer.alloc(MAX_BODY_BYTES + 1))));
  await errorResponse(await call(oversized.fetch), "protocol");
  const max = harness((child) => child.respond(responseFrame(Buffer.alloc(MAX_BODY_BYTES))));
  assert.equal((await call(max.fetch)).status, 200);
});

test("createVerifiedFetch rejects bad exit, missing terminal, premature close and pipe errors", async () => {
  for (const action of [
    (child: FakeChild) => child.respond(responseFrame(), 1),
    (child: FakeChild) => child.respond(responseFrame(), null),
    (child: FakeChild) => { child.stdout.once("end", () => child.emit("close", 0)); child.stdout.end(); },
    (child: FakeChild) => child.stdout.destroy(),
    (child: FakeChild) => child.emit("close", 0),
    (child: FakeChild) => { child.stdout.write(JSON.stringify(responseFrame()) + "\n"); child.emit("close", 1); },
    (child: FakeChild) => child.emit("error", new Error("synthetic-secret")),
    (child: FakeChild) => child.stdin.emit("error", new Error("synthetic-secret EPIPE")),
    (child: FakeChild) => child.stdout.emit("error", new Error("synthetic-secret")),
  ]) {
    const h = harness(action);
    await errorResponse(await call(h.fetch));
    assert.deepEqual(h.children[0].signals, ["SIGTERM"]);
  }
});

test("createVerifiedFetch aborts before launch, during body read and during worker verification", async () => {
  const pre = new AbortController(); pre.abort("synthetic-secret");
  const h = harness();
  await assert.rejects(call(h.fetch, {}, { signal: pre.signal }), { name: "AbortError" });
  assert.equal(h.children.length, 0);
  const controller = new AbortController(); let canceled = false;
  const body = new ReadableStream({ pull() {}, cancel() { canceled = true; } });
  const reading = h.fetch(CHAT_URL, { method: "POST", body, signal: controller.signal, duplex: "half" } as RequestInit);
  controller.abort("synthetic-secret");
  await assert.rejects(reading, { name: "AbortError" });
  assert.equal(canceled, true);
  assert.equal(h.children.length, 0);
  const active = harness(() => {}); const abort = new AbortController();
  const pending = call(active.fetch, {}, { signal: abort.signal });
  await tick();
  assert.equal(active.children[0].stdin.writableEnded, false);
  abort.abort("synthetic-secret");
  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual(active.children[0].signals, ["SIGTERM"]);
  assert.equal(active.children[0].stdin.destroyed, true);
  assert.equal(active.children[0].stdout.destroyed, true);
});

test("createVerifiedFetch handles abort during spawn without writing a request", async () => {
  const controller = new AbortController(); let child!: FakeChild;
  const fakeSpawn = (() => {
    child = new FakeChild(() => assert.fail("aborted request written")); controller.abort(); return child;
  }) as unknown as typeof spawn;
  const fetch = createVerifiedFetch({ apiKey: KEY, node: process.execPath }, fakeSpawn);
  await assert.rejects(call(fetch, {}, { signal: controller.signal }), { name: "AbortError" });
  assert.equal(child.input, "");
  assert.deepEqual(child.signals, ["SIGTERM"]);
});

test("createVerifiedFetch interoperates with a real local fixture child over private JSONL streams", async () => {
  const fixture = `let text = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => {
    text += chunk; if (!text.endsWith('\\n')) return;
    const frame = JSON.parse(text);
    if (frame.type !== 'request' || frame.apiKey !== ${JSON.stringify(KEY)} || frame.payload.messages[0].content !== '你好') process.exit(1);
    process.stderr.write('synthetic-secret stderr never surfaced');
    process.stdout.write(JSON.stringify({type:'progress',stage:'verify',message:'ignored'})+'\\n');
    process.stdout.write(JSON.stringify({type:'response',status:200,contentType:'application/json',body:Buffer.from(JSON.stringify({choices:[{message:{content:'你好',tool_calls:[{id:'synthetic-call'}]}}]})).toString('base64')})+'\\n');
    process.stdout.end();
  }); process.stdin.on('end', () => process.exit(0));`;
  const seen: string[] = [];
  const fixtureSpawn = ((_node: string, _args: string[], options: Parameters<typeof spawn>[2]) => spawn(process.execPath, ["-e", fixture], options)) as typeof spawn;
  const fetch = createVerifiedFetch({ apiKey: KEY, node: process.execPath, onProgress: (stage) => { seen.push(stage); } }, fixtureSpawn);
  const result = await call(fetch, { messages: [{ role: "user", content: "你好" }] });
  assert.equal(result.status, 200);
  assert.deepEqual(seen, ["verify"]);
  assert.deepEqual(await result.json(), { choices: [{ message: { content: "你好", tool_calls: [{ id: "synthetic-call" }] } }] });
});

test("createVerifiedFetch reuses fetched evidence and clears it after a failure", async () => {
  const evidence = { attestations: [{ slot: 1 }], clientBinding: { nonce: "synthetic-nonce" } };
  let fail = false;
  const h = harness((child) => fail
    ? child.respond({ type: "error", code: "upstream", stage: "attest" })
    : child.respond({ ...responseFrame(), attestation: evidence }));
  assert.equal((await call(h.fetch)).status, 200);
  assert.equal(Object.hasOwn(JSON.parse(h.children[0].input), "attestation"), false);
  assert.equal((await call(h.fetch)).status, 200);
  assert.deepEqual(JSON.parse(h.children[1].input).attestation, evidence);
  fail = true;
  await errorResponse(await call(h.fetch), "upstream", "attest");
  fail = false;
  assert.equal((await call(h.fetch)).status, 200);
  assert.equal(Object.hasOwn(JSON.parse(h.children[3].input), "attestation"), false);
});

test("createVerifiedFetch scopes evidence to its model and lifetime", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const evidence = { attestations: [{ slot: 1 }], clientBinding: { nonce: "synthetic-nonce" } };
  const h = harness((child) => child.respond({ ...responseFrame(), attestation: evidence }));
  await call(h.fetch, { model: "synthetic-model", messages: [] });
  await call(h.fetch, { model: "synthetic-other-model", messages: [] });
  assert.equal(Object.hasOwn(JSON.parse(h.children[1].input), "attestation"), false);
  await call(h.fetch, { model: "synthetic-other-model", messages: [] });
  assert.deepEqual(JSON.parse(h.children[2].input).attestation, evidence);
  t.mock.timers.setTime(Date.now() + ATTESTATION_TTL_MS + 1);
  await call(h.fetch, { model: "synthetic-other-model", messages: [] });
  assert.equal(Object.hasOwn(JSON.parse(h.children[3].input), "attestation"), false);
});
