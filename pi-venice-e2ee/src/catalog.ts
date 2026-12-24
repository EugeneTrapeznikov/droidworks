import type { Model } from "@earendil-works/pi-ai";
import { BASE_URL, CATALOG_URL, MODEL_ROUTES, PROVIDER_ID } from "./protocol.mjs";

export const OUTPUT_CAP = 16_384;
type RecordValue = Record<string, unknown>;
const record = (v: unknown): v is RecordValue => v !== null && typeof v === "object" && !Array.isArray(v);
const positiveInteger = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const price = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const usd = (v: unknown) => record(v) ? v.usd : undefined;

export function catalogModels(payload: unknown): Model<"openai-completions">[] {
  if (!record(payload) || !Array.isArray(payload.data)) throw new Error("Venice returned an invalid model catalog.");
  const models = new Map<string, Model<"openai-completions">>();
  for (const entry of payload.data) {
    if (!record(entry) || entry.type !== "text" || typeof entry.id !== "string" ||
      !Object.hasOwn(MODEL_ROUTES, entry.id) || !record(entry.model_spec)) continue;
    const spec = entry.model_spec, caps = spec.capabilities;
    if (spec.offline !== false || !record(caps) || caps.supportsE2EE !== true ||
      caps.supportsTeeAttestation !== true || caps.supportsFunctionCalling !== true ||
      !Array.isArray(caps.e2eeProtocols) || !caps.e2eeProtocols.includes("near-v4")) continue;
    const contextWindow = spec.availableContextTokens ?? entry.context_length;
    const maxOutput = spec.maxCompletionTokens, rates = spec.pricing;
    if (!positiveInteger(contextWindow) || !positiveInteger(maxOutput) || !record(rates)) continue;
    const input = usd(rates.input), output = usd(rates.output);
    const cacheRead = usd(rates.cache_input), cacheWrite = usd(rates.cache_write);
    if (!price(input) || !price(output) ||
      (rates.cache_input !== undefined && !price(cacheRead)) ||
      (rates.cache_write !== undefined && !price(cacheWrite))) continue;
    models.set(entry.id, {
      id: entry.id, name: `${entry.id} (near-v4 E2EE)`,
      ...(spec.uncensored === true ? { label: "uncensored" } : {}),
      api: "openai-completions", provider: PROVIDER_ID, baseUrl: BASE_URL,
      reasoning: caps.supportsReasoning === true, input: ["text"], contextWindow,
      maxTokens: Math.min(maxOutput, OUTPUT_CAP),
      cost: { input, output, cacheRead: price(cacheRead) ? cacheRead : input, cacheWrite: price(cacheWrite) ? cacheWrite : input },
      compat: { supportsStore: false, supportsDeveloperRole: false,
        supportsReasoningEffort: caps.supportsReasoningEffort === true, maxTokensField: "max_tokens" },
    });
  }
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export async function fetchCatalog(signal: AbortSignal, publicFetch: typeof fetch = globalThis.fetch): Promise<Model<"openai-completions">[]> {
  try {
    const response = await publicFetch(CATALOG_URL, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), redirect: "error", credentials: "omit",
    });
    if (!response.ok) throw new Error();
    return catalogModels(await response.json());
  } catch {
    throw new Error("Venice public model catalog unavailable; retry model refresh.");
  }
}
