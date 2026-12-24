import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MAX_PROGRESS_FRAMES, MAX_REQUEST_FRAME_BYTES, STAGES, supportsNode } from './protocol.mjs';
import { execute, validatePayload } from './engine.mjs';

export function readRequestFrame(input) {
  return new Promise((resolveFrame, reject) => {
    const chunks = [];
    let size = 0;
    const finish = (error, value) => {
      input.off('data', onData); input.off('end', onEnd); input.off('error', onError);
      if (error) reject(new Error('Invalid worker input'));
      else { input.pause(); resolveFrame(value); }
    };
    const onEnd = () => finish(true);
    const onError = () => finish(true);
    const onData = (chunk) => {
      chunk = Buffer.from(chunk);
      const newline = chunk.indexOf(10);
      size += chunk.length;
      if (size > MAX_REQUEST_FRAME_BYTES) return finish(true);
      chunks.push(chunk);
      if (newline < 0) return;
      try {
        const bytes = Buffer.concat(chunks, size);
        if (newline !== chunk.length - 1) return finish(true);
        const frame = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, -1)));
        if (frame.type !== 'request' || Object.keys(frame).some(key => !['type', 'payload', 'apiKey', 'attestation'].includes(key)) ||
            typeof frame.apiKey !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(frame.apiKey)) return finish(true);
        validatePayload(frame.payload);
        finish(false, frame);
      } catch { finish(true); }
    };
    input.on('data', onData); input.once('end', onEnd); input.once('error', onError);
  });
}

async function main() {
  const controller = new AbortController();
  let stage = 'runtime', result, working = false, progressCount = 0;
  const onProgress = (next) => {
    if (!STAGES.includes(next) || progressCount >= MAX_PROGRESS_FRAMES) return;
    stage = next;
    progressCount++;
    process.stdout.write(`${JSON.stringify({ type: 'progress', stage })}\n`);
  };
  const parentGone = () => {
    controller.abort();
    // Official verifier transports own their fetches: EOF must stop the process.
    if (working) process.kill(process.pid, 'SIGTERM');
  };
  process.stdin.once('end', parentGone);
  process.stdin.once('error', parentGone);
  process.stdout.on('error', () => {
    controller.abort();
    process.kill(process.pid, 'SIGTERM');
  });
  try {
    onProgress('runtime');
    if (!supportsNode(process.versions.node)) throw new Error('Unsupported runtime');
    onProgress('request');
    const { payload, apiKey, attestation } = await readRequestFrame(process.stdin);
    working = true;
    process.stdin.on('data', parentGone);
    process.stdin.resume();
    controller.signal.throwIfAborted();
    onProgress('runtime');
    const sdk = await import('@nearai/inference-sdk/node');
    controller.signal.throwIfAborted();
    result = await execute(payload, { sdk, apiKey, signal: controller.signal, onProgress, attestation });
  } catch {
    result = { type: 'error', code: stage === 'request' ? 'protocol' : 'runtime', stage };
  }
  working = false;
  process.stdout.end(`${JSON.stringify(result)}\n`, () => process.stdin.destroy());
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  // No signal handler: parent SIGTERM terminates verification and all SDK work.
  void main().catch(() => {
    process.stdout.end('{"type":"error","code":"runtime","stage":"runtime"}\n', () => process.stdin.destroy());
  });
}
