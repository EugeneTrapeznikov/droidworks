import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inspectRuntime, resolveNode, sanitizedEnvironment } from "../src/runtime.mjs";
import { supportsNode } from "../src/protocol.mjs";

test("resolveNode uses only explicit absolute executable path or current Node", () => {
  assert.equal(resolveNode({}), process.execPath);
  assert.equal(resolveNode({ VENICE_E2EE_NODE: process.execPath, PATH: "/unused" }), process.execPath);
  const root = mkdtempSync(join(tmpdir(), "venice-runtime-test-"));
  try {
    const file = join(root, "not-executable"); writeFileSync(file, "not executable", { mode: 0o600 });
    for (const value of ["", "node", "relative/node", join(root, "missing"), root, file]) {
      assert.throws(() => resolveNode({ VENICE_E2EE_NODE: value }), (error) => {
        assert.equal(error.message, "Venice E2EE runtime unavailable; configure an absolute executable Node path.");
        return true;
      });
    }
    chmodSync(file, 0o700);
    assert.equal(resolveNode({ VENICE_E2EE_NODE: file }), file);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("sanitizedEnvironment allowlists runtime settings, never keys, hooks, proxies or TLS bypass", () => {
  const allowed = { HOME: "/example", PATH: "/example/bin", LANG: "C", LC_ALL: "C", TMPDIR: "/tmp", SSL_CERT_FILE: "/example/ca.pem", SSL_CERT_DIR: "/example/certs" };
  assert.deepEqual(sanitizedEnvironment({ ...allowed, NODE_OPTIONS: "--inspect", NODE_PATH: "/example/modules", NODE_DEBUG: "all", VENICE_API_KEY: "synthetic-secret", VENICE_E2EE_NODE: process.execPath, HTTP_PROXY: "http://proxy.invalid", HTTPS_PROXY: "http://proxy.invalid", ALL_PROXY: "http://proxy.invalid", NODE_TLS_REJECT_UNAUTHORIZED: "0", OTHER: "ignored" }), allowed);
  assert.deepEqual(sanitizedEnvironment({ HOME: undefined }), {});
});

test("inspectRuntime probes current Node on demand and reports metadata", async () => {
  assert.deepEqual(await inspectRuntime(process.execPath), { node: process.execPath, version: process.version, supported: supportsNode(process.version) });
  for (const [version, supported] of [["v24.22.0", false], ["v24.22.1", true], ["v24.23.0", true], ["v25.0.0", true], ["v22.22.2", false]]) {
    assert.equal(supportsNode(version), supported);
  }
});

test("inspectRuntime strips ambient Node hooks and reports abort generically", async () => {
  const before = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = "--require=/synthetic-missing-module";
  try {
    assert.equal((await inspectRuntime(process.execPath)).version, process.version);
    const controller = new AbortController(); controller.abort("synthetic-private-reason");
    await assert.rejects(inspectRuntime(process.execPath, controller.signal), { name: "AbortError", message: "Runtime inspection aborted" });
  } finally {
    if (before === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = before;
  }
});

// Synthetic local executables exercise the doctor without SDK imports or downloads.
test("inspectRuntime reports old versions and sanitizes malformed/failing executable output", { skip: process.platform === "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "venice-runtime-probe-"));
  const file = join(root, "runtime");
  try {
    writeFileSync(file, '#!/bin/sh\nprintf "v22.22.2\\n"\n', { mode: 0o700 });
    assert.deepEqual(await inspectRuntime(file), { node: file, version: "v22.22.2", supported: false });
    writeFileSync(file, '#!/bin/sh\nprintf "synthetic-secret-output\\n"\n');
    await assert.rejects(inspectRuntime(file), { message: "Venice E2EE runtime version unavailable." });
    writeFileSync(file, '#!/bin/sh\nprintf "synthetic-secret-error\\n" >&2\nexit 1\n');
    await assert.rejects(inspectRuntime(file), { message: "Venice E2EE runtime inspection failed." });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
