import { constants, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { parseEnv } from "node:util";
import { isAbsolute } from "node:path";

const MAX_FILE_BYTES = 65_536;
const unavailable = () => new Error("Venice API key unavailable; check the explicit owner-only credential file or configured key.");

export function validateApiKey(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 512 || /[^\x21-\x7e]/.test(value)) {
    throw unavailable();
  }
  return value;
}

/** Explicit dotenv file only: VENICE_API_KEY=...; raw token files are not supported. */
export function readApiKeyFile(path) {
  let fd;
  try {
    if (typeof path !== "string" || !isAbsolute(path)) throw unavailable();
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > MAX_FILE_BYTES) {
      throw unavailable();
    }
    // A fixed buffer also bounds files that grow after fstat.
    const bytes = Buffer.alloc(MAX_FILE_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > MAX_FILE_BYTES) throw unavailable();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    return validateApiKey(parseEnv(text).VENICE_API_KEY);
  } catch {
    throw unavailable();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
