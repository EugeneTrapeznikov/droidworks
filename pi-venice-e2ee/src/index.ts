import * as native from "@earendil-works/pi-ai";
// Pi maps this host entrypoint for installed packages without physical peer copies.
import * as completions from "@earendil-works/pi-ai/compat";
import type { Model, Provider, ProviderStreams, StreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createVeniceAuth } from "./auth.ts";
import { fetchCatalog } from "./catalog.ts";
import { createVerifiedFetch } from "./transport.ts";
import { inspectRuntime, resolveNode } from "./runtime.mjs";
import { validateApiKey } from "./credentials.mjs";
import { BASE_URL, MIN_NODE, PROVIDER_ID, SDK_VERSION } from "./protocol.mjs";

export function assertHostCompatibility(version = native.PI_AI_VERSION): void {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version ?? "");
  if (!match || Number(match[1]) < 1 || (Number(match[1]) === 1 && Number(match[2]) < 11) ||
    typeof completions.openAICompletionsApi !== "function" || typeof native.createModels !== "function") {
    throw new Error("Venice E2EE requires Pi 1.11 or newer with native providers and custom fetch support.");
  }
}

export interface VeniceDependencies {
  adapter?: ProviderStreams;
  catalog?: typeof fetchCatalog;
  verifiedFetch?: typeof createVerifiedFetch;
  runtime?: typeof inspectRuntime;
  node?: typeof resolveNode;
}

export function createVeniceProvider(deps: VeniceDependencies = {}, progress?: (stage: string | undefined) => void,
  initialModels: readonly Model<"openai-completions">[] = []): Provider<"openai-completions"> {
  assertHostCompatibility();
  const adapter = deps.adapter ?? completions.openAICompletionsApi();
  let models = initialModels;
  function requestOptions(options: StreamOptions = {}) {
    let apiKey: string;
    try { apiKey = validateApiKey(options.apiKey); } catch {
      throw new Error("Venice API key is missing or invalid; use /login or configure VENICE_API_KEY or VENICE_API_KEY_FILE.");
    }
    const node = (deps.node ?? resolveNode)(options.env);
    let active = true;
    const clear = () => {
      if (!active) return;
      active = false;
      options.signal?.removeEventListener("abort", clear);
      progress?.(undefined);
    };
    options.signal?.addEventListener("abort", clear, { once: true });
    if (options.signal?.aborted) clear();
    const verifiedFetch = (deps.verifiedFetch ?? createVerifiedFetch)({ node, apiKey,
      onProgress: (stage) => { if (active) progress?.(stage); },
    });
    // The native adapter never receives the credential used by the isolated worker.
    return { options: { ...options, apiKey: "unused", fetch: verifiedFetch, maxRetries: 0 }, clear };
  }
  function stream(method: "stream" | "streamSimple", model: Model<"openai-completions">,
    context: native.TranscriptContext, options?: StreamOptions) {
    const request = requestOptions(options);
    try {
      const result = adapter[method](model, context, request.options);
      void result.result().then(request.clear, request.clear);
      return result;
    } catch {
      request.clear();
      throw new Error("Venice E2EE request could not start.");
    }
  }
  return {
    id: PROVIDER_ID, name: "Venice E2EE (near-v4)", baseUrl: BASE_URL,
    auth: createVeniceAuth(), chatApis: ["openai-completions"], refreshModelsAuth: "configured",
    getModels: () => models,
    async refreshModels(context) {
      if (!context.allowNetwork) return;
      const next = await (deps.catalog ?? fetchCatalog)(context.signal);
      await context.publish({ update: () => { models = next; } });
    },
    stream: (model, context, options) => stream("stream", model, context, options),
    streamSimple: (model, context, options) => stream("streamSimple", model, context, options),
  };
}

const stages = new Set(["attest", "verify", "encrypt", "inference", "decrypt", "receipt", "response"]);
export default async function registerVenice(pi: ExtensionAPI, deps: VeniceDependencies = {}): Promise<void> {
  assertHostCompatibility();
  if (typeof pi.registerProvider !== "function" || typeof pi.registerCommand !== "function" || typeof pi.on !== "function") {
    throw new Error("Venice E2EE requires Pi 1.11 or newer extension APIs.");
  }
  let currentContext: ExtensionContext | undefined;
  const status = (stage: string | undefined) => {
    if (!currentContext?.hasUI) return;
    try { currentContext.ui.setStatus(PROVIDER_ID, stage && stages.has(stage) ? `Venice E2EE: ${stage}` : undefined); } catch { /* Headless clients may not implement status UI. */ }
  };
  // Pi snapshots synchronous models at registration, before any online refresh.
  let initialModels: readonly Model<"openai-completions">[] = [];
  const offline = process.argv.includes("--offline") || /^(1|true|yes)$/i.test(process.env.PI_OFFLINE ?? "");
  if (!offline) {
    try { initialModels = await (deps.catalog ?? fetchCatalog)(AbortSignal.timeout(10_000)); }
    catch { console.warn("Venice E2EE public catalog unavailable; retry model refresh. Other providers are unaffected."); }
  }
  pi.on("session_start", (_event, ctx) => { currentContext = ctx; });
  pi.on("session_shutdown", () => { status(undefined); currentContext = undefined; });
  pi.registerProvider(createVeniceProvider(deps, status, initialModels));
  pi.registerCommand("venice-e2ee", {
    description: "Local Venice E2EE checks: /venice-e2ee doctor (no inference)",
    async handler(args, ctx) {
      if (args.trim() !== "doctor") { ctx.ui.notify("Usage: /venice-e2ee doctor", "info"); return; }
      try {
        assertHostCompatibility();
        if (typeof ctx.modelRegistry.getProviderAuth !== "function") throw new Error();
        const auth = await ctx.modelRegistry.getProviderAuth(PROVIDER_ID);
        const runtime = await (deps.runtime ?? inspectRuntime)((deps.node ?? resolveNode)(auth?.env));
        ctx.ui.notify(`Venice E2EE: auth ${auth?.auth.apiKey ? "configured" : "not configured"}; Node ${runtime.version} ${runtime.supported ? "supported" : `unsupported (requires >=${MIN_NODE.join(".")})`}; SDK ${SDK_VERSION}; Pi ${native.PI_AI_VERSION}. No inference performed.`, runtime.supported ? "info" : "warning");
      } catch {
        ctx.ui.notify("Venice E2EE doctor could not complete local auth/runtime checks. No inference performed.", "error");
      }
    },
  });
}
