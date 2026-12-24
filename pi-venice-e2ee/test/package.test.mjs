import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');

test('public manifest declares a narrow Pi package and direct runtime dependencies', () => {
  assert.equal(manifest.name, 'pi-venice-e2ee');
  // The released version must be the newest changelog heading, so a bump cannot ship undocumented.
  assert.match(manifest.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  assert.equal(manifest.version, changelog.match(/^## (\S+)$/m)?.[1]);
  assert.notEqual(manifest.private, true);
  assert.equal(manifest.license, 'MIT');
  assert.ok(manifest.keywords.includes('pi-package'));
  assert.deepEqual(manifest.pi.extensions, ['./src/index.ts']);
  assert.deepEqual(manifest.dependencies, { '@nearai/inference-sdk': '0.5.0', openai: '7.72.0' });
  assert.equal(manifest.peerDependencies['@earendil-works/pi-ai'], '*');
  assert.equal(manifest.peerDependencies['@earendil-works/pi-coding-agent'], '*');
  assert.ok(!Object.keys(manifest.dependencies).some(name => name.startsWith('@earendil-works/')));
  assert.ok(!manifest.scripts.postinstall && !manifest.scripts.install && !manifest.scripts.preinstall);
  assert.deepEqual(manifest.files, ['src/', 'README.md', 'LICENSE', 'SECURITY.md', 'CHANGELOG.md', 'THIRD-PARTY-NOTICES.md']);
});

test('publication includes security guidance and applicable license notices', () => {
  for (const name of ['README.md', 'LICENSE', 'SECURITY.md', 'CHANGELOG.md', 'THIRD-PARTY-NOTICES.md']) {
    assert.ok(readFileSync(root + name, 'utf8').length > 100, name);
  }
  const security = readFileSync(root + 'SECURITY.md', 'utf8');
  assert.match(security, /(?:software|deployment)\/weights allowlist/);
  assert.match(security, /provider_tee/);
  assert.match(security, /private.*pipe/);
});
