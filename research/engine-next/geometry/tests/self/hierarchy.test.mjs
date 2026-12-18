// Self test: cluster LOD hierarchy (DAG) — structure, error monotonicity, determinism, edge cases.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as L from '../../src/index.mjs';
import { MESH_MAKERS, SPECIAL_MAKERS, SMALL, fixture } from '../fixtures/meshes.mjs';
import { hierarchyDigest } from '../fixtures/digest.mjs';

const golden = JSON.parse(readFileSync(new URL('../fixtures/golden.json', import.meta.url), 'utf8'));
const ALL = [...SMALL, 'terrainLarge'];

// Re-derives the structural rules on the test side, in the plainest possible way.
function recheck(h, name) {
  const off = h.clusterIndexOffset, self = h.clusterSelfGroup, parent = h.clusterParentGroup, level = h.clusterLevel;
  const tris = (c) => (off[c + 1] - off[c]) / 3;
  const roots = [];
  for (let c = 0; c < h.clusterCount; c++) {
    assert.ok(tris(c) <= h.options.maxClusterTriangles);
    if (c < h.leafClusterCount) { assert.equal(self[c], -1); assert.equal(level[c], 0); }
    else {
      const g = self[c];
      assert.ok(g >= 0 && g < h.groupCount);
      assert.ok(c >= h.groupOutFirst[g] && c < h.groupOutFirst[g] + h.groupOutCount[g]);
    }
    if (parent[c] < 0) roots.push(c);
    else assert.ok(parent[c] > self[c], `${name}: cluster ${c} is consumed by an older group`);
  }
  assert.deepEqual(Array.from(h.rootClusters), roots);
  const consumed = new Uint8Array(h.clusterCount);
  let maxLevel = 0;
  for (let g = 0; g < h.groupCount; g++) {
    let tin = 0, tout = 0, childErr = 0, childLevel = 0;
    assert.ok(h.groupChildOffset[g + 1] - h.groupChildOffset[g] >= 2, `${name}: group ${g} has fewer than two inputs`);
    for (let k = h.groupChildOffset[g]; k < h.groupChildOffset[g + 1]; k++) {
      const c = h.groupChildren[k];
      assert.equal(parent[c], g);
      assert.equal(consumed[c], 0);
      consumed[c] = 1;
      tin += tris(c);
      if (self[c] >= 0) childErr = Math.max(childErr, h.groupError[self[c]]);
      childLevel = Math.max(childLevel, level[c]);
      // the group sphere contains every input cluster
      const b = c * L.BOUNDS_STRIDE;
      const d = Math.hypot(h.clusterBounds[b] - h.groupSphere[g * 4], h.clusterBounds[b + 1] - h.groupSphere[g * 4 + 1], h.clusterBounds[b + 2] - h.groupSphere[g * 4 + 2]);
      assert.ok(d + h.clusterBounds[b + 3] <= h.groupSphere[g * 4 + 3] * (1 + 1e-7) + 1e-9, `${name}: group ${g} sphere does not contain cluster ${c}`);
      if (self[c] >= 0) {
        const q = self[c];
        const dq = Math.hypot(h.groupSphere[q * 4] - h.groupSphere[g * 4], h.groupSphere[q * 4 + 1] - h.groupSphere[g * 4 + 1], h.groupSphere[q * 4 + 2] - h.groupSphere[g * 4 + 2]);
        assert.ok(dq + h.groupSphere[q * 4 + 3] <= h.groupSphere[g * 4 + 3] * (1 + 1e-7) + 1e-9, `${name}: group ${g} sphere does not contain the sphere of group ${q}`);
      }
    }
    for (let c = h.groupOutFirst[g]; c < h.groupOutFirst[g] + h.groupOutCount[g]; c++) {
      tout += tris(c);
      assert.equal(self[c], g);
      assert.equal(level[c], childLevel + 1);
      maxLevel = Math.max(maxLevel, level[c]);
    }
    assert.ok(tout <= h.options.acceptRatio * tin, `${name}: group ${g} was accepted with ${tout} of ${tin} triangles`);
    assert.ok(h.groupStepError[g] >= 0 && Number.isFinite(h.groupStepError[g]));
    assert.equal(h.groupError[g], childErr + h.groupStepError[g]);
    assert.ok(h.groupError[g] >= childErr);
  }
  for (let c = 0; c < h.clusterCount; c++) assert.equal(consumed[c], parent[c] >= 0 ? 1 : 0);
  assert.equal(h.levelCount, maxLevel + 1);
}

test('hierarchies of all test meshes pass the verifier and the test-side re-check', () => {
  for (const name of ALL) {
    const { mesh, hierarchy: h } = fixture(name);
    const r = L.verifyHierarchy(h, { mesh });
    assert.equal(r.ok, true, r.ok ? '' : `${name}: ${r.error.message}`);
    assert.equal(r.value.geometryChecked && r.value.locksChecked && r.value.leafSourceChecked, true);
    recheck(h, name);
    assert.equal(h.sourceTriangleCount, mesh.triangleCount);
    assert.ok(Object.isFrozen(h) && Object.isFrozen(h.stats) && L.isHierarchy(h));
  }
});

test('connected test meshes reduce to one root cluster with no stuck cluster', () => {
  for (const name of ALL) {
    const h = fixture(name).hierarchy;
    assert.equal(h.rootClusters.length, 1, name);
    assert.equal(h.stats.terminalClusters, 0, name);
    assert.ok(h.levelCount >= 5, name);
  }
});

test('the error grows along every path from a leaf to a root', () => {
  for (const name of ALL) {
    const h = fixture(name).hierarchy;
    for (let c = 0; c < h.leafClusterCount; c++) {
      let cluster = c, last = 0;
      for (let steps = 0; h.clusterParentGroup[cluster] >= 0; steps++) {
        const g = h.clusterParentGroup[cluster];
        assert.ok(h.groupError[g] >= last, `${name}: error drops at group ${g}`);
        last = h.groupError[g];
        cluster = h.groupOutFirst[g];
        assert.ok(steps < 1000);
      }
    }
  }
});

test('a flat mesh has exactly zero error at every level', () => {
  const h = fixture('grid').hierarchy;
  assert.ok(h.groupCount > 0);
  for (let g = 0; g < h.groupCount; g++) assert.equal(h.groupError[g], 0);
});

test('a curved mesh has a positive error that stays below the size of the mesh', () => {
  for (const name of ['terrain', 'sphere', 'roughSphere', 'building', 'terrainLarge']) {
    const h = fixture(name).hierarchy, a = h.aabb;
    const diag = Math.hypot(a[3] - a[0], a[4] - a[1], a[5] - a[2]);
    assert.ok(h.stats.maxGroupError > 0, name);
    assert.ok(h.stats.maxGroupError < diag, `${name}: error ${h.stats.maxGroupError} vs diagonal ${diag}`);
  }
});

test('building twice gives byte-identical hierarchies', () => {
  for (const name of SMALL) assert.equal(hierarchyDigest(L.buildHierarchy(MESH_MAKERS[name]())), hierarchyDigest(fixture(name).hierarchy), name);
});

test('hierarchy digests match the pinned values (recorded on the author machine)', () => {
  for (const name of ALL) assert.equal(hierarchyDigest(fixture(name).hierarchy), golden.hierarchies[name], name);
});

test('other build options still give valid hierarchies', () => {
  const mesh = MESH_MAKERS.roughSphere();
  for (const options of [{ maxClusterTriangles: 32 }, { maxClusterTriangles: 256 }, { maxGroupClusters: 4 }, { maxGroupClusters: 32 }, { simplifyRatio: 0.3 }, { simplifyRatio: 0.7, acceptRatio: 0.9 }, { maxStuckRounds: 1 }, { maxClusterTriangles: 8, maxGroupClusters: 2 }]) {
    const h = L.buildHierarchy(mesh, options);
    const r = L.verifyHierarchy(h, { mesh });
    assert.equal(r.ok, true, r.ok ? '' : `${JSON.stringify(options)}: ${r.error.message}`);
    recheck(h, JSON.stringify(options));
  }
});

test('edge-case meshes build into valid hierarchies', (t) => {
  for (const name of Object.keys(SPECIAL_MAKERS)) {
    const mesh = SPECIAL_MAKERS[name]();
    const h = L.buildHierarchy(mesh);
    const r = L.verifyHierarchy(h, { mesh });
    assert.equal(r.ok, true, r.ok ? '' : `${name}: ${r.error.message}`);
    recheck(h, name);
    t.diagnostic(`${name}: triangles=${mesh.triangleCount} clusters=${h.clusterCount} groups=${h.groupCount} roots=${h.rootClusters.length} terminal=${h.stats.terminalClusters} levels=${h.levelCount}`);
  }
  const single = L.buildHierarchy(SPECIAL_MAKERS.singleTriangle());
  assert.deepEqual([single.clusterCount, single.groupCount, single.rootClusters.length, single.levelCount], [1, 0, 1, 1]);
});

test('the hierarchy owns its positions unless told otherwise', () => {
  const mesh = L.makeTerrain({ nx: 16, nz: 16 });
  const h = L.buildHierarchy(mesh);
  assert.notEqual(h.positions.buffer, mesh.positions.buffer);
  const before = hierarchyDigest(h);
  mesh.positions[4] = 12345;
  assert.equal(hierarchyDigest(h), before);
  const mesh2 = L.makeTerrain({ nx: 16, nz: 16 });
  assert.equal(L.buildHierarchy(mesh2, { copyPositions: false }).positions.buffer, mesh2.positions.buffer);
});

test('sourceTriangleMap: false drops the leaf map', () => {
  const mesh = L.makeTerrain({ nx: 16, nz: 16 });
  const h = L.buildHierarchy(mesh, { sourceTriangleMap: false });
  assert.equal(h.leafSourceTriangle, null);
  assert.equal(L.verifyHierarchy(h).ok, true);
  const r = L.verifyHierarchy(h, { mesh });
  assert.equal(r.ok, false);
  assert.equal(r.error.reason, 'H_LEAF_MAP');
});

test('buildHierarchy rejects invalid meshes and bad options', () => {
  const bad = (fn, code, reason) => assert.throws(fn, (e) => e instanceof L.GeoError && e.code === code && e.reason === reason, `${code}:${reason}`);
  const mesh = L.makeGrid({ nx: 4, nz: 4 });
  bad(() => L.buildHierarchy({}), L.ErrorCode.BAD_MESH, 'M_NOT_MESH');
  bad(() => L.buildHierarchy(L.createMesh(new Float32Array([0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1]), new Uint32Array([0, 2, 1, 0, 2, 3]))), L.ErrorCode.BAD_MESH, 'M_NON_MANIFOLD');
  bad(() => L.buildHierarchy(L.createMesh(new Float32Array([0, 0, 0, 1, 0, 0, NaN, 0, 1]), new Uint32Array([0, 2, 1]))), L.ErrorCode.BAD_MESH, 'M_NONFINITE');
  bad(() => L.buildHierarchy(mesh, { maxClusterTriangles: 4 }), L.ErrorCode.BAD_ARGUMENT, 'A_RANGE');
  bad(() => L.buildHierarchy(mesh, { maxClusterTriangles: 1000 }), L.ErrorCode.BAD_ARGUMENT, 'A_RANGE');
  bad(() => L.buildHierarchy(mesh, { maxClusterTriangles: 64.5 }), L.ErrorCode.BAD_ARGUMENT, 'A_NOT_INTEGER');
  bad(() => L.buildHierarchy(mesh, { maxGroupClusters: 1 }), L.ErrorCode.BAD_ARGUMENT, 'A_RANGE');
  bad(() => L.buildHierarchy(mesh, { simplifyRatio: 0.95 }), L.ErrorCode.BAD_ARGUMENT, 'A_RANGE');
  bad(() => L.buildHierarchy(mesh, { simplifyRatio: 0.6, acceptRatio: 0.5 }), L.ErrorCode.BAD_ARGUMENT, 'A_RANGE');
  bad(() => L.buildHierarchy(mesh, { simplifyRatio: NaN }), L.ErrorCode.BAD_ARGUMENT, 'A_NONFINITE');
  bad(() => L.buildHierarchy(mesh, { lod: 3 }), L.ErrorCode.BAD_ARGUMENT, 'A_UNKNOWN_KEY');
  bad(() => L.buildHierarchy(mesh, 7), L.ErrorCode.BAD_ARGUMENT, 'A_TYPE');
});
