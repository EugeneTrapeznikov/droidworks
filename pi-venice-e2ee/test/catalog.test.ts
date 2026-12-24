import test from "node:test";
import assert from "node:assert/strict";
import { catalogModels, fetchCatalog, OUTPUT_CAP } from "../src/catalog.ts";
import { BASE_URL, CATALOG_URL, MODEL_ROUTES, PROVIDER_ID } from "../src/protocol.mjs";

export function publicEntry(id: string = Object.keys(MODEL_ROUTES)[0], uncensored = false) {
  return { id, type: "text", model_spec: {
    name: "Synthetic text model", offline: false, uncensored,
    availableContextTokens: 131_072, maxCompletionTokens: 32_768,
    pricing: { input: { usd: 0.5 }, output: { usd: 1.5 } },
    capabilities: { supportsE2EE: true, supportsTeeAttestation: true,
      supportsFunctionCalling: true, e2eeProtocols: ["near-v4"],
      supportsReasoning: true, supportsReasoningEffort: false, supportsVision: true },
  } };
}

test("catalogModels includes both public routes regardless of uncensored label", () => {
  const ids = Object.keys(MODEL_ROUTES);
  const models = catalogModels({ data: [publicEntry(ids[1], true), publicEntry(ids[0], false)] });
  assert.deepEqual(models.map(m => m.id), ids.toSorted());
  for (const model of models) {
    assert.equal(model.provider, PROVIDER_ID);
    assert.equal(model.baseUrl, BASE_URL);
    assert.deepEqual(model.input, ["text"]);
    assert.equal(model.contextWindow, 131_072);
    assert.equal(model.maxTokens, OUTPUT_CAP);
    assert.equal(model.reasoning, true);
    assert.equal(model.compat?.maxTokensField, "max_tokens");
    assert.equal(model.compat?.supportsReasoningEffort, false);
    assert.equal(model.compat?.supportsStore, false);
    assert.equal(model.compat?.supportsDeveloperRole, false);
    assert.deepEqual(model.cost, { input: 0.5, output: 1.5, cacheRead: 0.5, cacheWrite: 0.5 });
  }
  assert.equal(models.find(m => m.id === ids[0])?.label, undefined);
  assert.equal(models.find(m => m.id === ids[1])?.label, "uncensored");
});

test("catalogModels requires explicit online text/tool/near-v4 E2EE/TEE capabilities and known ID", () => {
  const reject: Array<(entry: ReturnType<typeof publicEntry>) => void> = [
    e => { e.id = "e2ee-unknown"; },
    e => { e.id = "__proto__"; },
    e => { e.type = "image"; },
    e => { e.model_spec.offline = true; },
    e => { Reflect.deleteProperty(e.model_spec, "offline"); },
    e => { e.model_spec.capabilities.supportsE2EE = false; },
    e => { e.model_spec.capabilities.supportsTeeAttestation = false; },
    e => { e.model_spec.capabilities.supportsFunctionCalling = false; },
    e => { e.model_spec.capabilities.e2eeProtocols = ["v1"]; },
    e => { Reflect.deleteProperty(e.model_spec.capabilities, "e2eeProtocols"); },
    e => { Reflect.deleteProperty(e.model_spec.capabilities, "supportsE2EE"); },
    e => { Object.assign(e.model_spec.capabilities, { supportsTeeAttestation: "true" }); },
  ];
  for (const mutate of reject) {
    const entry = publicEntry(); mutate(entry);
    assert.deepEqual(catalogModels({ data: [entry] }), []);
  }
});

test("catalogModels rejects invalid finite prices/limits and never invents missing limits", () => {
  for (const value of [undefined, null, 0, -1, 1.5, NaN, Infinity, "100", Number.MAX_SAFE_INTEGER + 1]) {
    for (const key of ["availableContextTokens", "maxCompletionTokens"]) {
      const entry = publicEntry(); Object.assign(entry.model_spec, { [key]: value });
      assert.deepEqual(catalogModels({ data: [entry] }), []);
    }
  }
  for (const value of [undefined, null, -1, NaN, Infinity, "0.1"]) {
    for (const key of ["input", "output", "cache_input", "cache_write"]) {
      const entry = publicEntry(); Object.assign(entry.model_spec.pricing, { [key]: { usd: value } });
      assert.deepEqual(catalogModels({ data: [entry] }), []);
    }
  }
  const entry = publicEntry();
  entry.model_spec.maxCompletionTokens = 1024;
  entry.model_spec.capabilities.supportsReasoning = false;
  entry.model_spec.capabilities.supportsReasoningEffort = true;
  Object.assign(entry.model_spec.pricing, { cache_input: { usd: 0 }, cache_write: { usd: 0.2 } });
  const [model] = catalogModels({ data: [entry, entry] });
  assert.equal(catalogModels({ data: [entry, entry] }).length, 1);
  assert.equal(model.maxTokens, 1024);
  assert.equal(model.reasoning, false);
  assert.equal(model.compat?.supportsReasoningEffort, true);
  assert.equal(model.cost.cacheRead, 0);
  assert.equal(model.cost.cacheWrite, 0.2);
  const fallback = { ...entry, context_length: 4096 };
  Reflect.deleteProperty(fallback.model_spec, "availableContextTokens");
  assert.equal(catalogModels({ data: [fallback] })[0].contextWindow, 4096);
});

test("catalogModels rejects malformed top-level data and ignores malformed rows", () => {
  for (const value of [null, {}, [], { data: {} }]) assert.throws(() => catalogModels(value), /invalid model catalog/);
  assert.deepEqual(catalogModels({ data: [null, [], {}, "text"] }), []);
});

test("fetchCatalog is public, credential-free, cancellable, and sanitizes failures", async () => {
  const controller = new AbortController();
  let calls = 0;
  const models = await fetchCatalog(controller.signal, async (input, init) => {
    calls++;
    assert.equal(input, CATALOG_URL);
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.headers, undefined);
    assert.equal(init?.body, undefined);
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    controller.abort();
    assert.equal(init.signal.aborted, true);
    return Response.json({ data: [publicEntry()] });
  });
  assert.equal(calls, 1); assert.equal(models.length, 1);
  for (const publicFetch of [
    async () => { throw new Error("synthetic-sensitive-detail"); },
    async () => new Response("synthetic-sensitive-detail", { status: 500 }),
    async () => new Response("not JSON"),
  ]) {
    await assert.rejects(fetchCatalog(new AbortController().signal, publicFetch), error => {
      assert.match(String(error), /catalog unavailable/);
      assert.doesNotMatch(String(error), /synthetic-sensitive-detail/);
      return true;
    });
  }
});
