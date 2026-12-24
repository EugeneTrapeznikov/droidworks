import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'pi-e2ee-package-'));
try {
  const env = { PATH: process.env.PATH, HOME: join(scratch, 'home'), LANG: 'en_US.UTF-8', NPM_CONFIG_USERCONFIG: '/dev/null' };
  mkdirSync(env.HOME, { recursive: true });
  const run = (command, args, cwd = root) => execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 });
  const packed = JSON.parse(run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', scratch]))[0];
  for (const file of packed.files) {
    assert.ok(file.path === 'package.json' || /^(?:README\.md|LICENSE|SECURITY\.md|CHANGELOG\.md|THIRD-PARTY-NOTICES\.md)$/.test(file.path) || /^src\/[a-z-]+\.(?:ts|mjs)$/.test(file.path), file.path);
    assert.ok(!file.path.includes('node_modules') && !file.path.includes('.env'), file.path);
  }
  const consumer = join(scratch, 'consumer'); mkdirSync(consumer);
  run('npm', ['install', '--prefix', consumer, '--ignore-scripts', '--no-audit', '--no-fund', '--legacy-peer-deps', join(scratch, packed.filename)], consumer);
  const installed = join(consumer, 'node_modules/pi-venice-e2ee');
  const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'pi-venice-e2ee');
  for (const relative of manifest.pi.extensions) assert.ok(existsSync(join(installed, relative)));
  assert.ok(!existsSync(join(installed, 'node_modules/@earendil-works/pi-ai')));
  assert.ok(!existsSync(join(consumer, 'node_modules/@earendil-works/pi-ai')));
  let hostRoot = dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')));
  while (!existsSync(join(hostRoot, 'package.json')) || JSON.parse(readFileSync(join(hostRoot, 'package.json'), 'utf8')).name !== '@earendil-works/pi-coding-agent') {
    const parent = dirname(hostRoot); assert.notEqual(parent, hostRoot); hostRoot = parent;
  }
  const host = JSON.parse(readFileSync(join(hostRoot, 'package.json'), 'utf8'));
  const cli = join(hostRoot, typeof host.bin === 'string' ? host.bin : host.bin.pi);
  const agent = join(scratch, 'agent'); mkdirSync(agent);
  const args = [cli, '--agent-dir', agent, '--offline', '--no-session', '--no-extensions', '-e', installed, '--no-mcp', '--no-context-files', '--no-skills', '--no-prompt-templates', '--no-themes', '--list-models', 'venice-e2ee-v4'];
  const loaded = spawnSync(process.execPath, args, { cwd: scratch, env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(loaded.status, 0, 'Packed extension host must exit successfully');
  assert.doesNotMatch(loaded.stdout + loaded.stderr, /Failed to load|Error loading|extension error|TypeError|ERR_MODULE_NOT_FOUND|SyntaxError/i);
  console.log('Packed file allowlist, clean production dependency install, and isolated Pi loading passed.');
} finally { rmSync(scratch, { recursive: true, force: true }); }
