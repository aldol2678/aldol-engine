// Self test: hostile and malformed arguments.
// Every public function is called with junk in every argument position and in every option. The only
// outcomes allowed are a normal return or a GeoError (a failed Result for the functions that return
// Results): a TypeError or RangeError that escapes from the library is a failure, and so is E_INTERNAL.
// No getter, coercion hook or `get`/`has` trap handed in by the caller may be executed, and nothing that
// was valid before may be changed by the junk.
// What this cannot show: a Proxy necessarily has its reflection traps (getOwnPropertyDescriptor, ownKeys,
// getPrototypeOf) called when it is inspected. Those are only required to end in a GeoError.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../../src/index.mjs';
import { fixture } from '../fixtures/meshes.mjs';
import { hierarchyDigest } from '../fixtures/digest.mjs';
import { sameArray } from '../fixtures/oracles.mjs';

const CODES = new Set(Object.values(L.ErrorCode));
const hooks = { called: 0 };
const hook = () => { hooks.called++; return 1; };

// Fresh junk for every call: some of it is consumed (detached buffers) and none of it may be shared.
function junkList() {
  const detached = new Uint8Array(new ArrayBuffer(16));
  detached.buffer.transfer();
  const detachedFloats = new Float32Array(new ArrayBuffer(48));
  detachedFloats.buffer.transfer();
  const detachedInts = new Uint32Array(new ArrayBuffer(24));
  detachedInts.buffer.transfer();
  const revocable = Proxy.revocable({}, {});
  revocable.revoke();
  const withGetter = [1, 2, 3];
  Object.defineProperty(withGetter, 1, { get: hook, enumerable: true });
  const ownLength = new Uint8Array(8);
  Object.defineProperty(ownLength, 'length', { get: hook });
  class Liar extends Float32Array { get length() { return hook(); } get buffer() { hook(); return new ArrayBuffer(0); } slice() { hook(); return this; } set() { hook(); } }
  class LiarU8 extends Uint8Array { get length() { return hook(); } slice() { hook(); return this; } set() { hook(); } }
  class LiarU32 extends Uint32Array { get length() { return hook(); } }
  const accessors = {};
  for (const k of ['copy', 'nx', 'nz', 'seed', 'n', 'position', 'rotation', 'budgetBytes', 'loader', 'mesh', 'errorThresholdPx', 'maxClusterTriangles', 'formatVersion', 'vertexCount', 'positions', 'length', '0']) {
    Object.defineProperty(accessors, k, { get: hook, enumerable: true });
  }
  return [
    ['undefined', undefined], ['null', null], ['true', true], ['false', false],
    ['0', 0], ['-0', -0], ['-1', -1], ['1.5', 1.5], ['NaN', NaN], ['Infinity', Infinity], ['-Infinity', -Infinity],
    ['2^53', 2 ** 53], ['1e308', 1e308], ['5e-324', 5e-324], ['2^32', 2 ** 32], ['bigint', 1n],
    ['empty string', ''], ['string', 'x'], ['numeric string', '3'], ['symbol', Symbol('s')], ['function', () => 0],
    ['empty array', []], ['array', [1, 2, 3]], ['array of 9', [1, 0, 0, 0, 1, 0, 0, 0, 1]], ['nested array', [[0, 0, 0]]], ['sparse array', [, , 1]],
    ['array of junk', [null, 'x', {}, NaN]], ['array with a getter', withGetter], ['array-like', { length: 3, 0: 0, 1: 1, 2: 2 }],
    ['empty object', {}], ['null-prototype object', Object.create(null)], ['object with accessors', accessors],
    ['object with a symbol key', { [Symbol('k')]: 1 }], ['object with an unknown key', { definitelyNotAnOption: 1 }],
    ['coercion hooks', { valueOf: hook, toString: hook, [Symbol.toPrimitive]: hook }],
    ['class instance', new (class Thing { constructor() { this.copy = true; } })()],
    ['date', new Date(0)], ['regexp', /x/], ['map', new Map([[0, 0]])], ['set', new Set([0])], ['error', new Error('x')],
    ['array buffer', new ArrayBuffer(8)], ['shared array buffer', new SharedArrayBuffer(8)], ['data view', new DataView(new ArrayBuffer(8))],
    ['empty bytes', new Uint8Array(0)], ['bytes', new Uint8Array(64)], ['bytes 0xff', new Uint8Array(64).fill(0xff)],
    ['nine floats', new Float32Array(9)], ['three ints', new Uint32Array(3)], ['doubles', new Float64Array(4)], ['int32', new Int32Array(2)], ['uint16', new Uint16Array(6)],
    ['shared bytes', new Uint8Array(new SharedArrayBuffer(64))], ['shared floats', new Float32Array(new SharedArrayBuffer(36))],
    ['resizable bytes', new Uint8Array(new ArrayBuffer(8, { maxByteLength: 64 }))], ['detached bytes', detached], ['detached floats', detachedFloats], ['detached ints', detachedInts],
    ['typed array with an own length getter', ownLength],
    ['lying Float32Array subclass', new Liar(9)], ['lying Uint8Array subclass', new LiarU8(64)], ['lying Uint32Array subclass', new LiarU32(3)],
    ['proxy with get/has traps', new Proxy({}, { get: hook, has: hook })],
    ['array proxy with a get trap', new Proxy([1, 2, 3], { get: hook })],
    ['proxy whose reflection throws', new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('trap'); }, ownKeys() { throw new Error('trap'); }, getPrototypeOf() { throw new Error('trap'); } })],
    ['array proxy whose reflection throws', new Proxy([1], { getOwnPropertyDescriptor() { throw new Error('trap'); } })],
    ['revoked proxy', revocable.proxy],
    ['frozen object', Object.freeze({ a: 1 })],
  ];
}
const JUNK_COUNT = junkList().length;

const problems = [];
let calls = 0, rejected = 0, accepted = 0;
const describe = (label, e) => `${label}: ${e === null || typeof e !== 'object' ? String(e) : `${e.constructor && e.constructor.name}: ${e.message}`}`;
// A function that throws GeoError for bad input.
function mayThrow(label, fn) {
  calls++;
  try {
    fn();
    accepted++;
  } catch (e) {
    if (!(e instanceof L.GeoError)) return problems.push(describe(label, e));
    if (!CODES.has(e.code) || typeof e.reason !== 'string' || e.reason === '') return problems.push(`${label}: malformed GeoError ${e.code}:${e.reason}`);
    if (e.code === L.ErrorCode.INTERNAL) return problems.push(`${label}: E_INTERNAL ${e.reason}`);
    rejected++;
  }
}
// A function that never throws for bad input: it returns a frozen Result.
function resultOnly(label, fn) {
  calls++;
  let r;
  try {
    r = fn();
  } catch (e) {
    return problems.push(describe(`${label} threw`, e));
  }
  if (r === null || typeof r !== 'object' || !Object.isFrozen(r) || typeof r.ok !== 'boolean') return problems.push(`${label}: not a frozen Result`);
  if (r.ok) return accepted++;
  if (!Object.isFrozen(r.error) || !CODES.has(r.error.code) || typeof r.error.reason !== 'string' || r.error.reason === '') return problems.push(`${label}: malformed error`);
  if (r.error.code === L.ErrorCode.INTERNAL) return problems.push(`${label}: E_INTERNAL ${r.error.reason}`);
  rejected++;
}
// Calls target(...args) with junk in every position, and with junk as the value of every option key.
function attack(run, name, makeArgs, call, optionSpec = {}) {
  const arity = makeArgs().length;
  for (let pos = 0; pos < arity; pos++) {
    for (let j = 0; j < JUNK_COUNT; j++) {
      const args = makeArgs();
      const [jn, jv] = junkList()[j];
      args[pos] = jv;
      run(`${name} arg${pos}=<${jn}>`, () => call(...args));
    }
  }
  for (const [posText, keys] of Object.entries(optionSpec)) {
    const pos = Number(posText);
    for (const key of keys) {
      for (let j = 0; j < JUNK_COUNT; j++) {
        const args = makeArgs();
        const [jn, jv] = junkList()[j];
        args[pos] = { ...(args[pos] === undefined ? {} : args[pos]), [key]: jv };
        run(`${name} arg${pos}.${key}=<${jn}>`, () => call(...args));
      }
    }
  }
}
function finish(t, what) {
  t.diagnostic(`${what}: ${calls} calls so far, ${rejected} rejected, ${accepted} accepted (the junk happened to be valid there), ${problems.length} problems`);
  assert.deepEqual(problems.slice(0, 12), [], `${problems.length} calls misbehaved`);
  assert.equal(hooks.called, 0, 'a getter, a coercion hook or a get/has trap of the caller was executed');
}

const quad = () => [new Float32Array([0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1]), new Uint32Array([0, 2, 1, 0, 3, 2])];
const view = () => L.createView({ position: [8, 30, 8], forward: [0, -1, 0], up: [0, 0, 1] });

test('predicates answer false for anything that is not theirs', () => {
  for (const [name, value] of junkList()) {
    for (const is of [L.isMesh, L.isHierarchy, L.isPageTable, L.isStreamingCache]) assert.equal(is(value), false, `${is.name || 'predicate'}(${name})`);
  }
  // a look-alike is not the real thing
  const { mesh, hierarchy } = fixture('grid');
  assert.equal(L.isMesh({ ...mesh }), false);
  assert.equal(L.isHierarchy({ ...hierarchy }), false);
  assert.equal(L.isMesh(Object.create(mesh)), false);
  assert.equal(hooks.called, 0);
});

test('meshes and procedural generators survive junk in every argument and option', (t) => {
  const { mesh } = fixture('grid');
  attack(mayThrow, 'createMesh', () => [...quad(), {}], (p, i, o) => L.createMesh(p, i, o), { 2: ['copy'] });
  attack(resultOnly, 'validateMesh', () => [mesh, {}], (m, o) => L.validateMesh(m, o), { 1: ['manifold', 'maxVertices', 'maxTriangles'] });
  attack(mayThrow, 'validateMeshOrThrow', () => [mesh, {}], (m, o) => L.validateMeshOrThrow(m, o), { 1: ['manifold', 'maxVertices', 'maxTriangles'] });
  attack(mayThrow, 'makeRng', () => [1], (s) => L.makeRng(s));
  attack(mayThrow, 'rng.int', () => [5], (n) => L.makeRng(1).int(n));
  attack(mayThrow, 'makeGrid', () => [{ nx: 2, nz: 2 }], (o) => L.makeGrid(o), { 0: ['nx', 'nz', 'sizeX', 'sizeZ'] });
  attack(mayThrow, 'makeTerrain', () => [{ nx: 4, nz: 4 }], (o) => L.makeTerrain(o), { 0: ['nx', 'nz', 'sizeX', 'sizeZ', 'seed', 'amplitude', 'octaves', 'featureCells'] });
  attack(mayThrow, 'makeSphere', () => [{ n: 2 }], (o) => L.makeSphere(o), { 0: ['n', 'radius', 'seed', 'roughness', 'featureCells'] });
  attack(mayThrow, 'makeBuilding', () => [{ bays: 1, floors: 1, segmentsPerBay: 4, segmentsPerFloor: 4 }], (o) => L.makeBuilding(o),
    { 0: ['seed', 'bays', 'floors', 'segmentsPerBay', 'segmentsPerFloor', 'width', 'height', 'depth'] });
  finish(t, 'mesh');
});

test('the builder, the verifier and the cut check survive junk in every argument and option', (t) => {
  const { mesh, hierarchy: h } = fixture('grid');
  const before = hierarchyDigest(h);
  const small = () => L.createMesh(...quad());
  attack(mayThrow, 'buildHierarchy', () => [small(), {}], (m, o) => L.buildHierarchy(m, o),
    { 1: ['maxClusterTriangles', 'maxGroupClusters', 'simplifyRatio', 'acceptRatio', 'maxStuckRounds', 'sourceTriangleMap', 'copyPositions'] });
  attack(resultOnly, 'verifyHierarchy', () => [h, {}], (x, o) => L.verifyHierarchy(x, o), { 1: ['mesh', 'checkGeometry', 'checkLocks'] });
  attack(mayThrow, 'verifyHierarchyOrThrow', () => [h, {}], (x, o) => L.verifyHierarchyOrThrow(x, o), { 1: ['mesh', 'checkGeometry', 'checkLocks'] });
  attack(mayThrow, 'adoptHierarchy', () => [h, {}], (x, o) => L.adoptHierarchy(x, o), { 1: ['mesh', 'checkGeometry', 'checkLocks'] });
  // junk in every field of a hierarchy-shaped object
  const fields = Object.keys(h).filter((k) => k !== 'stats' && k !== 'aabb');
  for (const key of fields) {
    for (let j = 0; j < JUNK_COUNT; j++) {
      const [jn, jv] = junkList()[j];
      const parts = { ...h, [key]: jv };
      resultOnly(`verifyHierarchy {${key}: <${jn}>}`, () => L.verifyHierarchy(parts));
      mayThrow(`adoptHierarchy {${key}: <${jn}>}`, () => L.adoptHierarchy(parts));
    }
  }
  const all = Uint32Array.from(h.rootClusters);
  attack(resultOnly, 'checkCut', () => [h, all], (x, ids) => L.checkCut(x, ids));
  attack(mayThrow, 'checkCutOrThrow', () => [h, all], (x, ids) => L.checkCutOrThrow(x, ids));
  attack(mayThrow, 'createSelector', () => [h], (x) => L.createSelector(x));
  finish(t, 'hierarchy');
  assert.equal(hierarchyDigest(h), before, 'the hierarchy was changed by the junk');
  assert.ok(L.verifyHierarchy(h, { mesh }).ok);
});

test('views, transforms, selection and scenes survive junk in every argument and option', (t) => {
  const { hierarchy: h } = fixture('grid');
  attack(mayThrow, 'createView', () => [{ position: [0, 5, 0], forward: [0, -1, 0], up: [0, 0, 1] }], (o) => L.createView(o),
    { 0: ['position', 'forward', 'up', 'cotHalfFovY', 'aspect', 'near', 'far', 'viewportHeight'] });
  attack(mayThrow, 'createTransform', () => [{}], (o) => L.createTransform(o), { 0: ['rotation', 'scale', 'translation'] });
  const selector = L.createSelector(h);
  const reference = selector.select(view(), { errorThresholdPx: 0.5 });
  attack(mayThrow, 'selector.select', () => [view(), { errorThresholdPx: 0.5 }], (v, o) => selector.select(v, o),
    { 1: ['errorThresholdPx', 'transform', 'residency', 'frustumCull', 'coneCull', 'mode'] });
  attack(mayThrow, 'createScene', () => [h, [L.IDENTITY_TRANSFORM]], (x, list) => L.createScene(x, list));
  for (let j = 0; j < JUNK_COUNT; j++) {
    const [jn, jv] = junkList()[j];
    mayThrow(`createScene [<${jn}>]`, () => L.createScene(h, [jv]));
    mayThrow(`createScene [identity, <${jn}>]`, () => L.createScene(h, [L.IDENTITY_TRANSFORM, jv]));
  }
  const scene = L.createScene(h, [L.IDENTITY_TRANSFORM, L.createTransform({ translation: [40, 0, 0] })]);
  attack(mayThrow, 'scene.select', () => [view(), {}], (v, o) => scene.select(v, o),
    { 1: ['errorThresholdPx', 'frustumCull', 'coneCull', 'mode', 'collect', 'cache'] });
  finish(t, 'selection');
  // the selector still gives the answer it gave before the junk
  const again = selector.select(view(), { errorThresholdPx: 0.5 });
  assert.ok(sameArray(again.clusters, reference.clusters) && again.triangles === reference.triangles);
});

test('pages and the streaming cache survive junk in every argument and option', (t) => {
  const { hierarchy: h } = fixture('terrain');
  const table = L.buildPageTable(h);
  attack(mayThrow, 'buildPageTable', () => [h], (x) => L.buildPageTable(x));
  attack(mayThrow, 'pageClusterList', () => [table, 0], (x, p) => L.pageClusterList(x, p));
  attack(mayThrow, 'encodePage', () => [table, 0], (x, p) => L.encodePage(x, p));
  attack(resultOnly, 'decodePage', () => [L.encodePage(table, 0)], (b) => L.decodePage(b));
  attack(mayThrow, 'decodePageOrThrow', () => [L.encodePage(table, 0)], (b) => L.decodePageOrThrow(b));
  const good = (p) => L.encodePage(table, p);
  attack(mayThrow, 'createStreamingCache', () => [table, { budgetBytes: table.totalBytes, loader: good }], (x, o) => L.createStreamingCache(x, o),
    { 1: ['budgetBytes', 'loader', 'maxLoadsPerFrame', 'verifyLoads', 'evictBeforeLoad'] });

  const cache = L.createStreamingCache(table, { budgetBytes: table.totalBytes, loader: good });
  const first = Array.from({ length: table.pageCount }, (_, p) => p).filter((p) => p !== table.rootPage && !cache.isResident(p)
    && Array.from(table.parents.subarray(table.parentOffset[p], table.parentOffset[p + 1])).every((q) => q === table.rootPage))[0];
  const residentBefore = cache.residency();
  // outside a frame: every frame method is a protocol error, the read-only ones answer
  attack(mayThrow, 'cache.reportUse (no frame)', () => [[0]], (x) => cache.reportUse(x));
  attack(mayThrow, 'cache.request (no frame)', () => [first, 1], (p, pr) => cache.request(p, pr));
  attack(mayThrow, 'cache.residency', () => [new Uint8Array(table.pageCount)], (out) => cache.residency(out));
  for (const [name, value] of junkList()) {
    assert.equal(cache.isResident(value), false, `isResident(${name})`);
    assert.equal(cache.pageData(value), null, `pageData(${name})`);
  }
  // inside a frame
  cache.beginFrame();
  attack(mayThrow, 'cache.reportUse', () => [[table.rootPage]], (x) => cache.reportUse(x));
  for (let j = 0; j < JUNK_COUNT; j++) {
    const [jn, jv] = junkList()[j];
    mayThrow(`cache.reportUse [<${jn}>]`, () => cache.reportUse([jv, table.rootPage, jv]));
    calls += 2;
    const a = cache.request(jv, 1), b = cache.request(first, jv);
    // 0 and -0 are real page ids (a page that cannot be loaded yet); everything else is not a page at all
    const expectedA = jv === 0 ? 'R_PARENT_NOT_RESIDENT' : 'R_PAGE_RANGE';
    if (a.status !== 'REJECTED' || a.reason !== expectedA) problems.push(`request(<${jn}>, 1) -> ${a.status}:${a.reason}`);
    else rejected++;
    // undefined means "the default priority"; a finite number >= 0 is a priority; the rest is refused
    if (jv === undefined || (typeof jv === 'number' && Number.isFinite(jv) && jv >= 0)) {
      if (b.status !== 'QUEUED') problems.push(`request(page, ${jn}) -> ${b.status}:${b.reason}`); else accepted++;
    } else if (b.status !== 'REJECTED' || b.reason !== 'R_PRIORITY') problems.push(`request(page, <${jn}>) -> ${b.status}:${b.reason}`);
    else rejected++;
  }
  const summary = cache.endFrame();
  assert.deepEqual([summary.requested, summary.loaded, summary.failed], [1, 1, 0]);
  residentBefore[first] = 1;
  assert.ok(sameArray(cache.residency(), residentBefore), 'junk requests changed what is resident');
  assert.ok(cache.checkInvariants());

  // a loader that answers with junk: every load fails, nothing is admitted, the cache stays consistent
  let answer;
  const hostile = L.createStreamingCache(table, { budgetBytes: table.totalBytes, loader: (p) => (p === table.rootPage ? good(p) : answer) });
  for (let j = 0; j < JUNK_COUNT; j++) {
    answer = junkList()[j][1];
    hostile.beginFrame();
    hostile.request(first, 1);
    const r = hostile.endFrame();
    calls++;
    if (r.failed !== 1 || r.loaded !== 0 || hostile.isResident(first)) problems.push(`loader answering <${junkList()[j][0]}> was not refused`);
    else rejected++;
  }
  assert.equal(hostile.stats().loadFailures, JUNK_COUNT);
  assert.ok(hostile.checkInvariants());
  // a genuine page handed over in a lying subclass is still read through the real typed-array getters
  class Evil extends Uint8Array { get length() { return hook(); } slice() { hook(); return new Uint8Array(1); } subarray() { hook(); return this; } }
  answer = Evil.from(good(first));
  hostile.beginFrame();
  hostile.request(first, 1);
  assert.equal(hostile.endFrame().loaded, 1);
  assert.ok(sameArray(hostile.pageData(first), good(first)));
  finish(t, 'streaming');
});

test('polluted prototypes do not change what the library reads', () => {
  const { mesh } = fixture('grid');
  const expected = hierarchyDigest(L.buildHierarchy(mesh));
  const expectedView = L.createView({ position: [1, 2, 3] });
  const polluted = { maxClusterTriangles: 4, copy: 'yes', nx: -5, budgetBytes: -1, position: 'nowhere', mode: 'bogus', checkLocks: 'no', definitelyNotAnOption: 1 };
  let digest, viewOk, gridOk, hole;
  try {
    for (const [k, v] of Object.entries(polluted)) Object.defineProperty(Object.prototype, k, { value: v, configurable: true, writable: true, enumerable: false });
    Object.defineProperty(Object.prototype, 'seed', { get: hook, configurable: true });
    // (a getter here would break Array.prototype.push for every program, so a value is planted instead)
    Object.defineProperty(Array.prototype, '1', { value: 2, configurable: true, writable: true });
    digest = hierarchyDigest(L.buildHierarchy(mesh, {}));
    viewOk = L.createView({ position: [1, 2, 3] }).position.join() === expectedView.position.join();
    gridOk = L.makeGrid({ nx: 2, nz: 2 }).triangleCount === 8 && L.makeTerrain({ nx: 2, nz: 2 }).triangleCount === 8;
    // a hole is read as a hole (undefined), not through Array.prototype
    try { L.createView({ position: [1, , 3] }); hole = 'accepted'; } catch (e) { hole = e instanceof L.GeoError ? e.reason : String(e); }
  } finally {
    for (const k of Object.keys(polluted)) delete Object.prototype[k];
    delete Object.prototype.seed;
    delete Array.prototype[1];
  }
  assert.equal(digest, expected);
  assert.ok(viewOk && gridOk);
  assert.equal(hole, 'C_NONFINITE');
  assert.equal(hooks.called, 0);
});

test('memory the caller keeps a handle on: what is and is not protected', () => {
  // createMesh() wraps caller memory, so the content is checked again by everything that depends on it
  const [p, i] = quad();
  const mesh = L.createMesh(p, i);
  assert.ok(L.validateMesh(mesh).ok);
  p[4] = NaN;
  assert.equal(L.validateMesh(mesh).error.reason, 'M_NONFINITE');
  assert.throws(() => L.buildHierarchy(mesh), (e) => e instanceof L.GeoError && e.reason === 'M_NONFINITE');
  p[4] = 0;
  i[0] = 99;
  assert.throws(() => L.buildHierarchy(mesh), (e) => e instanceof L.GeoError && e.code === L.ErrorCode.BAD_MESH);
  i[0] = 0;
  // { copy: true } and the default copyPositions make the result independent of the caller's arrays
  const copied = L.createMesh(p, i, { copy: true });
  const h = L.buildHierarchy(mesh);
  p.fill(NaN); i.fill(7);
  assert.ok(L.validateMesh(copied).ok);
  assert.ok(L.verifyHierarchy(h).ok, 'the hierarchy must not share the positions of the mesh by default');
  // The arrays of a hierarchy are typed arrays and cannot be frozen. Scribbling on them is NOT prevented;
  // it is detected by running the verifier again (documented limitation, see HOLD ledger).
  const victim = L.buildHierarchy(fixture('terrain').mesh);
  assert.ok(Object.isFrozen(victim) && L.verifyHierarchy(victim).ok);
  victim.groupError[0] = -1;
  assert.equal(L.verifyHierarchy(victim).error.reason, 'H_ERROR_RANGE');
});
