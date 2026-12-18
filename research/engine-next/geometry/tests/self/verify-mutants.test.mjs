// Self test: rule-breaking variants of a hierarchy must be detected.
// Each mutant is a copy of a valid hierarchy with one rule broken; verifyHierarchy() has to reject it with
// the reason that names the rule, and adoptHierarchy() must refuse to brand it. The hand-made hierarchies
// are small enough to check on paper (see the drawings in the comments).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../../src/index.mjs';
import { fixture } from '../fixtures/meshes.mjs';
import { hierarchyDigest } from '../fixtures/digest.mjs';
import { sameArray, cutOf, clusterTriangles, topology, borderVertexSet } from '../fixtures/oracles.mjs';

const ARRAYS = ['positions', 'indices', 'clusterIndexOffset', 'clusterSelfGroup', 'clusterParentGroup', 'clusterLevel', 'clusterVertexCount', 'clusterBounds', 'groupError', 'groupStepError', 'groupSphere', 'groupChildOffset', 'groupChildren', 'groupOutFirst', 'groupOutCount', 'rootClusters', 'leafSourceTriangle'];
const COUNTS = ['vertexCount', 'sourceTriangleCount', 'clusterCount', 'groupCount', 'leafClusterCount', 'levelCount'];
const S = L.BOUNDS_STRIDE;
function mutable(h) {
  const m = { formatVersion: h.formatVersion, options: { maxClusterTriangles: h.options.maxClusterTriangles } };
  for (const k of COUNTS) m[k] = h[k];
  for (const k of ARRAYS) m[k] = h[k] === null ? null : h[k].slice();
  return m;
}
const reasonOf = (m, options) => {
  const r = L.verifyHierarchy(m, options);
  return r.ok ? 'OK' : r.error.reason;
};
const inputsOf = (m, g) => Array.from(m.groupChildren.subarray(m.groupChildOffset[g], m.groupChildOffset[g + 1]));
const checkCut = (h, ids) => L.checkCutOrThrow(h, Uint32Array.from(ids));
// Runs a table of [name, expected reason, edit(m), verify options].
function runTable(base, table, mesh) {
  assert.equal(reasonOf(mutable(base)), 'OK', 'the unmutated copy must pass');
  const seen = new Set();
  for (const [name, expected, edit, options] of table) {
    const m = mutable(base);
    const replaced = edit(m);
    const target = replaced === undefined ? m : replaced;
    const opts = options === 'mesh' ? { mesh } : options;
    assert.equal(reasonOf(target, opts), expected, name);
    if (expected !== 'OK') {
      assert.throws(() => L.adoptHierarchy(target, opts), (e) => e instanceof L.GeoError && e.reason === expected, `adoptHierarchy: ${name}`);
      seen.add(expected);
    }
  }
  return seen;
}

test('fields that cannot be read as a hierarchy are rejected', () => {
  const h = fixture('terrain').hierarchy;
  let called = 0;
  for (const junk of [null, undefined, 5, 'hierarchy', true]) assert.equal(reasonOf(junk), 'H_TYPE');
  assert.equal(reasonOf([]), 'H_COUNT');
  assert.equal(reasonOf({}), 'H_COUNT');
  const seen = runTable(h, [
    ['negative count', 'H_COUNT', (m) => { m.clusterCount = -1; }],
    ['fractional count', 'H_COUNT', (m) => { m.groupCount = 2.5; }],
    ['count as text', 'H_COUNT', (m) => { m.vertexCount = '5'; }],
    ['count NaN', 'H_COUNT', (m) => { m.levelCount = NaN; }],
    ['other format version', 'H_VERSION', (m) => { m.formatVersion = 2; }],
    ['no format version', 'H_VERSION', (m) => { delete m.formatVersion; }],
    ['plain array instead of a typed array', 'H_ARRAY', (m) => { m.indices = Array.from(m.indices); }],
    ['wrong element type', 'H_ARRAY', (m) => { m.clusterLevel = new Int8Array(m.clusterLevel.length); }],
    ['doubles for positions', 'H_ARRAY', (m) => { m.positions = new Float64Array(m.positions); }],
    ['shared memory', 'H_ARRAY', (m) => { const s = new Float32Array(new SharedArrayBuffer(m.positions.byteLength)); s.set(m.positions); m.positions = s; }],
    ['missing array', 'H_ARRAY', (m) => { delete m.groupSphere; }],
    ['leaf map as a plain array', 'H_ARRAY', (m) => { m.leafSourceTriangle = [0, 1, 2]; }],
    ['no options', 'H_OPTIONS', (m) => { m.options = null; }],
    ['cluster cap below the limit', 'H_OPTIONS', (m) => { m.options.maxClusterTriangles = 4; }],
    ['cluster cap above the limit', 'H_OPTIONS', (m) => { m.options.maxClusterTriangles = 1000; }],
    // only own data fields are read: a getter is refused without being called, inherited fields count as
    // missing, a `get` trap is never asked, and a container that throws while it is inspected is hostile
    ['a getter that throws', 'H_ACCESSOR', (m) => { Object.defineProperty(m, 'indices', { get() { called++; throw new Error('boom'); } }); }],
    ['a getter that answers', 'H_ACCESSOR', (m) => { const v = m.groupError; Object.defineProperty(m, 'groupError', { get() { called++; return v; } }); }],
    ['a getter for a count', 'H_ACCESSOR', (m) => { Object.defineProperty(m, 'vertexCount', { get() { called++; return 5; } }); }],
    ['a getter inside options', 'H_ACCESSOR', (m) => { Object.defineProperty(m.options, 'maxClusterTriangles', { get() { called++; return 128; } }); }],
    ['inherited fields', 'H_COUNT', (m) => Object.create(m)],
    ['a get trap is not asked', 'OK', (m) => new Proxy(m, { get(target, key) { called++; return target[key]; } })],
    ['a proxy that throws', 'H_HOSTILE', () => new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('boom'); } })],
  ]);
  assert.equal(called, 0, 'no getter and no get trap may run');
  assert.deepEqual([...seen].sort(), ['H_ACCESSOR', 'H_ARRAY', 'H_COUNT', 'H_HOSTILE', 'H_OPTIONS', 'H_VERSION']);
});

test('inconsistent sizes, offsets and positions are rejected', () => {
  const { hierarchy: h, mesh } = fixture('terrain');
  const other = fixture('grid').mesh;
  const seen = runTable(h, [
    ['fewer than three vertices', 'H_COUNT', (m) => { m.vertexCount = 2; }],
    ['more leaves than clusters', 'H_COUNT', (m) => { m.leafClusterCount = m.clusterCount + 1; }],
    ['no source triangles', 'H_COUNT', (m) => { m.sourceTriangleCount = 0; }],
    ['positions too short', 'H_LENGTH', (m) => { m.positions = m.positions.slice(3); }],
    ['bounds too long', 'H_LENGTH', (m) => { m.clusterBounds = new Float64Array(m.clusterBounds.length + S); }],
    ['indices too short', 'H_LENGTH', (m) => { m.indices = m.indices.slice(0, -3); }],
    ['group inputs too short', 'H_LENGTH', (m) => { m.groupChildren = m.groupChildren.slice(1); }],
    ['one cluster more than the arrays hold', 'H_LENGTH', (m) => { m.clusterCount += 1; }],
    ['one group fewer than the arrays hold', 'H_LENGTH', (m) => { m.groupCount -= 1; }],
    ['cluster offsets do not start at zero', 'H_OFFSETS', (m) => { m.clusterIndexOffset[0] = 3; }],
    ['group offsets do not start at zero', 'H_OFFSETS', (m) => { m.groupChildOffset[0] = 1; }],
    ['NaN position', 'H_POSITIONS', (m) => { m.positions[4] = NaN; }],
    ['infinite position', 'H_POSITIONS', (m) => { m.positions[5] = -Infinity; }],
    ['position beyond the cap', 'H_POSITIONS', (m) => { m.positions[6] = 2e9; }],
    ['a mesh of another size', 'H_MESH_MISMATCH', () => {}, { mesh: other }],
    ['a position that differs from the mesh', 'H_MESH_MISMATCH', (m) => { m.positions[1] += 0.25; }, 'mesh'],
    ['the right mesh', 'OK', () => {}, 'mesh'],
  ], mesh);
  assert.deepEqual([...seen].sort(), ['H_COUNT', 'H_LENGTH', 'H_MESH_MISMATCH', 'H_OFFSETS', 'H_POSITIONS']);
});

test('broken clusters and leaf maps are rejected', () => {
  const { hierarchy: h, mesh } = fixture('terrain');
  const Lc = h.leafClusterCount, G = h.groupCount, T = h.sourceTriangleCount;
  const seen = runTable(h, [
    ['a cluster above the stated cap', 'H_CLUSTER_SIZE', (m) => { m.options.maxClusterTriangles = 64; }],
    ['a cluster that splits a triangle', 'H_CLUSTER_SIZE', (m) => { m.clusterIndexOffset[1] += 1; }],
    ['an empty cluster', 'H_CLUSTER_SIZE', (m) => { m.clusterIndexOffset[1] = 0; }],
    ['an index beyond the vertices', 'H_INDEX_RANGE', (m) => { m.indices[7] = m.vertexCount; }],
    ['a triangle that repeats a vertex', 'H_DEGENERATE', (m) => { m.indices[1] = m.indices[0]; }],
    ['a triangle that repeats its second vertex', 'H_DEGENERATE', (m) => { m.indices[2] = m.indices[1]; }],
    ['a triangle that ends where it starts', 'H_DEGENERATE', (m) => { m.indices[2] = m.indices[0]; }],
    ['a wrong vertex count', 'H_VERTEX_COUNT', (m) => { m.clusterVertexCount[3] += 1; }],
    ['a leaf with a level', 'H_LEAF', (m) => { m.clusterLevel[0] = 1; }],
    ['a leaf with a producing group', 'H_LEAF', (m) => { m.clusterSelfGroup[0] = 0; }],
    ['one leaf too many', 'H_LEAF', (m) => { m.leafClusterCount += 1; }],
    ['a simplified cluster without a producing group', 'H_SELF_LINK', (m) => { m.clusterSelfGroup[Lc] = -1; }],
    ['a producing group that does not exist', 'H_SELF_LINK', (m) => { m.clusterSelfGroup[Lc] = G; }],
    ['one leaf too few', 'H_SELF_LINK', (m) => { m.leafClusterCount -= 1; }],
    ['a consuming group that does not exist', 'H_PARENT_LINK', (m) => { m.clusterParentGroup[0] = G; }],
    ['a consuming group below -1', 'H_PARENT_LINK', (m) => { m.clusterParentGroup[0] = -2; }],
    ['leaves do not add up to the source', 'H_LEAF_COUNT', (m) => { m.sourceTriangleCount += 1; }],
    ['a leaf map that repeats a triangle', 'H_LEAF_MAP', (m) => { m.leafSourceTriangle[0] = m.leafSourceTriangle[1]; }],
    ['a leaf map entry out of range', 'H_LEAF_MAP', (m) => { m.leafSourceTriangle[5] = T; }],
    ['a leaf map of the wrong length', 'H_LEAF_MAP', (m) => { m.leafSourceTriangle = m.leafSourceTriangle.slice(1); }],
    ['a mesh but no leaf map', 'H_LEAF_MAP', (m) => { m.leafSourceTriangle = null; }, 'mesh'],
    ['no mesh and no leaf map', 'OK', (m) => { m.leafSourceTriangle = null; }],
    ['a leaf map that points at other triangles', 'H_LEAF_MISMATCH', (m) => { const t = m.leafSourceTriangle[0]; m.leafSourceTriangle[0] = m.leafSourceTriangle[1]; m.leafSourceTriangle[1] = t; }, 'mesh'],
    ['a leaf triangle that is not the source triangle', 'H_LEAF_MISMATCH', (m) => { const a = m.indices[0]; m.indices[0] = m.indices[1]; m.indices[1] = m.indices[2]; m.indices[2] = a; }, 'mesh'],
  ], mesh);
  assert.deepEqual([...seen].sort(), ['H_CLUSTER_SIZE', 'H_DEGENERATE', 'H_INDEX_RANGE', 'H_LEAF', 'H_LEAF_COUNT', 'H_LEAF_MAP', 'H_LEAF_MISMATCH', 'H_PARENT_LINK', 'H_SELF_LINK', 'H_VERTEX_COUNT']);
  // a triangle without area (three vertices in a row of the flat grid)
  const flat = mutable(fixture('grid').hierarchy);
  flat.indices[0] = 0; flat.indices[1] = 1; flat.indices[2] = 2;
  assert.equal(reasonOf(flat), 'H_DEGENERATE');
});

// Adds a copy of cluster `from` at the end (not listed by any group).
function appendCluster(m, from) {
  const a0 = m.clusterIndexOffset[from], a1 = m.clusterIndexOffset[from + 1];
  const grow = (arr, extra) => { const out = new arr.constructor(arr.length + extra.length); out.set(arr); out.set(extra, arr.length); return out; };
  m.indices = grow(m.indices, m.indices.slice(a0, a1));
  m.clusterIndexOffset = grow(m.clusterIndexOffset, [m.clusterIndexOffset[m.clusterCount] + (a1 - a0)]);
  for (const k of ['clusterSelfGroup', 'clusterParentGroup', 'clusterLevel', 'clusterVertexCount']) m[k] = grow(m[k], [m[k][from]]);
  m.clusterBounds = grow(m.clusterBounds, m.clusterBounds.slice(from * S, from * S + S));
  m.clusterCount += 1;
}

test('broken groups, links, levels, errors and roots are rejected', () => {
  const h = fixture('terrain').hierarchy;
  const G = h.groupCount;
  const root = h.rootClusters[0];
  assert.ok(root !== 0 && h.rootClusters.length === 1);
  const in0 = inputsOf(h, 0);
  assert.ok(in0.length >= 2);
  // a group that has a simplified cluster among its inputs, and the group that made that cluster
  let upper = -1, lower = -1;
  for (let g = 0; g < G && upper < 0; g++) for (const c of inputsOf(h, g)) if (h.clusterSelfGroup[c] >= 0) { upper = g; lower = h.clusterSelfGroup[c]; break; }
  assert.ok(upper > lower && lower >= 0 && h.groupError[lower] > 0);
  const out0 = h.groupOutFirst[0];
  const seen = runTable(h, [
    ['group output that does not follow the previous one', 'H_GROUP_OUT', (m) => { m.groupOutFirst[1] += 1; }],
    ['group without output', 'H_GROUP_OUT', (m) => { m.groupOutCount[0] = 0; }],
    ['a simplified cluster no group made', 'H_GROUP_OUT', (m) => { appendCluster(m, root); }],
    ['group without input', 'H_GROUP_CHILDREN', (m) => { m.groupChildOffset[1] = 0; }],
    ['group inputs out of order', 'H_GROUP_CHILDREN', (m) => { const k = m.groupChildOffset[0], a = m.groupChildren[k]; m.groupChildren[k] = m.groupChildren[k + 1]; m.groupChildren[k + 1] = a; }],
    ['group input listed twice', 'H_GROUP_CHILDREN', (m) => { const k = m.groupChildOffset[0]; m.groupChildren[k + 1] = m.groupChildren[k]; }],
    ['negative step error', 'H_ERROR_RANGE', (m) => { m.groupStepError[0] = -1; }],
    ['NaN error', 'H_ERROR_RANGE', (m) => { m.groupError[2] = NaN; }],
    ['infinite error', 'H_ERROR_RANGE', (m) => { m.groupError[2] = Infinity; }],
    ['negative group radius', 'H_SPHERE_RANGE', (m) => { m.groupSphere[3] = -1; }],
    ['NaN group centre', 'H_SPHERE_RANGE', (m) => { m.groupSphere[0] = NaN; }],
    ['infinite group radius', 'H_SPHERE_RANGE', (m) => { m.groupSphere[3] = Infinity; }],
    ['group that consumes its own output', 'H_GROUP_ORDER', (m) => { m.groupChildren[m.groupChildOffset[0]] = out0; }],
    ['input cluster that links to another group', 'H_PARENT_LINK', (m) => { m.clusterParentGroup[in0[0]] = 1; }],
    ['cluster that links to a group that does not list it', 'H_PARENT_LINK', (m) => { m.clusterParentGroup[root] = 0; }],
    ['group sphere too small for its input clusters', 'H_SPHERE_NEST', (m) => { m.groupSphere[3] *= 0.5; }],
    ['group sphere somewhere else', 'H_SPHERE_NEST', (m) => { m.groupSphere[0] += 1e6; }],
    ['group sphere that does not contain the sphere of the group below', 'H_SPHERE_NEST', (m) => { m.groupSphere[lower * 4 + 3] *= 10; }],
    ['error below the error of the level below', 'H_ERROR_MONOTONE', (m) => { m.groupError[upper] = m.groupError[lower] * 0.5; }],
    ['error of the level below raised above its consumer', 'H_ERROR_SUM', (m) => { m.groupError[lower] = m.groupError[upper] * 4; }],
    ['error that is not input error plus step', 'H_ERROR_SUM', (m) => { m.groupError[0] += 1; }],
    ['step error halved', 'H_ERROR_SUM', (m) => { m.groupStepError[0] *= 0.5; }],
    ['output cluster that links to another producing group', 'H_SELF_LINK', (m) => { m.clusterSelfGroup[out0] = 1; }],
    ['output cluster with the wrong level', 'H_LEVEL', (m) => { m.clusterLevel[out0] = 2; }],
    ['wrong number of levels', 'H_LEVEL', (m) => { m.levelCount += 1; }],
    ['root list with an extra entry', 'H_ROOTS', (m) => { m.rootClusters = Uint32Array.from([0, ...m.rootClusters]); }],
    ['root list that names another cluster', 'H_ROOTS', (m) => { m.rootClusters[0] = 0; }],
    ['empty root list', 'H_ROOTS', (m) => { m.rootClusters = new Uint32Array(0); }],
  ]);
  assert.deepEqual([...seen].sort(), ['H_ERROR_MONOTONE', 'H_ERROR_RANGE', 'H_ERROR_SUM', 'H_GROUP_CHILDREN', 'H_GROUP_ORDER', 'H_GROUP_OUT', 'H_LEVEL', 'H_PARENT_LINK', 'H_ROOTS', 'H_SELF_LINK', 'H_SPHERE_NEST', 'H_SPHERE_RANGE']);
});

test('bounds and cones that do not contain their cluster are rejected, unless geometry checks are off', () => {
  const h = fixture('terrain').hierarchy;
  let c = -1;
  for (let k = 0; k < h.leafClusterCount && c < 0; k++) if (h.clusterBounds[k * S + 13] !== L.CONE_DISABLED && h.clusterBounds[k * S + 13] > 0.01) c = k;
  assert.ok(c >= 0, 'the fixture needs a leaf with a usable, non-flat cone');
  const b = c * S;
  const table = [
    ['sphere too small', 'H_SPHERE', (m) => { m.clusterBounds[b + 3] *= 0.5; }],
    ['sphere moved', 'H_SPHERE', (m) => { m.clusterBounds[b + 1] += m.clusterBounds[b + 3]; m.clusterBounds[b + 3] *= 0.9; }],
    ['box too small at the low end', 'H_AABB', (m) => { m.clusterBounds[b + 4] += 1; }],
    ['box too small at the high end', 'H_AABB', (m) => { m.clusterBounds[b + 8] -= 1; }],
    ['cone turned around', 'H_CONE', (m) => { for (let k = 10; k < 13; k++) m.clusterBounds[b + k] *= -1; }],
    ['cone narrower than the normals', 'H_CONE', (m) => { m.clusterBounds[b + 13] = 0; }],
    ['cone cutoff above one', 'H_CONE', (m) => { m.clusterBounds[b + 13] = 1.5; }],
    ['negative cone cutoff', 'H_CONE', (m) => { m.clusterBounds[b + 13] = -0.1; }],
    ['cone axis that is not a unit vector', 'H_CONE', (m) => { for (let k = 10; k < 13; k++) m.clusterBounds[b + k] *= 2; }],
    ['NaN in a box', 'H_BOUNDS_RANGE', (m) => { m.clusterBounds[b + 5] = NaN; }],
    ['infinite cone axis', 'H_BOUNDS_RANGE', (m) => { m.clusterBounds[b + 10] = Infinity; }],
    ['negative radius', 'H_BOUNDS_RANGE', (m) => { m.clusterBounds[b + 3] = -1; }],
  ];
  const seen = runTable(h, table);
  assert.deepEqual([...seen].sort(), ['H_AABB', 'H_BOUNDS_RANGE', 'H_CONE', 'H_SPHERE']);
  // the switch does what it says: the same mutants pass when the geometry is not re-derived
  for (const [name, , edit] of table) {
    const m = mutable(h);
    edit(m);
    const r = L.verifyHierarchy(m, { checkGeometry: false });
    assert.ok(r.ok && r.value.geometryChecked === false, name);
  }
  // a disabled cone is always acceptable
  const m = mutable(h);
  m.clusterBounds[b + 13] = L.CONE_DISABLED;
  assert.equal(reasonOf(m), 'OK');
  assert.equal(reasonOf(h, { mesh: {} }), 'A_TYPE');
  assert.equal(reasonOf(h, { checkLocks: 'no' }), 'A_TYPE');
  assert.equal(reasonOf(h, { strict: true }), 'A_UNKNOWN_KEY');
});

// ---- hand-made hierarchies ---------------------------------------------------------------------------
// spec: { positions: [[x, y, z], ...], clusters: [{ tris: [[a, b, c], ...], self, parent, level }], leaves: n,
//         groups: [{ inputs: [...], first, count }] }  — flat meshes only, so every error is 0.
function handMade(spec) {
  const pos = Float32Array.from(spec.positions.flat());
  const C = spec.clusters.length, G = spec.groups.length;
  const indices = [], off = [0], vc = [];
  for (const c of spec.clusters) { indices.push(...c.tris.flat()); off.push(indices.length); vc.push(new Set(c.tris.flat()).size); }
  let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const p of spec.positions) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], p[k]); max[k] = Math.max(max[k], p[k]); }
  const centre = [0, 1, 2].map((k) => (min[k] + max[k]) / 2);
  const radius = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2 + 0.5;
  const bounds = new Float64Array(C * S), sphere = new Float64Array(G * 4);
  for (let c = 0; c < C; c++) bounds.set([...centre, radius, ...min, ...max, 0, 1, 0, L.CONE_DISABLED], c * S);
  for (let g = 0; g < G; g++) sphere.set([...centre, radius], g * 4);
  const leafTriangles = off[spec.leaves] / 3;
  const childOff = [0], children = [];
  for (const g of spec.groups) { children.push(...g.inputs); childOff.push(children.length); }
  return {
    formatVersion: L.FORMAT_VERSION, options: { maxClusterTriangles: 8 },
    vertexCount: spec.positions.length, sourceTriangleCount: leafTriangles, clusterCount: C, groupCount: G, leafClusterCount: spec.leaves,
    levelCount: Math.max(...spec.clusters.map((c) => c.level)) + 1,
    positions: pos, indices: Uint32Array.from(indices), clusterIndexOffset: Uint32Array.from(off),
    clusterSelfGroup: Int32Array.from(spec.clusters.map((c) => c.self)), clusterParentGroup: Int32Array.from(spec.clusters.map((c) => c.parent)),
    clusterLevel: Uint8Array.from(spec.clusters.map((c) => c.level)), clusterVertexCount: Uint16Array.from(vc), clusterBounds: bounds,
    groupError: new Float64Array(G), groupStepError: new Float64Array(G), groupSphere: sphere,
    groupChildOffset: Uint32Array.from(childOff), groupChildren: Uint32Array.from(children),
    groupOutFirst: Uint32Array.from(spec.groups.map((g) => g.first)), groupOutCount: Uint32Array.from(spec.groups.map((g) => g.count)),
    rootClusters: Uint32Array.from(spec.clusters.flatMap((c, i) => (c.parent < 0 ? [i] : []))),
    leafSourceTriangle: Uint32Array.from({ length: leafTriangles }, (_, i) => i),
  };
}
// All triangles below wind so that the normal is +y (checked by `upward`).
const upward = (spec) => spec.clusters.every((c) => c.tris.every(([a, b, d]) => {
  const p = spec.positions, u = [p[b][0] - p[a][0], p[b][2] - p[a][2]], v = [p[d][0] - p[a][0], p[d][2] - p[a][2]];
  return u[1] * v[0] - u[0] * v[1] > 0;
}));

//   3 ---- 2        one square, fan of four triangles around the centre 4;
//   | \  / |        the group removes the centre: two triangles.
//   |  4   |
//   | /  \ |
//   0 ---- 1
const SQUARE = [[0, 0, 0], [2, 0, 0], [2, 0, 2], [0, 0, 2], [1, 0, 1]];
const fan = (out) => ({
  positions: SQUARE, leaves: 2,
  clusters: [
    { tris: [[4, 0, 3], [4, 3, 2]], self: -1, parent: 0, level: 0 },
    { tris: [[4, 2, 1], [4, 1, 0]], self: -1, parent: 0, level: 0 },
    { tris: out, self: 0, parent: -1, level: 1 },
  ],
  groups: [{ inputs: [0, 1], first: 2, count: 1 }],
});

test('a hand-made hierarchy is accepted, can be adopted and selected', () => {
  const spec = fan([[0, 3, 2], [0, 2, 1]]);
  assert.ok(upward(spec));
  const parts = handMade(spec);
  const r = L.verifyHierarchy(parts);
  assert.ok(r.ok, JSON.stringify(r.error));
  assert.deepEqual([r.value.clusters, r.value.groups, r.value.leafClusters, r.value.rootClusters, r.value.levels, r.value.lodTriangles, r.value.lockedBoundaryEdges], [3, 1, 2, 1, 2, 6, 0]);
  const h = L.adoptHierarchy(parts);
  assert.ok(L.isHierarchy(h) && Object.isFrozen(h) && h.stats.adopted === true);
  assert.equal(L.isHierarchy(parts), false);
  // every error is zero, so selection always draws the two-triangle root; both cuts are complete surfaces
  const view = L.createView({ position: [1, 3, 1], forward: [0, -1, 0], up: [0, 0, 1] });
  const picked = L.createSelector(h).select(view, { errorThresholdPx: 0, frustumCull: false });
  assert.deepEqual(Array.from(picked.clusters), [2]);
  assert.equal(checkCut(h, [2]).valid, true);
  assert.equal(checkCut(h, [0, 1]).valid, true);
  assert.equal(checkCut(h, [0, 2]).valid, false);
  // pages work on it too
  const table = L.buildPageTable(h);
  assert.equal(table.pageCount, 2);
  assert.equal(L.decodePageOrThrow(L.encodePage(table, 0)).triangles, 4);
});

test('hand-made mutants: no reduction, new vertices and doubled edges are rejected', () => {
  const ok = handMade(fan([[0, 3, 2], [0, 2, 1]]));
  assert.equal(reasonOf(ok), 'OK');
  // the "simplified" level has as many triangles as its input
  assert.equal(reasonOf(handMade(fan([[4, 0, 3], [4, 3, 2], [4, 2, 1], [4, 1, 0]]))), 'H_NOT_SIMPLIFIED');
  // it has more
  const more = fan([[4, 0, 3], [4, 3, 2], [4, 2, 1], [4, 1, 0], [0, 3, 2]]);
  assert.equal(reasonOf(handMade(more)), 'H_NOT_SIMPLIFIED');
  // the output uses a vertex (5) that the input does not have
  const extra = fan([[0, 3, 2], [0, 2, 5]]);
  extra.positions = [...SQUARE, [2, 0, 1]];
  assert.equal(reasonOf(handMade(extra)), 'H_NEW_VERTEX');
  assert.equal(reasonOf(handMade(extra), { checkLocks: false }), 'OK', 'only the replay of the build notices a new vertex');
  // the output lists the same triangle twice
  assert.equal(reasonOf(handMade(fan([[0, 3, 2], [0, 3, 2]]))), 'H_GROUP_OUT_NON_MANIFOLD');
  // the input does
  const doubled = fan([[0, 3, 2], [0, 2, 1]]);
  doubled.clusters[1].tris = [[4, 2, 1], [4, 2, 1]];
  assert.equal(reasonOf(handMade(doubled)), 'H_GROUP_IN_NON_MANIFOLD');
});

//   3 ---- 2 ---- 6      two squares that share the edge 1-8-2 (8 is its midpoint);
//   | \  / | \  / |      clusters: left fan around 4, right fan around 7.
//   |  4   8  7   |      Group 0 simplifies the left fan, group 1 the right one, group 2 both results.
//   | /  \ | /  \ |      For group 0 the vertices 1, 8 and 2 are used outside: they are locked.
//   0 ---- 1 ---- 5
const TWO = [[0, 0, 0], [2, 0, 0], [2, 0, 2], [0, 0, 2], [1, 0, 1], [4, 0, 0], [4, 0, 2], [3, 0, 1], [2, 0, 1]];
const twoSquares = (left) => ({
  positions: TWO, leaves: 2,
  clusters: [
    { tris: [[4, 0, 3], [4, 3, 2], [4, 2, 8], [4, 8, 1], [4, 1, 0]], self: -1, parent: 0, level: 0 },
    { tris: [[7, 1, 8], [7, 8, 2], [7, 2, 6], [7, 6, 5], [7, 5, 1]], self: -1, parent: 1, level: 0 },
    { tris: left, self: 0, parent: 2, level: 1 },
    { tris: [[6, 5, 1], [6, 1, 8], [6, 8, 2]], self: 1, parent: 2, level: 1 },
    { tris: [[0, 3, 6], [0, 6, 5]], self: 2, parent: -1, level: 2 },
  ],
  groups: [{ inputs: [0], first: 2, count: 1 }, { inputs: [1], first: 3, count: 1 }, { inputs: [2, 3], first: 4, count: 1 }],
});

test('the crack rule on paper: a shared boundary must survive simplification', () => {
  const good = twoSquares([[0, 3, 2], [0, 2, 8], [0, 8, 1]]);
  assert.ok(upward(good));
  const r = L.verifyHierarchy(handMade(good));
  assert.ok(r.ok, JSON.stringify(r.error));
  assert.equal(r.value.lockedBoundaryEdges, 4); // 2->8 and 8->1 for group 0, 1->8 and 8->2 for group 1
  const h = L.adoptHierarchy(handMade(good));
  for (const cut of [[0, 1], [1, 2], [0, 3], [2, 3], [4]]) assert.equal(checkCut(h, cut).valid, true, `cut ${cut}`);

  // (a) the left group drops the shared midpoint 8: a new edge 2->1 between two locked vertices
  const created = handMade(twoSquares([[0, 3, 2], [0, 2, 1]]));
  assert.equal(reasonOf(created), 'H_LOCKED_EDGE_CREATED');
  // (b) the left group keeps every vertex but leaves out the triangle at the shared edge 2->8
  const moved = handMade(twoSquares([[4, 0, 3], [4, 3, 2], [4, 8, 1], [4, 1, 0]]));
  assert.equal(reasonOf(moved), 'H_BOUNDARY_MOVED');
  // Without the replay both pass every other check, and the damage shows as soon as the left result is
  // drawn next to the untouched right leaf: checkCut finds the open edges.
  for (const [name, parts] of [['created', created], ['moved', moved]]) {
    assert.equal(reasonOf(parts, { checkLocks: false }), 'OK', name);
    const bad = L.adoptHierarchy(parts, { checkLocks: false });
    const check = checkCut(bad, [1, 2]);
    assert.deepEqual([check.structureOk, check.geometryOk, check.valid], [true, false, false], name);
    assert.ok(check.openEdgesOffBorder > 0, name);
    assert.equal(checkCut(bad, [0, 1]).valid, true, 'the leaf level is untouched');
  }
});

//   10                 the left square again, plus a triangle that touches it only at the corner 3.
//   | \                For group 0 the vertex 3 is locked although no edge at it is shared.
//   9 - 3 ---- 2
//       | \  / |
//       |  4   8
//       | /  \ |
//       0 ---- 1
const CORNER = [...TWO, [-1, 0, 3], [0, 0, 4]];
const corner = (left) => ({
  positions: CORNER, leaves: 2,
  clusters: [
    { tris: [[4, 0, 3], [4, 3, 2], [4, 2, 8], [4, 8, 1], [4, 1, 0]], self: -1, parent: 0, level: 0 },
    { tris: [[3, 9, 10]], self: -1, parent: -1, level: 0 },
    { tris: left, self: 0, parent: -1, level: 1 },
  ],
  groups: [{ inputs: [0], first: 2, count: 1 }],
});

test('the crack rule on paper: a vertex used outside the group must stay, even without a shared edge', () => {
  const good = corner([[0, 3, 2], [0, 2, 8], [0, 8, 1]]);
  assert.ok(upward(good));
  const parts = handMade(good);
  // vertices 5, 6, 7 of the list are not used here; that is allowed
  const r = L.verifyHierarchy(parts);
  assert.ok(r.ok, JSON.stringify(r.error));
  assert.equal(r.value.rootClusters, 2);
  assert.equal(reasonOf(handMade(corner([[0, 2, 8], [0, 8, 1]]))), 'H_LOCKED_VERTEX_REMOVED');
});

// ---- the same on a built hierarchy -------------------------------------------------------------------
// Collapses one locked vertex of the output of group `g` along a boundary edge it shares with the outside,
// the way a simplifier without the lock rule would. Everything else is kept consistent.
function collapseLockedVertex(h, g) {
  const m = mutable(h);
  const V = m.vertexCount, off = m.clusterIndexOffset, ix = m.indices;
  // use[v]: corners of the cut at the moment group g is built = leaves, minus the inputs of earlier groups, plus their outputs
  const use = new Int32Array(V);
  for (let k = 0; k < off[m.leafClusterCount]; k++) use[ix[k]]++;
  for (let e = 0; e < g; e++) {
    for (const c of inputsOf(m, e)) for (let k = off[c]; k < off[c + 1]; k++) use[ix[k]]--;
    for (let k = off[m.groupOutFirst[e]]; k < off[m.groupOutFirst[e] + m.groupOutCount[e]]; k++) use[ix[k]]++;
  }
  const lUse = new Int32Array(V);
  for (const c of inputsOf(m, g)) for (let k = off[c]; k < off[c + 1]; k++) lUse[ix[k]]++;
  const locked = (v) => use[v] > lUse[v];
  const first = m.groupOutFirst[g], last = first + m.groupOutCount[g];
  const directed = new Set();
  for (let k = off[first]; k < off[last]; k += 3) for (let e = 0; e < 3; e++) directed.add(`${ix[k + e]}>${ix[k + (e + 1) % 3]}`);
  for (let k = off[first]; k < off[last]; k += 3) {
    for (let e = 0; e < 3; e++) {
      const a = ix[k + e], b = ix[k + (e + 1) % 3];
      if (!locked(a) || !locked(b) || directed.has(`${b}>${a}`)) continue; // want an open edge between locked vertices
      // rewrite the clusters of the group with a -> b
      const lists = [];
      let fine = true;
      for (let c = first; c < last; c++) {
        const tris = [];
        for (let t = off[c]; t < off[c + 1]; t += 3) {
          const tri = [ix[t], ix[t + 1], ix[t + 2]].map((v) => (v === a ? b : v));
          if (tri[0] === tri[1] || tri[1] === tri[2] || tri[0] === tri[2]) continue;
          tris.push(tri);
        }
        if (tris.length === 0) fine = false;
        lists.push(tris);
      }
      if (!fine) continue;
      const head = Array.from(ix.subarray(0, off[first])), tail = Array.from(ix.subarray(off[last]));
      const mid = [], newOff = Array.from(off.subarray(0, first + 1));
      lists.forEach((tris, i) => {
        mid.push(...tris.flat());
        newOff.push(off[first] + mid.length);
        m.clusterVertexCount[first + i] = new Set(tris.flat()).size;
        m.clusterBounds[(first + i) * S + 13] = L.CONE_DISABLED; // the old sphere and box still hold; the cone may not
      });
      const shift = off[first] + mid.length - off[last];
      for (let c = last + 1; c <= m.clusterCount; c++) newOff.push(off[c] + shift);
      m.indices = Uint32Array.from([...head, ...mid, ...tail]);
      m.clusterIndexOffset = Uint32Array.from(newOff);
      return { m, a, b };
    }
  }
  return null;
}

test('a built hierarchy with one locked vertex collapsed: the replay rejects it, and the crack is real', (t) => {
  const reasons = new Set();
  for (const name of ['terrain', 'roughSphere', 'building']) {
    const h = fixture(name).hierarchy;
    let done = 0;
    for (let g = 0; g < h.groupCount && done < 3; g++) {
      const hit = collapseLockedVertex(h, g);
      if (hit === null) continue;
      const { m, a, b } = hit;
      const without = L.verifyHierarchy(m, { checkLocks: false });
      if (!without.ok) continue; // the collapse made a triangle without area: not the case under test
      done++;
      const withReplay = reasonOf(m);
      assert.ok(['H_LOCKED_EDGE_CREATED', 'H_BOUNDARY_MOVED', 'H_LOCKED_VERTEX_REMOVED'].includes(withReplay), `${name} group ${g}: ${withReplay}`);
      reasons.add(withReplay);
      assert.throws(() => L.adoptHierarchy(m), (e) => e instanceof L.GeoError && e.reason === withReplay);
      // Draw the damaged group next to its untouched neighbours: every other group refined, this one not.
      const bad = L.adoptHierarchy(m, { checkLocks: false });
      const refined = new Set(Array.from({ length: h.groupCount }, (_, i) => i).filter((i) => i !== g));
      // (group g must be allowed to stay coarse while the others are refined: nothing of g is refined below it)
      const cut = cutOf(bad, refined);
      const good = checkCut(h, cutOf(h, refined));
      assert.equal(good.valid, true, 'the same cut of the unmutated hierarchy is valid');
      const check = checkCut(bad, cut);
      assert.equal(check.structureOk, true);
      assert.equal(check.geometryOk, false, `${name} group ${g}: collapsing ${a} -> ${b} left no trace in the cut`);
      // the test-side oracle sees the same thing: open edges away from the border of the source mesh
      const border = borderVertexSet(clusterTriangles(h, Array.from({ length: h.leafClusterCount }, (_, i) => i)));
      const open = topology(clusterTriangles(bad, cut)).open.filter(([u, v]) => !(border.has(u) && border.has(v)));
      assert.ok(open.length > 0);
    }
    assert.ok(done > 0, `${name}: no group had a shared boundary edge to collapse`);
    t.diagnostic(`${name}: ${done} groups damaged and detected`);
  }
  t.diagnostic(`reasons seen: ${[...reasons].sort().join(', ')}`);
});

test('adoptHierarchy copies what it verifies', () => {
  const h = fixture('roughSphere').hierarchy;
  const parts = mutable(h);
  const adopted = L.adoptHierarchy(parts);
  assert.equal(hierarchyDigest(adopted), hierarchyDigest(h));
  for (const k of ARRAYS) assert.notEqual(adopted[k], parts[k], `${k} is shared`);
  // scribbling over the source afterwards changes nothing
  parts.indices.fill(0); parts.groupError.fill(1e9); parts.clusterBounds.fill(NaN);
  assert.equal(hierarchyDigest(adopted), hierarchyDigest(h));
  assert.ok(L.verifyHierarchy(adopted).ok);
  const view = L.createView({ position: [300, 120, 80], forward: [-1, -0.3, -0.2], near: 1, far: 5000 });
  const a = L.createSelector(adopted).select(view, { errorThresholdPx: 1 }), b = L.createSelector(h).select(view, { errorThresholdPx: 1 });
  assert.ok(sameArray(a.clusters, b.clusters));
  assert.deepEqual(Array.from(adopted.aabb), Array.from(h.aabb));
  // a look-alike is not a hierarchy for the rest of the library
  const lookalike = mutable(h);
  for (const fn of [() => L.createSelector(lookalike), () => L.buildPageTable(lookalike), () => L.createScene(lookalike)]) assert.throws(fn, (e) => e instanceof L.GeoError && e.reason === 'H_NOT_HIERARCHY');
  assert.equal(L.checkCut(lookalike, [0]).error.reason, 'H_NOT_HIERARCHY');
});
