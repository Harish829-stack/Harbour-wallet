// Audit A4: storage.local must be pinned to trusted extension contexts at worker boot (content scripts may not read or write it).
// Behaviour verified in real Chromium 153: a content script gets "Access to storage is not allowed from this context" after boot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const sw = fs.readFileSync(new URL('../src/background/index.ts', import.meta.url), 'utf8');
test('worker pins storage.local and storage.session to TRUSTED_CONTEXTS', () => {
  assert.match(sw, /setAccessLevel/); assert.match(sw, /\{ accessLevel: 'TRUSTED_CONTEXTS' \}/);
  assert.match(sw, /restrictArea\('session'\);/); assert.match(sw, /restrictArea\('local'\);/);
});
test('I-01: a refused or missing setAccessLevel is logged as a security event, never swallowed', () => {
  const body = sw.slice(sw.indexOf('const restrictArea'), sw.indexOf("restrictArea('session');"));
  assert.ok(body.length > 0, 'restrictArea defined before use');
  assert.match(body, /typeof f !== 'function'\) \{ logError\(`security:/, 'API missing -> logged');
  assert.match(body, /\.catch\(\(e: unknown\) => logError\(`security:/, 'rejected promise -> logged');
  assert.match(body, /catch \(e\) \{ logError\(`security:/, 'synchronous throw -> logged');
  assert.doesNotMatch(sw, /setAccessLevel[^\n]*\.catch\(\(\) => \{\}\)/, 'no silent catch');
});
test('content script and inpage never touch extension storage', () => {
  for (const dir of ['../src/content/', '../src/inpage/']) for (const f of fs.readdirSync(new URL(dir, import.meta.url)).filter((n) => /\.tsx?$/.test(n))) {
    assert.doesNotMatch(fs.readFileSync(new URL(dir + f, import.meta.url), 'utf8'), /storage\.(local|sync|session)|core\/storage/, f);
  }
});
