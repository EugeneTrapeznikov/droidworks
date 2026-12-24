export const PROVIDER_ID = "venice-e2ee-v4";
export const BASE_URL = "https://api.venice.ai/api/v1";
export const CHAT_URL = `${BASE_URL}/chat/completions`;
export const CATALOG_URL = `${BASE_URL}/models?type=text`;
export const SDK_VERSION = "0.5.0";
export const MIN_NODE = [24, 22, 1];
export const MAX_REQUEST_BYTES = 10 * 1024 * 1024;
export const MAX_REQUEST_FRAME_BYTES = MAX_REQUEST_BYTES + 4096;
export const MAX_BODY_BYTES = 32 * 1024 * 1024;
export const MAX_ATTESTATION_BYTES = 1024 * 1024;
// One attestation fetch per model call is what exhausts Venice's 6-9 fetches per rolling ~60 s
// window. Reusing fetched evidence for this long keeps a turn under the ceiling; every reuse is
// still re-verified locally, and a rotated signer fails closed at decrypt or at the receipt.
export const ATTESTATION_TTL_MS = 45_000;
export const MAX_FRAME_BYTES = Math.ceil(MAX_BODY_BYTES * 4 / 3) + 16_384;
export const MAX_PROGRESS_FRAMES = 32;
export const ERROR_CODES = Object.freeze(["configuration", "runtime", "request", "protocol", "verification", "empty", "upstream", "aborted"]);
export const STAGES = Object.freeze(["runtime", "request", "attest", "verify", "encrypt", "inference", "decrypt", "receipt", "response"]);
export const MODEL_ROUTES = Object.freeze({
  "e2ee-deepseek-v4-1-flash-1017": "deepseek-ai/DeepSeek-V4.1-Flash-1017",
  "e2ee-deepseek-v4-1-flash-1017-abliterated": "deepseek-ai/DeepSeek-V4.1-Flash-1017-abliterated",
});

export function supportsNode(version) {
  if (typeof version !== "string" || !/^v?\d+\.\d+\.\d+$/.test(version)) return false;
  const parts = version.replace(/^v/, "").split(".").map(Number);
  return parts.every(Number.isSafeInteger) &&
    (parts[0] > MIN_NODE[0] || parts[0] === MIN_NODE[0] &&
      (parts[1] > MIN_NODE[1] || parts[1] === MIN_NODE[1] && parts[2] >= MIN_NODE[2]));
}
