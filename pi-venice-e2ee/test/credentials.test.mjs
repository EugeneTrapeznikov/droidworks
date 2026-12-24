import assert from "node:assert/strict";
import { chmodSync, chownSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readApiKeyFile, validateApiKey } from "../src/credentials.mjs";

const fakeKey = "synthetic-key-for-tests";

test("validateApiKey accepts only bounded visible ASCII without whitespace and never echoes input", () => {
  assert.equal(validateApiKey(fakeKey), fakeKey);
  assert.equal(validateApiKey("x".repeat(512)), "x".repeat(512));
  for (const value of [undefined, null, 1, {}, "", "x".repeat(513), "a b", "a\tb", "a\nb", "a\rb", "a\0b", "clé", "a\x7fb"]) {
    assert.throws(() => validateApiKey(value), (error) => {
      assert.equal(error.message, "Venice API key unavailable; check the explicit owner-only credential file or configured key.");
      return true;
    });
  }
});

test("readApiKeyFile requires explicit owner-only regular nonsymlink bounded dotenv", () => {
  const root = mkdtempSync(join(tmpdir(), "venice-credentials-test-"));
  const file = join(root, "key.env");
  try {
    for (const text of [`VENICE_API_KEY=${fakeKey}\n`, `# comment\nexport VENICE_API_KEY='${fakeKey}'\nOTHER=ignored\n`, `VENICE_API_KEY="${fakeKey}"\n`]) {
      writeFileSync(file, text, { mode: 0o600 });
      assert.equal(readApiKeyFile(file), fakeKey);
    }
    for (const mode of [0o644, 0o640, 0o606, 0o601]) {
      chmodSync(file, mode);
      assert.throws(() => readApiKeyFile(file), /API key unavailable/);
    }
    chmodSync(file, 0o600);
    const previous = process.cwd();
    try {
      process.chdir(root);
      assert.throws(() => readApiKeyFile("key.env"), /API key unavailable/);
    } finally { process.chdir(previous); }
    const link = join(root, "link.env"); symlinkSync(file, link);
    const directory = join(root, "directory"); mkdirSync(directory, { mode: 0o700 });
    for (const path of [undefined, "", join(root, "missing"), directory, link]) {
      assert.throws(() => readApiKeyFile(path), /API key unavailable/);
    }
    for (const text of [fakeKey, "OTHER=value", "VENICE_API_KEY=", 'VENICE_API_KEY="a b"', `VENICE_API_KEY=${"a".repeat(513)}`, "x".repeat(65_537), Buffer.from([0xff])]) {
      writeFileSync(file, text);
      assert.throws(() => readApiKeyFile(file), /API key unavailable/);
    }
    writeFileSync(file, `VENICE_API_KEY=${fakeKey}\n`);
    if (process.getuid?.() === 0) {
      chownSync(file, 1, 1);
      assert.throws(() => readApiKeyFile(file), /API key unavailable/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
