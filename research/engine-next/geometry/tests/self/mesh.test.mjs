// Self test: indexed triangle mesh and its validation.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../../src/index.mjs';

const quadPositions = () => new Float32Array([0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1]);
const quadIndices = () => new Uint32Array([0, 2, 1, 0, 3, 2]);
const quad = () => L.createMesh(quadPositions(), quadIndices());

const throwsGeo = (fn, code, reason) => assert.throws(fn, (e) => {
  assert.ok(e instanceof L.GeoError, `expected GeoError, got ${e && e.constructor && e.constructor.name}: ${e && e.message}`);
  assert.equal(e.code, code);
  if (reason !== undefined) assert.equal(e.reason, reason);
  return true;
});
const rejects = (result, code, reason) => {
  assert.equal(result.ok, false);
  assert.equal(result.error.code, code);
  assert.equal(result.error.reason, reason);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.error));
};

test('a valid mesh is accepted and its statistics are right', () => {
  const r = L.validateMesh(quad());
  assert.equal(r.ok, true);
  assert.deepEqual({ ...r.value, aabb: [...r.value.aabb] }, { vertexCount: 4, triangleCount: 2, unreferencedVertices: 0, manifoldChecked: true, edges: 5, borderEdges: 4, closed: false, aabb: [0, 0, 0, 1, 0, 1] });
  assert.ok(Object.isFrozen(r.value));
});

test('a closed mesh is reported as closed', () => {
  const tetra = L.createMesh(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]), new Uint32Array([0, 2, 1, 0, 1, 3, 1, 2, 3, 0, 3, 2]));
  const r = L.validateMesh(tetra);
  assert.equal(r.ok, true);
  assert.equal(r.value.closed, true);
  assert.equal(r.value.edges, 6);
});

test('createMesh rejects containers that are not plain typed arrays', () => {
  throwsGeo(() => L.createMesh([0, 0, 0, 1, 0, 0, 0, 0, 1], quadIndices()), L.ErrorCode.BAD_MESH, 'M_POSITIONS_TYPE');
  throwsGeo(() => L.createMesh(new Float64Array(12), quadIndices()), L.ErrorCode.BAD_MESH, 'M_POSITIONS_TYPE');
  throwsGeo(() => L.createMesh(quadPositions(), new Uint16Array([0, 2, 1])), L.ErrorCode.BAD_MESH, 'M_INDICES_TYPE');
  throwsGeo(() => L.createMesh(quadPositions(), [0, 2, 1]), L.ErrorCode.BAD_MESH, 'M_INDICES_TYPE');
  throwsGeo(() => L.createMesh(null, quadIndices()), L.ErrorCode.BAD_MESH, 'M_POSITIONS_TYPE');
  throwsGeo(() => L.createMesh(new Proxy(quadPositions(), {}), quadIndices()), L.ErrorCode.BAD_MESH, 'M_POSITIONS_TYPE');
  throwsGeo(() => L.createMesh(new Float32Array(new SharedArrayBuffer(48)), quadIndices()), L.ErrorCode.BAD_MESH, 'M_POSITIONS_SHARED');
  throwsGeo(() => L.createMesh(quadPositions(), new Uint32Array(new SharedArrayBuffer(24))), L.ErrorCode.BAD_MESH, 'M_INDICES_SHARED');
  throwsGeo(() => L.createMesh(new Float32Array(new ArrayBuffer(48, { maxByteLength: 96 })), quadIndices()), L.ErrorCode.BAD_MESH, 'M_POSITIONS_RESIZABLE');
});

test('createMesh rejects wrong lengths, empty meshes and unknown options', () => {
  throwsGeo(() => L.createMesh(new Float32Array(11), quadIndices()), L.ErrorCode.BAD_MESH, 'M_POSITIONS_LENGTH');
  throwsGeo(() => L.createMesh(quadPositions(), new Uint32Array(4)), L.ErrorCode.BAD_MESH, 'M_INDICES_LENGTH');
  throwsGeo(() => L.createMesh(new Float32Array(6), new Uint32Array(3)), L.ErrorCode.BAD_MESH, 'M_EMPTY');
  throwsGeo(() => L.createMesh(quadPositions(), new Uint32Array(0)), L.ErrorCode.BAD_MESH, 'M_EMPTY');
  throwsGeo(() => L.createMesh(quadPositions(), quadIndices(), { bogus: 1 }), L.ErrorCode.BAD_ARGUMENT, 'A_UNKNOWN_KEY');
  throwsGeo(() => L.createMesh(quadPositions(), quadIndices(), { copy: 'yes' }), L.ErrorCode.BAD_ARGUMENT, 'A_TYPE');
  throwsGeo(() => L.createMesh(quadPositions(), quadIndices(), { get copy() { return true; } }), L.ErrorCode.BAD_ARGUMENT, 'A_ACCESSOR');
  throwsGeo(() => L.createMesh(quadPositions(), quadIndices(), new (class Options {})()), L.ErrorCode.BAD_ARGUMENT, 'A_NOT_PLAIN');
  throwsGeo(() => L.createMesh(quadPositions(), quadIndices(), new Proxy({}, { ownKeys() { throw new Error('boom'); } })), L.ErrorCode.BAD_ARGUMENT, 'A_HOSTILE');
});

test('a subclass that lies about its length is read through the real typed-array getters', () => {
  class Liar extends Float32Array { get length() { return 3; } }
  const mesh = L.createMesh(new Liar(quadPositions()), quadIndices());
  assert.equal(mesh.vertexCount, 4);
  assert.equal(Object.getPrototypeOf(mesh.positions), Float32Array.prototype);
  assert.equal(L.validateMesh(mesh).ok, true);
});

test('validateMesh rejects non-finite and out-of-range coordinates', () => {
  for (const [value, reason] of [[NaN, 'M_NONFINITE'], [Infinity, 'M_NONFINITE'], [-Infinity, 'M_NONFINITE'], [2e9, 'M_COORD_RANGE'], [-2e9, 'M_COORD_RANGE']]) {
    for (const slot of [0, 5, 11]) {
      const p = quadPositions();
      p[slot] = value;
      rejects(L.validateMesh(L.createMesh(p, quadIndices())), L.ErrorCode.BAD_MESH, reason);
    }
  }
});

test('validateMesh rejects bad indices and degenerate triangles', () => {
  rejects(L.validateMesh(L.createMesh(quadPositions(), new Uint32Array([0, 2, 4]))), L.ErrorCode.BAD_MESH, 'M_INDEX_RANGE');
  rejects(L.validateMesh(L.createMesh(quadPositions(), new Uint32Array([0, 2, 0xffffffff]))), L.ErrorCode.BAD_MESH, 'M_INDEX_RANGE');
  // the same vertex twice, in each of the three possible positions
  for (const tri of [[0, 0, 2], [0, 2, 2], [2, 0, 2]]) rejects(L.validateMesh(L.createMesh(quadPositions(), new Uint32Array(tri))), L.ErrorCode.BAD_MESH, 'M_DEGENERATE_INDEX');
  // three collinear points
  rejects(L.validateMesh(L.createMesh(new Float32Array([0, 0, 0, 1, 0, 0, 2, 0, 0]), new Uint32Array([0, 1, 2]))), L.ErrorCode.BAD_MESH, 'M_DEGENERATE_AREA');
  // two vertices at the same place
  rejects(L.validateMesh(L.createMesh(new Float32Array([0, 0, 0, 1, 0, 0, 1, 0, 0]), new Uint32Array([0, 1, 2]))), L.ErrorCode.BAD_MESH, 'M_DEGENERATE_AREA');
});

test('validateMesh rejects non-manifold edges, duplicate and flipped triangles', () => {
  const fan = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 1]);
  // three triangles around the edge 0-1
  rejects(L.validateMesh(L.createMesh(fan, new Uint32Array([0, 1, 2, 1, 0, 3, 0, 1, 4]))), L.ErrorCode.BAD_MESH, 'M_NON_MANIFOLD');
  // the same triangle twice
  rejects(L.validateMesh(L.createMesh(quadPositions(), new Uint32Array([0, 2, 1, 0, 2, 1]))), L.ErrorCode.BAD_MESH, 'M_NON_MANIFOLD');
  // neighbours with opposite winding
  rejects(L.validateMesh(L.createMesh(quadPositions(), new Uint32Array([0, 2, 1, 0, 2, 3]))), L.ErrorCode.BAD_MESH, 'M_NON_MANIFOLD');
  // the manifold check can be switched off; the mesh is then only shape-checked
  const r = L.validateMesh(L.createMesh(quadPositions(), new Uint32Array([0, 2, 1, 0, 2, 1])), { manifold: false });
  assert.equal(r.ok, true);
  assert.equal(r.value.closed, null);
});

test('validateMesh enforces size caps that can only be lowered', () => {
  rejects(L.validateMesh(quad(), { maxTriangles: 1 }), L.ErrorCode.LIMIT_EXCEEDED, 'M_TOO_MANY_TRIANGLES');
  rejects(L.validateMesh(quad(), { maxVertices: 3 }), L.ErrorCode.LIMIT_EXCEEDED, 'M_TOO_MANY_VERTICES');
  rejects(L.validateMesh(quad(), { maxTriangles: L.LIMITS.maxTriangles + 1 }), L.ErrorCode.BAD_ARGUMENT, 'A_RANGE');
  rejects(L.validateMesh(quad(), { maxTriangles: 1.5 }), L.ErrorCode.BAD_ARGUMENT, 'A_NOT_INTEGER');
});

test('validateMesh rejects things that are not meshes, including look-alikes', () => {
  for (const junk of [undefined, null, 0, 'mesh', [], {}, { positions: quadPositions(), indices: quadIndices(), vertexCount: 4, triangleCount: 2 }]) {
    rejects(L.validateMesh(junk), L.ErrorCode.BAD_MESH, 'M_NOT_MESH');
    assert.equal(L.isMesh(junk), false);
  }
  assert.equal(L.isMesh(quad()), true);
});

test('a mesh whose memory was transferred away is rejected', () => {
  const p = quadPositions();
  const mesh = L.createMesh(p, quadIndices());
  structuredClone(p.buffer, { transfer: [p.buffer] });
  rejects(L.validateMesh(mesh), L.ErrorCode.BAD_MESH, 'M_DETACHED');
});

test('copy: true isolates the mesh from later writes', () => {
  const p = quadPositions();
  const mesh = L.createMesh(p, quadIndices(), { copy: true });
  p[0] = NaN;
  assert.equal(L.validateMesh(mesh).ok, true);
  const shared = L.createMesh(p, quadIndices());
  rejects(L.validateMesh(shared), L.ErrorCode.BAD_MESH, 'M_NONFINITE');
});

test('unreferenced vertices are counted, not rejected', () => {
  const p = new Float32Array([...quadPositions(), 5, 5, 5]);
  const r = L.validateMesh(L.createMesh(p, quadIndices()));
  assert.equal(r.ok, true);
  assert.equal(r.value.unreferencedVertices, 1);
});
