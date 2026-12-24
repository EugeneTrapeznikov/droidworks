import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createModels, InMemoryCredentialStore, createAssistantMessageEventStream, normalizeContext } from "@earendil-works/pi-ai";
import type { ApiKeyCredential, AssistantMessage, AuthContext, AuthPrompt, Provider, ProviderStreams, RefreshModelsContext, StreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import registerVenice, { assertHostCompatibility, createVeniceProvider } from "../src/index.ts";
import { createVeniceAuth } from "../src/auth.ts";
import { catalogModels } from "../src/catalog.ts";
import { CHAT_URL, MODEL_ROUTES, PROVIDER_ID } from "../src/protocol.mjs";
import type { VerifiedFetchConfig } from "../src/transport.ts";

const key = "synthetic-test-key";
const signal = () => new AbortController().signal;
const ctx = (env: Record<string, string> = {}): AuthContext => ({
  env: async name => env[name], fileExists: async () => false,
});
const transcript = normalizeContext({ messages: [{ role: "user", content: "Synthetic input", timestamp: 0 }] });
function models() {
  return catalogModels({ data: Object.keys(MODEL_ROUTES).map(id => ({ id, type: "text", model_spec: {
    offline: false, availableContextTokens: 8192, maxCompletionTokens: 2048,
    pricing: { input: { usd: 1 }, output: { usd: 2 } },
    capabilities: { supportsE2EE: true, supportsTeeAttestation: true, supportsFunctionCalling: true, e2eeProtocols: ["near-v4"] },
  } })) });
}
const model = models()[0];
function assistant(): AssistantMessage {
  return { role: "assistant", api: "openai-completions", provider: PROVIDER_ID, model: model.id,
    content: [{ type: "text", text: "Synthetic output" }], stopReason: "stop", timestamp: 0,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}

function refresh(provider: Provider, overrides: Partial<RefreshModelsContext> = {}) {
  return provider.refreshModels!({ allowNetwork: true, signal: signal(),
    publish: async publication => { publication.update?.(); return true; }, ...overrides });
}

test("native API-key auth login uses secret prompt and host credential shape, never OAuth", async () => {
  const auth = createVeniceAuth();
  assert.equal(auth.oauth, undefined);
  let prompt: AuthPrompt | undefined;
  const credential = await auth.apiKey!.login!({ signal: signal(),
    prompt: async input => { prompt = input; return key; }, notify: () => assert.fail("No notification needed"),
  });
  assert.equal(prompt?.type, "secret");
  assert.deepEqual(credential, { type: "api_key", key });
  await assert.rejects(auth.apiKey!.login!({ signal: signal(),
    prompt: async () => { throw new Error(key); }, notify: () => {},
  }), error => { assert.doesNotMatch(String(error), new RegExp(key)); return true; });
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(auth.apiKey!.login!({ signal: aborted.signal,
    prompt: async () => assert.fail("Cancelled login must not prompt"), notify: () => {},
  }), /cancelled or invalid/);
});

test("native auth resolve prioritizes stored key, scoped env, then only explicit key file", async () => {
  const reads: string[] = [];
  const auth = createVeniceAuth(path => { reads.push(path); return "synthetic-file-key"; }).apiKey!;
  const env = { VENICE_API_KEY: "synthetic-env-key", VENICE_API_KEY_FILE: "/synthetic/explicit.env", VENICE_E2EE_NODE: "/synthetic/node" };
  const credential: ApiKeyCredential = { type: "api_key", key, env: { VENICE_E2EE_NODE: "/synthetic/scoped-node" } };
  const stored = await auth.resolve({ ctx: ctx(env), credential, signal: signal() });
  assert.deepEqual(stored, { auth: { apiKey: key }, source: "Stored API key", env: { VENICE_E2EE_NODE: "/synthetic/scoped-node" } });
  assert.equal((await auth.resolve({ ctx: ctx(env), signal: signal() }))?.auth.apiKey, "synthetic-env-key");
  assert.equal(reads.length, 0);
  const file = await auth.resolve({ ctx: ctx({ VENICE_API_KEY_FILE: env.VENICE_API_KEY_FILE }), signal: signal() });
  assert.equal(file?.auth.apiKey, "synthetic-file-key");
  assert.equal(file?.env?.VENICE_E2EE_NODE, process.execPath);
  assert.deepEqual(reads, [env.VENICE_API_KEY_FILE]);
  assert.equal(await auth.resolve({ ctx: ctx(), signal: signal() }), undefined);
  assert.equal(reads.length, 1);
  const scoped = await auth.resolve({ ctx: ctx(env), credential: { type: "api_key", env: { VENICE_API_KEY: key } }, signal: signal() });
  assert.equal(scoped?.auth.apiKey, key);
  await assert.rejects(auth.resolve({ ctx: ctx(env), credential: { type: "api_key", key: "" }, signal: signal() }), /unavailable/);
});

test("native auth check never reads a credential file and all resolver failures are sanitized", async () => {
  let reads = 0;
  const auth = createVeniceAuth(() => { reads++; throw new Error(key); }).apiKey!;
  const context: AuthContext = { ...ctx({ VENICE_API_KEY_FILE: "/synthetic/explicit.env" }), fileExists: async () => true };
  assert.deepEqual(await auth.check!({ ctx: context, signal: signal() }), { type: "api_key", source: "VENICE_API_KEY_FILE" });
  assert.equal(reads, 0);
  for (const context of [ctx({ VENICE_API_KEY_FILE: "/synthetic/explicit.env" }), { ...ctx(), env: async () => { throw new Error(key); } }]) {
    await assert.rejects(auth.resolve({ ctx: context, signal: signal() }), error => {
      assert.doesNotMatch(String(error), new RegExp(key)); assert.match(String(error), /unavailable/); return true;
    });
  }
});

test("native Provider refresh stays empty offline; publication is transactional and failures preserve stable state", async () => {
  let calls = 0, fail = true;
  let next = models();
  const provider = createVeniceProvider({ catalog: async () => { calls++; if (fail) throw new Error("Synthetic catalog failure"); return next; } });
  assert.deepEqual(provider.getModels(), []);
  await refresh(provider, { allowNetwork: false, stored: { models: models() } as RefreshModelsContext["stored"] });
  assert.equal(calls, 0); assert.deepEqual(provider.getModels(), []);
  await assert.rejects(refresh(provider), /Synthetic catalog failure/);
  assert.deepEqual(provider.getModels(), []);
  fail = false;
  await refresh(provider, { publish: async () => false });
  assert.deepEqual(provider.getModels(), []);
  await refresh(provider);
  const stable = provider.getModels();
  fail = true;
  await assert.rejects(refresh(provider));
  assert.equal(provider.getModels(), stable);
  fail = false; next = [];
  await assert.rejects(refresh(provider, { publish: async () => { throw new Error("Publication rejected"); } }));
  assert.equal(provider.getModels(), stable);
});

test("native refresh removal and rejected publication never resurrect previously listed models", async () => {
  let next = models();
  const provider = createVeniceProvider({ catalog: async () => next });
  await refresh(provider);
  const stable = provider.getModels();
  next = [];
  await assert.rejects(refresh(provider, { publish: async () => { throw new Error("Publication rejected"); } }));
  assert.equal(provider.getModels(), stable);
  await refresh(provider);
  assert.deepEqual(provider.getModels(), []);
  next = models();
  await refresh(provider, { publish: async () => false });
  assert.deepEqual(provider.getModels(), []);
});

test("actual native Models supports provider API-key login/store/check/resolve/discovery without affecting other providers", async () => {
  const credentials = new InMemoryCredentialStore();
  let fail = true;
  const provider = createVeniceProvider({ catalog: async () => { if (fail) throw new Error("Synthetic catalog failure"); return models(); } });
  const other: Provider = { ...provider, id: "synthetic-other", getModels: () => [{ ...model, provider: "synthetic-other" }], refreshModels: undefined };
  const host = createModels({ credentials, authContext: ctx() });
  host.setProvider(provider); host.setProvider(other);
  assert.equal(await host.getAuth(PROVIDER_ID), undefined);
  await host.login(PROVIDER_ID, "api_key", { prompt: async () => key, notify: () => {} });
  assert.deepEqual(await credentials.read(PROVIDER_ID), { type: "api_key", key });
  assert.equal((await host.checkAuth(PROVIDER_ID))?.type, "api_key");
  assert.equal((await host.getAuth(PROVIDER_ID))?.auth.apiKey, key);
  await host.refresh({ allowNetwork: false });
  assert.deepEqual(host.getModels(PROVIDER_ID), []);
  const failed = await host.refresh();
  assert.ok(failed.errors.has(PROVIDER_ID));
  assert.equal(host.getModels("synthetic-other").length, 1);
  fail = false;
  assert.equal((await host.refresh()).errors.size, 0);
  assert.equal(host.getModels(PROVIDER_ID).length, 2);
});

test("actual native Models rejects stale refresh publication after a newer refresh removes models", async () => {
  const pending: Array<(value: ReturnType<typeof models>) => void> = [];
  const started: Array<() => void> = [];
  const firstStarted = new Promise<void>(resolve => started.push(resolve));
  const secondStarted = new Promise<void>(resolve => started.push(resolve));
  const provider = createVeniceProvider({ catalog: async () => new Promise(resolve => {
    pending.push(resolve); started.shift()!();
  }) });
  const host = createModels({ authContext: ctx({ VENICE_API_KEY: key }) });
  host.setProvider(provider);
  const first = host.refresh(); await firstStarted;
  const second = host.refresh(); await secondStarted;
  pending[1]([]); await second;
  pending[0](models()); await first;
  assert.deepEqual(host.getModels(PROVIDER_ID), []);
});

test("provider delegates both stream paths to first-party adapter with no retries, real key only in verified-fetch config", async () => {
  const configs: VerifiedFetchConfig[] = [];
  const options: StreamOptions[] = [];
  const streams = [createAssistantMessageEventStream(), createAssistantMessageEventStream()];
  let call = 0;
  const capture: ProviderStreams["stream"] = (_model, _context, input) => { options.push(input!); return streams[call++]; };
  let nodeEnv: unknown;
  const provider = createVeniceProvider({ adapter: { stream: capture, streamSimple: capture },
    node: env => { nodeEnv = env; return "/synthetic/node"; },
    verifiedFetch: config => { configs.push(config); return async () => Response.json({}); },
  });
  const env = { VENICE_E2EE_NODE: "/synthetic/node" };
  const onPayload = () => {};
  const onResponse = () => {};
  const onProviderStreamEvent = () => {};
  const input = { apiKey: key, env, maxRetries: 8, fetch: async () => assert.fail("Caller fetch cannot bypass verification"), onPayload, onResponse, onProviderStreamEvent };
  const first = provider.stream(model, transcript, input);
  const second = provider.streamSimple(model, transcript, input);
  assert.equal(nodeEnv, env);
  assert.equal(configs.length, 2);
  for (const config of configs) { assert.equal(config.apiKey, key); assert.equal(config.node, "/synthetic/node"); }
  for (const option of options) {
    assert.equal(option.apiKey, "unused"); assert.equal(option.maxRetries, 0);
    assert.notEqual(option.fetch, input.fetch); assert.equal(option.env, env);
    assert.equal(option.onPayload, onPayload); assert.equal(option.onResponse, onResponse);
    assert.equal(option.onProviderStreamEvent, onProviderStreamEvent);
    assert.doesNotMatch(JSON.stringify(option), new RegExp(key));
  }
  streams[0].push({ type: "done", reason: "stop", message: assistant() });
  streams[1].push({ type: "done", reason: "stop", message: assistant() });
  await Promise.all([first.result(), second.result()]);
  for (const apiKey of [undefined, "", "bad\nkey"]) {
    assert.throws(() => provider.streamSimple(model, transcript, { apiKey }), /API key is missing or invalid/);
  }
  assert.equal(configs.length, 2);
});

function sse(delta: Record<string, unknown>, finish = "stop") {
  return [
    { id: "synthetic-response", choices: [{ index: 0, delta, finish_reason: null }] },
    { id: "synthetic-response", choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } },
  ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
}

test("host-mapped compat default adapter roundtrips native Models full/simple calls, tool history, hooks and usage", async () => {
  let tool = false, requests = 0, payloads = 0, responses = 0, chunks = 0;
  const provider = createVeniceProvider({ node: () => "/synthetic/node", verifiedFetch: config => {
    assert.equal(config.apiKey, key);
    return async (input, init) => {
      requests++;
      const request = new Request(input, init);
      assert.equal(request.url, CHAT_URL);
      assert.equal(request.headers.get("authorization"), "Bearer unused");
      const text = await request.text(); assert.doesNotMatch(text, new RegExp(key));
      const body = JSON.parse(text);
      assert.equal(body.model, model.id); assert.equal(body.max_tokens, model.maxTokens);
      assert.equal(body.messages[0].role, requests === 3 ? "system" : "user"); assert.equal(body.stream, true);
      if (requests === 3) {
        assert.equal(body.tools[0].function.name, "synthetic_tool");
        assert.equal(body.messages.at(-1).role, "tool");
        assert.equal(body.messages.at(-1).tool_call_id, "synthetic-call");
        assert.match(JSON.stringify(body.messages.at(-1).content), /Synthetic tool result/);
      }
      return new Response(sse(tool ? { tool_calls: [{ index: 0, id: "synthetic-call", type: "function", function: { name: "synthetic_tool", arguments: '{"value":"ok"}' } }] } : { content: "Synthetic ✓" }, tool ? "tool_calls" : "stop"), { headers: { "content-type": "text/event-stream" } });
    };
  } });
  const host = createModels({ authContext: ctx({ VENICE_API_KEY: key }) });
  host.setProvider(provider);
  const options = { maxTokens: model.maxTokens, onPayload: () => { payloads++; }, onResponse: () => { responses++; }, onProviderStreamEvent: () => { chunks++; } };
  const text = await host.streamSimple(model, { messages: transcript.messages }, options).result();
  assert.equal(text.stopReason, "stop");
  assert.deepEqual(text.content, [{ type: "text", text: "Synthetic ✓" }]);
  assert.equal(text.usage.input, 10); assert.equal(text.usage.output, 4);
  assert.equal(text.usage.totalTokens, 14); assert.ok(text.usage.cost.total > 0);
  tool = true;
  const result = await host.stream(model, { messages: transcript.messages }, options).result();
  assert.equal(result.stopReason, "toolUse", result.errorMessage);
  const block = result.content.find(item => item.type === "toolCall");
  assert.ok(block && block.type === "toolCall");
  assert.equal(block.name, "synthetic_tool"); assert.deepEqual(block.arguments, { value: "ok" });
  tool = false;
  const toolResult = { systemPrompt: "Synthetic system instruction",
    tools: [{ name: "synthetic_tool", description: "Synthetic tool", parameters: { type: "object", properties: { value: { type: "string" } } } }],
    messages: [...transcript.messages, result, { role: "toolResult" as const, toolCallId: "synthetic-call", toolName: "synthetic_tool", content: [{ type: "text" as const, text: "Synthetic tool result" }], isError: false, timestamp: 0 }],
  };
  assert.equal((await host.streamSimple(model, toolResult, options).result()).stopReason, "stop");
  assert.equal(requests, 3); assert.equal(payloads, 3); assert.equal(responses, 3); assert.ok(chunks >= 6);
});

test("actual first-party adapter makes only one attempt on transport failure", async () => {
  let attempts = 0;
  const provider = createVeniceProvider({ node: () => "/synthetic/node", verifiedFetch: () => async () => {
    attempts++; return Response.json({ error: { message: "Synthetic failure" } }, { status: 500 });
  } });
  const result = await provider.streamSimple(model, transcript, { apiKey: key, maxRetries: 5 }).result();
  assert.equal(result.stopReason, "error"); assert.equal(attempts, 1);
  assert.doesNotMatch(result.errorMessage ?? "", new RegExp(key));
});

function fakePi(onProvider?: (provider: Provider) => void) {
  const providers: Provider[] = [];
  const handlers = new Map<string, (event: unknown, context: ExtensionContext) => unknown>();
  let command: { handler(args: string, context: ExtensionContext): Promise<void> };
  const pi = {
    registerProvider: (provider: Provider) => { onProvider?.(provider); providers.push(provider); },
    registerCommand: (name: string, value: typeof command) => { assert.equal(name, "venice-e2ee"); command = value; },
    on: (event: string, handler: (event: unknown, context: ExtensionContext) => unknown) => { handlers.set(event, handler); },
  } as unknown as ExtensionAPI;
  return { pi, providers, handlers, command: () => command };
}
function uiContext(hasUI = true) {
  const statuses: Array<string | undefined> = [], notices: string[] = [];
  const context = { hasUI, ui: {
    setStatus: (_name: string, value: string | undefined) => { statuses.push(value); },
    notify: (text: string) => { notices.push(text); },
  }, modelRegistry: { getProviderAuth: async () => ({ auth: { apiKey: key }, env: { VENICE_E2EE_NODE: "/synthetic/scoped-node" } }) } } as unknown as ExtensionContext;
  return { context, statuses, notices };
}

async function withStartupMode(flag: string | undefined, offline: boolean, run: () => Promise<void>) {
  const previousFlag = process.env.PI_OFFLINE, previousArgs = process.argv;
  if (flag === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = flag;
  process.argv = previousArgs.filter(arg => arg !== "--offline");
  if (offline) process.argv.push("--offline");
  try { await run(); } finally {
    process.argv = previousArgs;
    if (previousFlag === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = previousFlag;
  }
}

test("cold startup awaits bounded public discovery and exposes both models at registration", async () => {
  await withStartupMode(undefined, false, async () => {
    const initial = models();
    let release!: (value: typeof initial) => void;
    const catalog = new Promise<typeof initial>(resolve => { release = resolve; });
    const fake = fakePi(provider => assert.deepEqual(provider.getModels(), initial));
    let calls = 0, resolved = false;
    const loading = registerVenice(fake.pi, { catalog: async input => {
      calls++; assert.ok(input instanceof AbortSignal); assert.equal(input.aborted, false);
      return catalog;
    } }).then(() => { resolved = true; });
    assert.equal(calls, 1); assert.equal(resolved, false); assert.equal(fake.providers.length, 0);
    release(initial); await loading;
    assert.equal(resolved, true); assert.equal(fake.providers[0].getModels().length, 2);
  });
});

test("cold startup honors CLI offline and PI_OFFLINE without catalog network or invented models", async () => {
  for (const [flag, offline] of [[undefined, true], ["1", false], ["true", false], ["yes", false], ["TRUE", false]] as const) {
    await withStartupMode(flag, offline, async () => {
      const fake = fakePi();
      let calls = 0;
      await registerVenice(fake.pi, { catalog: async () => { calls++; return models(); } });
      assert.equal(calls, 0);
      assert.deepEqual(fake.providers[0].getModels(), []);
    });
  }
});

test("cold startup catalog outage warns safely, registers only its empty provider and permits refresh retry", async t => {
  await withStartupMode("false", false, async () => {
    const warning = t.mock.method(console, "warn", () => {});
    let fail = true, calls = 0;
    const fake = fakePi();
    await registerVenice(fake.pi, { catalog: async () => {
      calls++; if (fail) throw new Error(key); return models();
    } });
    assert.equal(fake.providers.length, 1); assert.deepEqual(fake.providers[0].getModels(), []);
    assert.equal(warning.mock.calls.length, 1);
    assert.match(String(warning.mock.calls[0].arguments[0]), /retry model refresh/);
    assert.doesNotMatch(String(warning.mock.calls[0].arguments[0]), new RegExp(key));
    fail = false; await refresh(fake.providers[0]);
    assert.equal(fake.providers[0].getModels().length, 2); assert.equal(calls, 2);
  });
});

test("real resource loader awaits discovery before queuing native registration for startup selection", async () => {
  await withStartupMode(undefined, false, async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-e2ee-loader-"));
    try {
      const loader = new DefaultResourceLoader({ cwd: directory, agentDir: directory,
        settingsManager: SettingsManager.inMemory(), noExtensions: true, noSkills: true,
        noPromptTemplates: true, noThemes: true, noContextFiles: true,
        extensionFactories: [pi => registerVenice(pi, { catalog: async () => models() })],
      });
      await loader.reload();
      const loaded = loader.getExtensions();
      assert.deepEqual(loaded.errors, []);
      const registrations = loaded.runtime.pendingNativeProviderRegistrations;
      assert.equal(registrations.length, 1);
      const host = createModels({ authContext: ctx({ VENICE_API_KEY: key }) });
      host.setProvider(registrations[0].provider);
      assert.equal(host.getModels(PROVIDER_ID).length, 2);
      assert.ok(host.getModel(PROVIDER_ID, model.id));
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

test("factory registers one native provider; doctor is local, honors scoped runtime and never infers or mutates configuration", async () => {
  const fake = fakePi(), ui = uiContext();
  let probes = 0, catalogs = 0;
  await registerVenice(fake.pi, {
    catalog: async () => { catalogs++; return []; },
    verifiedFetch: () => assert.fail("Doctor must not infer"),
    node: env => { assert.equal(env?.VENICE_E2EE_NODE, "/synthetic/scoped-node"); return "/synthetic/scoped-node"; },
    runtime: async node => { probes++; assert.equal(node, "/synthetic/scoped-node"); return { node, version: "v24.22.1", supported: true }; },
  });
  assert.equal(fake.providers.length, 1); assert.equal(fake.providers[0].id, PROVIDER_ID);
  assert.equal(fake.providers[0].imageApis, undefined); assert.equal(fake.providers[0].classifierApis, undefined);
  assert.equal(fake.providers[0].generateImages, undefined); assert.equal(fake.providers[0].classify, undefined);
  assert.deepEqual(fake.providers[0].getModels(), []);
  const startupCatalogs = catalogs;
  await fake.command().handler("doctor", ui.context);
  assert.equal(catalogs, startupCatalogs);
  assert.equal(probes, 1);
  assert.match(ui.notices[0], /auth configured; Node v24.22.1 supported; SDK 0.5.0; Pi 1.11.0/);
  assert.match(ui.notices[0], /No inference performed/);
  assert.doesNotMatch(ui.notices[0], new RegExp(key));
  assert.deepEqual(fake.providers[0].getModels(), []);
  await fake.command().handler("unknown", ui.context);
  assert.equal(probes, 1); assert.match(ui.notices[1], /Usage:/);
});

test("metadata-only progress clears on completion/abort/shutdown and is harmless without UI", async () => {
  for (const [hasUI, abort] of [[true, false], [true, true], [false, false], [false, true]]) {
    const fake = fakePi(), ui = uiContext(hasUI);
    const stream = createAssistantMessageEventStream();
    let config: VerifiedFetchConfig | undefined;
    await registerVenice(fake.pi, { catalog: async () => [], node: () => "/synthetic/node",
      adapter: { stream: () => stream, streamSimple: () => stream },
      verifiedFetch: input => { config = input; return async () => Response.json({}); },
    });
    fake.handlers.get("session_start")!({}, ui.context);
    const controller = new AbortController();
    const result = fake.providers[0].streamSimple(model, transcript, { apiKey: key, signal: controller.signal });
    config!.onProgress!("attest"); config!.onProgress!("verify"); config!.onProgress!("Synthetic untrusted text");
    assert.deepEqual(ui.statuses, hasUI ? ["Venice E2EE: attest", "Venice E2EE: verify", undefined] : []);
    if (abort) {
      controller.abort(); config!.onProgress!("response");
      if (hasUI) assert.equal(ui.statuses.at(-1), undefined);
    } else {
      config!.onProgress!("response");
      if (hasUI) assert.equal(ui.statuses.at(-1), "Venice E2EE: response");
    }
    stream.push({ type: "done", reason: "stop", message: assistant() });
    await result.result();
    if (hasUI) assert.equal(ui.statuses.at(-1), undefined);
    fake.handlers.get("session_shutdown")!({}, ui.context);
    config!.onProgress!("inference");
    assert.ok(ui.statuses.every(status => status === undefined || !status.includes("untrusted")));
    if (hasUI) assert.equal(ui.statuses.at(-1), undefined);
  }
});

test("doctor reports missing auth and unsupported runtime without inference or error-secret disclosure", async () => {
  const fake = fakePi(), ui = uiContext();
  ui.context.modelRegistry.getProviderAuth = async () => undefined;
  await registerVenice(fake.pi, { catalog: async () => [], node: () => "/synthetic/node",
    runtime: async (node = "/synthetic/node") => ({ node, version: "v22.22.2", supported: false }),
    verifiedFetch: () => assert.fail("Doctor must not infer"),
  });
  await fake.command().handler("doctor", ui.context);
  assert.match(ui.notices[0], /auth not configured; Node v22.22.2 unsupported \(requires >=24.22.1\)/);
  ui.context.modelRegistry.getProviderAuth = async () => { throw new Error(key); };
  await fake.command().handler("doctor", ui.context);
  assert.match(ui.notices[1], /could not complete local auth\/runtime checks/);
  assert.doesNotMatch(ui.notices[1], new RegExp(key));
});

test("host feature/version guards fail clearly before registration", async () => {
  for (const version of ["0.9.0", "1.10.9", "invalid"]) assert.throws(() => assertHostCompatibility(version), /requires Pi 1.11/);
  assert.doesNotThrow(() => assertHostCompatibility("1.11.0"));
  await assert.rejects(registerVenice({} as ExtensionAPI), /requires Pi 1.11/);
});
