// Self test: a cut through the hierarchy covers the surface exactly once — no overlap, no hole, no crack.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../../src/index.mjs';
import { MESH_MAKERS, SPECIAL_MAKERS, SMALL, fixture } from '../fixtures/meshes.mjs';
import { topology, meshTriangles, clusterTriangles, borderVertexSet, randomCut, cutOf, coverageXZ, originRayCrossings } from '../fixtures/oracles.mjs';

const subjects = () => {
  const list = SMALL.map((name) => ({ name, mesh: fixture(name).mesh, h: fixture(name).hierarchy }));
  for (const name of ['twoSpheres', 'terrainWithHole', 'strip']) {
    const mesh = SPECIAL_MAKERS[name]();
    list.push({ name, mesh, h: L.buildHierarchy(mesh) });
  }
  return list;
};

test('random cuts keep the topology of the source mesh (test-side oracle) and checkCut agrees', (t) => {
  for (const { name, mesh, h } of subjects()) {
    const src = topology(meshTriangles(mesh));
    const border = borderVertexSet(meshTriangles(mesh));
    assert.equal(src.duplicateDirected, 0);
    const rng = L.makeRng(4242);
    let cuts = 0, coarsest = Infinity;
    for (const p of [1, 0, 0.5, 0.9, 0.7, 0.3, 0.95, 0.8, 0.6, 0.99, 0.5, 0.85]) {
      const cut = randomCut(h, rng, p);
      const top = topology(clusterTriangles(h, cut.clusters));
      assert.equal(top.duplicateDirected, 0, `${name} p=${p}: a directed edge is used twice (overlap or flipped triangle)`);
      assert.equal(top.euler, src.euler, `${name} p=${p}: Euler characteristic changed`);
      assert.equal(top.loops, src.loops, `${name} p=${p}: number of border loops changed`);
      if (src.open.length === 0) assert.equal(top.open.length, 0, `${name} p=${p}: a closed mesh got open edges`);
      for (const [u, v] of top.open) assert.ok(border.has(u) && border.has(v), `${name} p=${p}: open edge ${u}-${v} away from the source border (crack)`);
      const r = L.checkCut(h, Uint32Array.from(cut.clusters));
      assert.equal(r.ok, true);
      assert.equal(r.value.valid, true, `${name} p=${p}: ${JSON.stringify(r.value)}`);
      assert.deepEqual([r.value.triangles, r.value.euler, r.value.openEdges, r.value.boundaryLoops, r.value.duplicateDirectedEdges, r.value.refinedGroups], [top.triangles, top.euler, top.open.length, top.loops, 0, cut.refined.size]);
      assert.deepEqual([r.value.source.euler, r.value.source.openEdges, r.value.source.boundaryLoops, r.value.source.triangles], [src.euler, src.open.length, src.loops, mesh.triangleCount]);
      if (p === 1) assert.equal(top.triangles, mesh.triangleCount);
      coarsest = Math.min(coarsest, top.triangles);
      cuts++;
    }
    t.diagnostic(`${name}: ${cuts} cuts, source triangles=${mesh.triangleCount}, coarsest cut=${coarsest}, euler=${src.euler}, border loops=${src.loops}`);
  }
});

test('coverage sampling: any cut of a terrain covers every interior point exactly once (signed)', (t) => {
  // signed coverage 1 = no hole and no doubled level. A fold of the simplified surface (covering 3,
  // signed 1) is a quality defect of the simplifier, not of the cut: it is counted and bounded, not hidden.
  for (const name of ['terrain', 'terrainLarge']) {
    const h = fixture(name).hierarchy;
    const a = h.aabb, rng = L.makeRng(7);
    const samples = [];
    for (let i = 0; i < (name === 'terrain' ? 300 : 60); i++) samples.push([a[0] + (a[3] - a[0]) * (0.1 + 0.8 * rng.float()), a[2] + (a[5] - a[2]) * (0.1 + 0.8 * rng.float())]);
    const cutRng = L.makeRng(11);
    let folds = 0, total = 0;
    for (const p of [1, 0, 0.5, 0.8, 0.3, 0.9, 0.6]) {
      const tris = clusterTriangles(h, randomCut(h, cutRng, p).clusters);
      for (const [x, z] of samples) {
        const c = coverageXZ(h.positions, tris, x, z);
        assert.equal(c.signed, 1, `${name} p=${p}: point (${x}, ${z}) has signed coverage ${c.signed}`);
        if (c.covering !== 1) folds++;
        if (p === 1) assert.equal(c.covering, 1);
        total++;
      }
    }
    t.diagnostic(`${name}: ${folds} of ${total} samples lie under a fold of a simplified level`);
    assert.ok(folds <= total * 0.02, `${name}: ${folds} of ${total} samples lie under a fold`);
  }
});

test('coverage sampling: any cut of a sphere is crossed exactly once by every ray from its centre', () => {
  for (const name of ['sphere', 'roughSphere']) {
    const h = fixture(name).hierarchy;
    const rng = L.makeRng(13);
    const rays = [];
    for (let i = 0; i < 150; i++) rays.push([rng.float() * 2 - 1, rng.float() * 2 - 1, rng.float() * 2 - 1]);
    const cutRng = L.makeRng(17);
    for (const p of [1, 0, 0.5, 0.8, 0.3, 0.9, 0.6]) {
      const tris = clusterTriangles(h, randomCut(h, cutRng, p).clusters);
      for (const d of rays) assert.equal(originRayCrossings(h.positions, tris, d), 1, `${name} p=${p}: ray ${d}`);
    }
  }
});

test('checkCut detects a hole, an overlap and a level mix', () => {
  for (const name of ['terrain', 'sphere', 'building']) {
    const h = fixture(name).hierarchy;
    const rng = L.makeRng(23);
    // a cut with several refined groups (a random cut can also stop at the root; draw again then)
    let refined = new Set(), clusters = [];
    for (let tries = 0; refined.size < 3 && tries < 100; tries++) ({ refined, clusters } = randomCut(h, rng, 0.8));
    assert.ok(refined.size >= 3);
    assert.equal(L.checkCutOrThrow(h, Uint32Array.from(clusters)).valid, true);
    // hole: drop one cluster
    const hole = clusters.filter((_, i) => i !== (clusters.length >> 1));
    const r1 = L.checkCutOrThrow(h, Uint32Array.from(hole));
    assert.equal(r1.valid, false);
    assert.equal(r1.structureOk, false);
    assert.equal(r1.geometryOk, false);
    assert.ok(r1.missingClusters >= 1);
    // overlap: add a cluster of a refined group next to that group's inputs
    const g = [...refined][0];
    const over = [...new Set([...clusters, h.groupOutFirst[g]])].sort((x, y) => x - y);
    const r2 = L.checkCutOrThrow(h, Uint32Array.from(over));
    assert.equal(r2.valid, false);
    assert.equal(r2.structureOk, false);
    // level mix: refine a group only partly (keep its outputs but also remove one input)
    // level mix: one input cluster of a refined group is replaced by nothing while its siblings stay
    const some = [...refined].find((q) => clusters.includes(h.groupChildren[h.groupChildOffset[q]]));
    assert.ok(some !== undefined);
    const first = h.groupChildren[h.groupChildOffset[some]];
    const r3 = L.checkCutOrThrow(h, Uint32Array.from(clusters.filter((c) => c !== first)));
    assert.equal(r3.valid, false);
    assert.equal(r3.structureOk, false);
    assert.equal(r3.missingClusters, 1);
    // every cluster at once is not a cut either
    const all = Uint32Array.from({ length: h.clusterCount }, (_, i) => i);
    const r4 = L.checkCutOrThrow(h, all);
    assert.equal(r4.valid, false);
    assert.ok(r4.duplicateDirectedEdges > 0);
    // nothing at all
    assert.equal(L.checkCutOrThrow(h, new Uint32Array(0)).valid, false);
  }
});

test('checkCut tells geometry from structure: a crack made of well-formed clusters', () => {
  // two neighbouring groups cut at different levels are fine; the same clusters with one group's output
  // swapped for its input WITHOUT the closure rule are structurally wrong.
  const h = fixture('terrainLarge').hierarchy;
  const top = h.groupCount - 1;
  // refine a child group while its consumer is not refined: the structure check must refuse it
  const child = h.clusterSelfGroup[h.groupChildren[h.groupChildOffset[top]]];
  assert.ok(child >= 0);
  const refinedWrong = new Set([child]);
  const clusters = cutOf(h, refinedWrong);
  const r = L.checkCutOrThrow(h, Uint32Array.from(clusters));
  assert.equal(r.structureOk, false);
  assert.equal(r.valid, false);
});

test('checkCut rejects malformed input', () => {
  const h = fixture('grid').hierarchy;
  const bad = (value, reason) => {
    const r = L.checkCut(h, value);
    assert.equal(r.ok, false);
    assert.equal(r.error.reason, reason);
  };
  bad([0, 1], 'K_TYPE');
  bad(new Int32Array([0, 1]), 'K_TYPE');
  bad(new Uint32Array([1, 0]), 'K_ORDER');
  bad(new Uint32Array([0, 0]), 'K_ORDER');
  bad(new Uint32Array([h.clusterCount]), 'K_RANGE');
  bad(new Uint32Array(new SharedArrayBuffer(8)), 'K_TYPE');
  const r = L.checkCut({}, new Uint32Array([0]));
  assert.equal(r.ok, false);
  assert.equal(r.error.reason, 'H_NOT_HIERARCHY');
});
