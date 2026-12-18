// Self test: properties of the source text itself.
//  - src/ is self-contained: relative imports inside src/ only, no node: modules, no clock, no random
//    source, no trigonometry or other math whose rounding may differ between platforms, no dynamic code.
//  - The package does not depend on the M0.1 render-backend lab, on M0.1B or on the engine: none of their
//    identifiers or paths appear in any code file, and no import leaves the package.
//  - The public surface is exactly the list below.
// The forbidden words are assembled from pieces so that this file does not match itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve, sep } from 'node:path';
import * as L from '../../src/index.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const walk = (dir) => readdirSync(dir).sort().flatMap((name) => {
  const full = join(dir, name);
  return statSync(full).isDirectory() ? walk(full) : [full];
});
const codeFiles = (dir) => walk(join(ROOT, dir)).filter((f) => /\.(mjs|js|cjs|sh|json)$/.test(f));
const rel = (f) => relative(ROOT, f).split(sep).join('/');
// Removes // and /* */ comments. String and template contents are kept: a forbidden word inside a string
// is still reported, which is the stricter choice.
function stripComments(text) {
  let out = '', i = 0, quote = '';
  while (i < text.length) {
    const c = text[i], d = text[i + 1];
    if (quote) {
      out += c;
      if (c === '\\') { out += d; i += 2; continue; }
      if (c === quote) quote = '';
      i++;
    } else if (c === '"' || c === "'" || c === '`') { quote = c; out += c; i++; }
    else if (c === '/' && d === '/') { while (i < text.length && text[i] !== '\n') i++; }
    else if (c === '/' && d === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i += 2; }
    else { out += c; i++; }
  }
  return out;
}
const importsOf = (text) => [...text.matchAll(/(?:^|[\s;])(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|(?:^|[\s;])import\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1] || m[2] || m[3]);

test('src/ imports nothing but its own files', () => {
  const files = codeFiles('src');
  assert.ok(files.length >= 16, 'src/ looks incomplete');
  let count = 0;
  for (const f of files) {
    for (const spec of importsOf(stripComments(readFileSync(f, 'utf8')))) {
      count++;
      assert.match(spec, /^\.\/[a-z0-9]+\.mjs$/, `${rel(f)} imports ${spec}`);
      assert.ok(files.includes(join(dirname(f), spec)), `${rel(f)} imports a file that does not exist: ${spec}`);
    }
  }
  assert.ok(count > 30, 'the import scanner found too little to be trusted');
});

test('src/ uses no clock, no random source, no platform math and no dynamic code', () => {
  const allowedMath = new Set(['abs', 'ceil', 'floor', 'imul', 'max', 'min', 'round', 'sqrt']);
  const forbidden = ['Da' + 'te', 'perfor' + 'mance', 'pro' + 'cess', 'requ' + 'ire', 'global' + 'This', 'set' + 'Timeout', 'set' + 'Interval', 'queue' + 'Microtask',
    'fe' + 'tch', 'ev' + 'al', 'Web' + 'Assembly', 'Atom' + 'ics', 'Work' + 'er', 'navig' + 'ator', 'win' + 'dow', 'docu' + 'ment', 'In' + 'tl', 'cry' + 'pto',
    'XML' + 'HttpRequest', 'Web' + 'Socket', 'local' + 'Storage', 'Buf' + 'fer', 'cons' + 'ole', 'GPU', 'WebGL', 'canvas'];
  const mathUsed = new Set();
  for (const f of codeFiles('src')) {
    const code = stripComments(readFileSync(f, 'utf8'));
    for (const m of code.matchAll(/\bMath\.([A-Za-z0-9_]+)/g)) {
      mathUsed.add(m[1]);
      assert.ok(allowedMath.has(m[1]), `${rel(f)} uses Math.${m[1]}`);
    }
    for (const word of forbidden) assert.ok(!new RegExp(`(^|[^A-Za-z0-9_$#.])${word}\\b`).test(code), `${rel(f)} mentions ${word}`);
    assert.ok(!/\bnew\s+Function\b|\bFunction\s*\(/.test(code), `${rel(f)} builds code at run time`);
    assert.ok(!/\bimport\s*\(/.test(code), `${rel(f)} uses a dynamic import`);
    assert.ok(!/\basync\b|\bawait\b|\bPromise\b/.test(code), `${rel(f)} is asynchronous`);
  }
  assert.deepEqual([...mathUsed].sort(), [...allowedMath].sort(), 'the list of allowed Math functions is out of date');
});

test('no code file refers to the earlier backend-contract lab, to its follow-up or to the engine', () => {
  const words = ['Renderer' + 'Backend', 'Render' + 'Frame', 'render' + '-backend', 'RENDER' + '_BACKEND', 'aldol-engine-next-' + 'm0', 'm0' + '.1', 'M0' + '.1', 'm01' + 'b',
    'aldol' + '.js', 'Asset' + 'Factory', 'asset' + '-factory', 'Asset' + '_factory', 'World' + 'Forge', 'src/' + 'core', 'aldol' + '2678'];
  const dirs = ['src', 'examples', 'tools', 'tests'];
  let scanned = 0;
  for (const dir of dirs) {
    for (const f of codeFiles(dir)) {
      const raw = readFileSync(f, 'utf8');
      scanned++;
      // comments may explain what the lab is not connected to; code and strings may not name it
      const code = /\.(mjs|js|cjs)$/.test(f) ? stripComments(raw) : raw;
      for (const word of words) assert.ok(!code.includes(word), `${rel(f)} mentions ${word}`);
      if (!/\.(mjs|js|cjs)$/.test(f)) continue;
      for (const spec of importsOf(code)) {
        if (spec.startsWith('node:')) {
          assert.ok(dir !== 'src', `${rel(f)} imports ${spec}`);
          assert.ok(['node:test', 'node:assert/strict', 'node:fs', 'node:path', 'node:url', 'node:crypto', 'node:child_process', 'node:os', 'node:v8'].includes(spec), `${rel(f)} imports ${spec}`);
          continue;
        }
        assert.ok(spec.startsWith('./') || spec.startsWith('../'), `${rel(f)} imports the bare module ${spec}`);
        const target = resolve(dirname(f), spec);
        assert.ok(target.startsWith(ROOT + sep), `${rel(f)} imports a file outside the package: ${spec}`);
      }
    }
  }
  assert.ok(scanned > 30, 'too few files were scanned');
});

test('the package has no dependencies and declares itself a private ES module', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'bundledDependencies', 'bin']) assert.equal(pkg[k], undefined, `package.json has ${k}`);
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.private, true);
  for (const [name, cmd] of Object.entries(pkg.scripts)) assert.match(cmd, /^(node|bash) [A-Za-z0-9_./* -]+$/, `script ${name} does more than run a local file`);
  for (const lock of ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'node_modules']) assert.throws(() => statSync(join(ROOT, lock)), `${lock} exists`);
});

test('the public surface is exactly the documented list', () => {
  const expected = ['BOUNDS_STRIDE', 'CONE_DISABLED', 'ErrorCode', 'FORMAT_VERSION', 'GeoError', 'HIERARCHY_DEFAULTS', 'IDENTITY_TRANSFORM', 'LAB_VERSION', 'LIMITS',
    'PAGE_HEADER_BYTES', 'PAGE_MAGIC', 'RequestStatus', 'adoptHierarchy', 'buildHierarchy', 'buildPageTable', 'checkCut', 'checkCutOrThrow', 'createMesh', 'createScene',
    'createSelector', 'createStreamingCache', 'createTransform', 'createView', 'decodePage', 'decodePageOrThrow', 'encodePage', 'isHierarchy', 'isMesh', 'isPageTable',
    'isStreamingCache', 'makeBuilding', 'makeGrid', 'makeRng', 'makeSphere', 'makeTerrain', 'pageClusterList', 'validateMesh', 'validateMeshOrThrow', 'verifyHierarchy',
    'verifyHierarchyOrThrow'];
  assert.deepEqual(Object.keys(L).sort(), expected);
  for (const k of ['ErrorCode', 'LIMITS', 'HIERARCHY_DEFAULTS', 'RequestStatus', 'IDENTITY_TRANSFORM']) assert.ok(Object.isFrozen(L[k]), `${k} is not frozen`);
  assert.equal(L.LAB_VERSION, JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version);
});
