import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { supportsNode } from "./protocol.mjs";

/**
 * Only these ambient settings may reach a runtime probe or inference worker.
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string>}
 */
export function sanitizedEnvironment(env = process.env) {
  const result = {};
  for (const key of ["HOME", "PATH", "LANG", "LC_ALL", "TMPDIR", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    if (env[key] !== undefined) result[key] = env[key];
  }
  return result;
}

/** @param {Record<string, string | undefined>} env @returns {string} */
export function resolveNode(env = process.env) {
  const node = env.VENICE_E2EE_NODE === undefined ? process.execPath : env.VENICE_E2EE_NODE;
  try {
    if (typeof node !== "string" || !isAbsolute(node) || !statSync(node).isFile()) throw new Error();
    accessSync(node, constants.X_OK);
    return node;
  } catch {
    throw new Error("Venice E2EE runtime unavailable; configure an absolute executable Node path.");
  }
}

/**
 * On-demand local doctor probe; inference never installs or probes a second runtime.
 * @param {string} node
 * @param {AbortSignal} [signal]
 * @returns {Promise<{node: string, version: string, supported: boolean}>}
 */
export async function inspectRuntime(node = resolveNode(), signal) {
  const executable = resolveNode({ VENICE_E2EE_NODE: node });
  let output;
  try {
    output = await new Promise((resolve, reject) => {
      execFile(executable, ["--version"], {
        env: sanitizedEnvironment(), encoding: "utf8", maxBuffer: 1024, timeout: 5000, signal,
      }, (error, stdout) => error ? reject(error) : resolve(stdout));
    });
  } catch {
    if (signal?.aborted) throw new DOMException("Runtime inspection aborted", "AbortError");
    throw new Error("Venice E2EE runtime inspection failed.");
  }
  const version = output.trim();
  if (!/^v?\d+\.\d+\.\d+$/.test(version)) throw new Error("Venice E2EE runtime version unavailable.");
  return { node: executable, version, supported: supportsNode(version) };
}
