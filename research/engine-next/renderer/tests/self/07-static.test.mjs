// SELF-TEST (same author as the implementation). Not independent verification.
// Static checks on the lab sources: isolation from clocks, randomness, I/O, network and from any
// product code. Text scanning is a coarse net, complemented by the runtime check D-09.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const SRC = new URL('../../src/', import.meta.url);
const files = readdirSync(SRC).sort();
const read = (name) => readFileSync(new URL(name, SRC), 'utf8');
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1'); // comments removed

test('S-01 the source tree is exactly the documented nine modules', () => {
  assert.deepEqual(files, ['backend.mjs', 'capabilities.mjs', 'errors.mjs', 'frame.mjs', 'host.mjs', 'index.mjs', 'mock-device.mjs', 'null-renderer.mjs', 'resources.mjs']);
});

test('S-02 sources import nothing but sibling lab modules (no node:, no packages, no product code, no dynamic import)', () => {
  let imports = 0;
  for (const name of files) {
    const text = code(read(name));
    for (const m of text.matchAll(/\b(?:import|export)\b[^;'"`]*?from\s*(['"])([^'"]+)\1/g)) {
      imports++;
      assert.match(m[2], /^\.\/[a-z-]+\.mjs$/, `${name} imports ${m[2]}`);
      assert.ok(files.includes(m[2].slice(2)), `${name} imports unknown module ${m[2]}`);
    }
    assert.doesNotMatch(text, /\bimport\s*\(/, `${name} uses dynamic import`);
    assert.doesNotMatch(text, /\bimport\s*(['"])/, `${name} uses a side-effect import`);
    assert.doesNotMatch(text, /\brequire\s*\(/, `${name} uses require`);
  }
  assert.ok(imports >= 10, 'the scan really found the import statements');
});

test('S-03 sources reference no clock, timer, randomness, storage, network, process or dynamic code API', () => {
  const forbidden = [
    /\bMath\s*\.\s*random\b/, /\bDate\b/, /\bperformance\b/, /\bsetTimeout\b/, /\bsetInterval\b/, /\bsetImmediate\b/, /\brequestAnimationFrame\b/,
    /\bqueueMicrotask\b/, /\bPromise\b/, /\basync\b/, /\bawait\b/, /\bfetch\b/, /\bXMLHttpRequest\b/, /\bWebSocket\b/, /\bEventSource\b/, /\bnavigator\b/,
    /\blocalStorage\b/, /\bsessionStorage\b/, /\bindexedDB\b/, /\bdocument\b/, /\bwindow\b/, /\bglobalThis\b/, /\bprocess\b/, /\bBuffer\b/, /\bcrypto\b/,
    /\beval\b/, /\bFunction\s*\(/, /\bWebGL2?RenderingContext\b/, /\bGPU(?:Device|Adapter|CanvasContext)\b/, /\bgetContext\b/, /\bconsole\b/,
  ];
  for (const name of files) {
    const text = code(read(name));
    for (const pattern of forbidden) assert.doesNotMatch(text, pattern, `${name} matches ${pattern}`);
  }
  // control: the scanner is able to find such a token when it is present
  assert.match(code('const t = Date.now(); // comment'), /\bDate\b/);
  assert.doesNotMatch(code('const t = 1; // Date.now() only in a comment'), /\bDate\b/);
});

test('S-04 the package declares no dependencies and no install-time scripts', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'bundledDependencies']) assert.equal(pkg[field], undefined);
  assert.equal(pkg.private, true);
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) assert.equal(pkg.scripts[hook], undefined);
});
