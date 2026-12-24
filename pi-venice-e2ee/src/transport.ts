import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { validateApiKey } from "./credentials.mjs";
import { resolveNode, sanitizedEnvironment } from "./runtime.mjs";
import { ATTESTATION_TTL_MS, CHAT_URL, ERROR_CODES, STAGES, MIN_NODE, MAX_REQUEST_BYTES, MAX_BODY_BYTES, MAX_FRAME_BYTES, MAX_PROGRESS_FRAMES, MAX_ATTESTATION_BYTES } from "./protocol.mjs";

const MAX_PROGRESS_BYTES = 1024;
export interface VerifiedFetchConfig {
  node?: string;
  apiKey: string;
  onProgress?: (stage: string) => void;
}

function failure(code: string, stage: string): Response {
  const message = code === "empty" ? "Venice returned no answer or tool call."
    : code === "verification" ? "Venice E2EE verification failed. No answer was released."
    : code === "upstream" ? "Venice E2EE upstream refused the request; retry shortly."
    : code === "runtime" ? `Venice E2EE runtime unavailable. Node ${MIN_NODE.join(".")} or newer is required.`
    : "Venice E2EE request stopped without fallback.";
  // No numeric status crosses to Pi: digits make Pi treat the turn as retryable, which would repeat billable inference.
  return new Response(JSON.stringify({ error: { message, type: "venice_e2ee_error", code, stage } }), {
    status: 400, headers: { "content-type": "application/json" },
  });
}

/** Fetched-evidence cache: one entry, because a turn runs one model at a time. */
interface AttestationCache {
  model: string;
  expiresAt: number;
  value: unknown;
}

/** One isolated worker; release native bytes only after verified terminal frame, EOF and clean close. */
export function createVerifiedFetch(config: VerifiedFetchConfig, spawnProcess: typeof spawn = spawn): typeof fetch {
  // Reusing evidence does not skip verification: the worker re-verifies it on every turn, and a
  // rotated signer fails closed at decrypt or at the receipt. An error clears the entry so the
  // next turn fetches fresh evidence.
  let cache: AttestationCache | undefined;
  const cachedFor = (model: unknown): unknown => {
    if (!cache || cache.model !== model || cache.expiresAt <= Date.now()) return undefined;
    return cache.value;
  };
  const store = (model: unknown, value: unknown) => {
    cache = typeof model === "string" && value === undefined ? undefined
      : { model: model as string, expiresAt: Date.now() + ATTESTATION_TTL_MS, value };
  };
  return (input, init) => {
    let request: Request;
    try { request = new Request(input, init); } catch { return Promise.resolve(failure("request", "request")); }
    return new Promise<Response>((resolve, reject) => {
      let child: ReturnType<typeof spawn> | undefined;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let settled = false, ended = false, closed = false, exitCode: number | null = null;
      let stage = "request", total = 0, lineBytes = 0, progressCount = 0;
      let cacheModel: unknown;
      let verified: Response | undefined;
      let acceptedAttestation: unknown;
      let lineBuffer: Buffer = Buffer.alloc(1024);
      const cleanup = (kill: boolean) => {
        request.signal.removeEventListener("abort", abort);
        void reader?.cancel().catch(() => {});
        lineBuffer = Buffer.alloc(0);
        if (kill && child) {
          child.stdin?.destroy();
          child.stdout?.destroy();
          try { child.kill("SIGTERM"); } catch { /* Child details are never public errors. */ }
        }
      };
      const fail = (code = "protocol", phase = "response") => {
        if (settled) return;
        settled = true; cleanup(true);
        if (code === "upstream" || code === "verification" || code === "protocol") store(undefined, undefined);
        resolve(failure(code, phase));
      };
      const abort = () => {
        if (settled) return;
        settled = true; cleanup(true); reject(new DOMException("Request aborted", "AbortError"));
      };
      const complete = () => {
        if (settled || !ended || !closed) return;
        if (!verified || exitCode !== 0) return fail();
        settled = true; cleanup(false);
        if (acceptedAttestation !== undefined) store(cacheModel, acceptedAttestation);
        resolve(verified);
      };
      const frame = (bytes: Buffer) => {
        if (verified) return fail();
        try {
          const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
          if (value?.type === "progress") {
            if (bytes.length > MAX_PROGRESS_BYTES || ++progressCount > MAX_PROGRESS_FRAMES || !STAGES.includes(value.stage)) return fail();
            // Only the validated stage crosses the callback boundary, never worker text.
            try { void Promise.resolve(config.onProgress?.(value.stage)).catch(() => {}); } catch { /* UI callbacks cannot alter verification. */ }
            return;
          }
          if (value?.type === "error" && ERROR_CODES.includes(value.code) && STAGES.includes(value.stage)) return fail(value.code, value.stage);
          if (value?.type !== "response" || value.status !== 200 || !["text/event-stream", "application/json"].includes(value.contentType)
            || typeof value.body !== "string" || value.body.length > 4 * Math.ceil(MAX_BODY_BYTES / 3)) return fail();
          const decoded = Buffer.from(value.body, "base64");
          if (decoded.length > MAX_BODY_BYTES || decoded.toString("base64") !== value.body) return fail();
          const attestationBytes = value.attestation === undefined ? 0 : Buffer.byteLength(JSON.stringify(value.attestation));
          if (value.attestation !== undefined && (typeof value.attestation !== "object" || attestationBytes > MAX_ATTESTATION_BYTES)) return fail();
          verified = new Response(decoded, { status: 200, headers: {
            "content-type": value.contentType, "x-venice-e2ee-verification": "provider_tee",
          } });
          if (value.attestation !== undefined) acceptedAttestation = value.attestation;
          child!.stdin!.end();
        } catch { fail(); }
      };
      request.signal.addEventListener("abort", abort, { once: true });
      if (request.signal.aborted) return abort();
      void (async () => {
        try {
          stage = "runtime";
          let apiKey: string;
          try { apiKey = validateApiKey(config.apiKey); } catch { return fail("configuration", "runtime"); }
          stage = "request";
          if (request.url !== CHAT_URL || request.method !== "POST") return fail("request", "request");
          const body: Uint8Array[] = [];
          let length = 0;
          reader = request.body?.getReader();
          if (reader) for (;;) {
            const { value, done } = await reader.read();
            if (settled) return;
            if (done) break;
            length += value.byteLength;
            if (length > MAX_REQUEST_BYTES) return fail("request", "request");
            body.push(value);
          }
          reader?.releaseLock(); reader = undefined;
          const payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(body)));
          cacheModel = payload?.model;
          const cachedAttestation = cachedFor(cacheModel);
          stage = "runtime";
          const node = resolveNode(config.node === undefined ? undefined : { VENICE_E2EE_NODE: config.node });
          if (settled) return;
          child = spawnProcess(node, [fileURLToPath(new URL("./worker.mjs", import.meta.url))], {
            env: sanitizedEnvironment(), stdio: ["pipe", "pipe", "ignore"],
          });
          child.once("error", () => fail("runtime", "runtime"));
          child.once("close", (code) => {
            closed = true; exitCode = code;
            if (code !== 0 || !verified) return fail();
            complete();
          });
          if (!child.stdin || !child.stdout) return fail("runtime", "runtime");
          child.stdin.on("error", () => fail());
          child.stdout.on("error", () => fail());
          child.stdout.on("close", () => { if (!ended) fail(); });
          child.stdout.on("data", (raw: Buffer) => {
            if (settled) return;
            const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
            total += chunk.length;
            if (total > MAX_FRAME_BYTES + MAX_PROGRESS_FRAMES * (MAX_PROGRESS_BYTES + 1)) return fail();
            let start = 0;
            while (start < chunk.length && !settled) {
              if (verified) return fail();
              const newline = chunk.indexOf(10, start);
              const end = newline === -1 ? chunk.length : newline;
              const nextSize = lineBytes + end - start;
              if (nextSize > MAX_FRAME_BYTES) return fail();
              if (nextSize > lineBuffer.length) {
                const expanded = Buffer.allocUnsafe(Math.min(MAX_FRAME_BYTES, Math.max(nextSize, lineBuffer.length * 2)));
                lineBuffer.copy(expanded, 0, 0, lineBytes);
                lineBuffer = expanded;
              }
              chunk.copy(lineBuffer, lineBytes, start, end);
              lineBytes = nextSize;
              if (newline === -1) break;
              frame(lineBuffer.subarray(0, lineBytes));
              lineBytes = 0;
              start = newline + 1;
            }
          });
          child.stdout.once("end", () => {
            if (settled) return;
            ended = true;
            if (lineBytes || !verified) return fail();
            complete();
          });
          if (settled) { cleanup(true); return; }
          if (request.signal.aborted) return abort();
          child.stdin.write(JSON.stringify({ type: "request", payload, apiKey, attestation: cachedAttestation }) + "\n");
        } catch { fail(stage === "runtime" ? "runtime" : "request", stage); }
      })();
    });
  };
}
