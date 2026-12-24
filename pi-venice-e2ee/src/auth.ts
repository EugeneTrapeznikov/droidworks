import type { ApiKeyAuth, ProviderAuth } from "@earendil-works/pi-ai";
import { readApiKeyFile, validateApiKey } from "./credentials.mjs";

type AuthInput = Parameters<ApiKeyAuth["resolve"]>[0];
const unavailable = () => new Error("Venice API key unavailable; use /login or configure VENICE_API_KEY or an explicit VENICE_API_KEY_FILE.");

export function createVeniceAuth(readKeyFile: (path: string) => string = readApiKeyFile): ProviderAuth {
  async function configured(input: AuthInput, resolve: boolean) {
    const { ctx, credential, signal } = input;
    const env = (name: string) => credential?.env?.[name] ?? ctx.env(name);
    try {
      signal.throwIfAborted();
      const key = credential?.key ?? await env("VENICE_API_KEY");
      if (key !== undefined) return { key: validateApiKey(key), source: credential?.key !== undefined ? "Stored API key" : "VENICE_API_KEY" };
      const path = await env("VENICE_API_KEY_FILE");
      if (path === undefined) return undefined;
      if (!resolve) return await ctx.fileExists(path) ? { source: "VENICE_API_KEY_FILE" } : undefined;
      return { key: validateApiKey(readKeyFile(path)), source: "VENICE_API_KEY_FILE" };
    } catch {
      throw unavailable();
    }
  }
  return { apiKey: {
    name: "Venice API key",
    async login(interaction) {
      try {
        interaction.signal.throwIfAborted();
        const key = await interaction.prompt({ type: "secret", message: "Venice API key", signal: interaction.signal });
        interaction.signal.throwIfAborted();
        return { type: "api_key", key: validateApiKey(key) };
      } catch {
        throw new Error("Venice API key login cancelled or invalid.");
      }
    },
    async check(input) {
      const result = await configured(input, false);
      return result ? { type: "api_key", source: result.source } : undefined;
    },
    async resolve(input) {
      try {
        const result = await configured(input, true);
        if (!result) return undefined;
        const node = input.credential?.env?.VENICE_E2EE_NODE ?? await input.ctx.env("VENICE_E2EE_NODE");
        input.signal.throwIfAborted();
        return { auth: { apiKey: result.key }, source: result.source,
          env: { VENICE_E2EE_NODE: node ?? process.execPath } };
      } catch {
        throw unavailable();
      }
    },
  } };
}
