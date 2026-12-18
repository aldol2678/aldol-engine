// Self test: the LOD error values. What is stored is an estimate (largest distance from a removed vertex
// to the simplified surface, accumulated along the chain of groups), not a proven bound on the deviation
// of the surface. These tests pin down exactly what is and what is not true of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../../src/index.mjs';
import { pointTriangleDistanceSq } from '../../src/simplify.mjs';
import { fixture } from '../fixtures/meshes.mjs';
import { pointTriangleDistanceSqRef, randomCut } from '../fixtures/oracles.mjs';

function trianglesOf(h, clusters) {
  const out = [];
  for (const c of clusters) for (let i = h.clusterIndexOffset[c]; i < h.clusterIndexOffset[c + 1]; i++) out.push(h.indices[i]);
  return out;
}
function distanceToSoup(P, x, y, z, tris) {
  let best = Infinity;
  for (let i = 0; i < tris.length; i += 3) {
    const a = tris[i] * 3, b = tris[i + 1] * 3, c = tris[i + 2] * 3;
    const d = pointTriangleDistanceSqRef(x, y, z, P[a], P[a + 1], P[a + 2], P[b], P[b + 1], P[b + 2], P[c], P[c + 1], P[c + 2]);
    if (d < best) best = d;
  }
  return Math.sqrt(best);
}
const groupInputs = (h, g) => Array.from(h.groupChildren.subarray(h.groupChildOffset[g], h.groupChildOffset[g + 1]));
const groupOutputs = (h, g) => Array.from({ length: h.groupOutCount[g] }, (_, k) => h.groupOutFirst[g] + k);

test('the two point-triangle distance functions agree, also on slivers and on triangles without area', () => {
  const rng = L.makeRng(1);
  const worst = { general: 0, tiny: 0, collinear: 0, sliver: 0, point: 0 };
  for (let i = 0; i < 60000; i++) {
    const scale = i % 7 === 0 ? 1e-3 : 100;
    const v = Array.from({ length: 12 }, () => (rng.float() - 0.5) * scale);
    let kind = i % 7 === 0 ? 'tiny' : 'general';
    if (i % 11 === 0) { for (let k = 0; k < 3; k++) v[9 + k] = v[3 + k] + (v[6 + k] - v[3 + k]) * (rng.float() * 3 - 1); kind = 'collinear'; }
    else if (i % 13 === 0) { const eps = [1e-2, 1e-4, 1e-6][i % 3]; for (let k = 0; k < 3; k++) v[9 + k] = v[3 + k] + (v[6 + k] - v[3 + k]) * 0.3 + (rng.float() - 0.5) * eps * scale; kind = 'sliver'; }
    else if (i % 17 === 0) { for (let k = 0; k < 3; k++) { v[6 + k] = v[3 + k]; v[9 + k] = v[3 + k]; } kind = 'point'; }
    const a = Math.sqrt(pointTriangleDistanceSq(...v)), b = Math.sqrt(pointTriangleDistanceSqRef(...v));
    worst[kind] = Math.max(worst[kind], Math.abs(a - b) / Math.max(1e-300, a, b));
  }
  for (const [kind, w] of Object.entries(worst)) assert.ok(w < 1e-9, `${kind}: relative difference ${w}`);
  // hand-checked values
  const d = (p, a, b, c) => Math.sqrt(pointTriangleDistanceSq(...p, ...a, ...b, ...c));
  const A = [0, 0, 0], B = [4, 0, 0], C = [0, 4, 0];
  assert.equal(d([1, 1, 5], A, B, C), 5); // above the inside
  assert.equal(d([-3, -4, 0], A, B, C), 5); // nearest is the corner A
  assert.equal(d([2, -7, 0], A, B, C), 7); // nearest is the edge AB
  assert.ok(Math.abs(d([4, 4, 0], A, B, C) - Math.sqrt(8)) < 1e-12); // nearest is the middle of the edge BC
  assert.equal(d([2, 0, 3], A, B, [2, 0, 0]), 3); // a triangle without area: the segment AB
  assert.equal(d([9, 0, 0], A, B, [2, 0, 0]), 5);
  assert.equal(d([0, 3, 4], A, A, A), 5); // a single point
});

test('the stored step error is the largest distance from a removed vertex to the simplified group', (t) => {
  for (const name of ['terrain', 'sphere', 'roughSphere', 'building']) {
    const h = fixture(name).hierarchy, P = h.positions;
    let exact = 0, larger = 0, removedTotal = 0;
    for (let g = 0; g < h.groupCount; g++) {
      const tin = trianglesOf(h, groupInputs(h, g)), tout = trianglesOf(h, groupOutputs(h, g));
      const kept = new Set(tout);
      let brute = 0;
      for (const v of new Set(tin)) {
        if (kept.has(v)) continue;
        removedTotal++;
        brute = Math.max(brute, distanceToSoup(P, P[v * 3], P[v * 3 + 1], P[v * 3 + 2], tout));
      }
      const stored = h.groupStepError[g];
      // the builder searches near the vertex, so its value may only be larger than the true minimum
      assert.ok(stored >= brute * (1 - 1e-9) - 1e-12, `${name} group ${g}: stored ${stored} is below the true distance ${brute}`);
      if (Math.abs(stored - brute) <= 1e-6 * (1 + brute)) exact++; else larger++;
      // every vertex of the output already belonged to the input
      for (const v of kept) assert.ok(tin.includes(v));
    }
    assert.ok(removedTotal > 0);
    assert.ok(larger <= h.groupCount * 0.1, `${name}: the near search missed the nearest triangle in ${larger} groups`);
    t.diagnostic(`${name}: ${h.groupCount} groups, ${removedTotal} removed vertices, stored == brute force in ${exact}, stored larger in ${larger}`);
  }
});

test('the group error accumulates along the chain: error = largest input error + own step', () => {
  for (const name of ['terrain', 'sphere', 'roughSphere', 'building', 'terrainLarge']) {
    const h = fixture(name).hierarchy;
    for (let g = 0; g < h.groupCount; g++) {
      let below = 0;
      for (const c of groupInputs(h, g)) { const s = h.clusterSelfGroup[c]; if (s >= 0) below = Math.max(below, h.groupError[s]); }
      assert.equal(h.groupError[g], below + h.groupStepError[g], `${name} group ${g}`);
      assert.ok(h.groupStepError[g] >= 0 && Number.isFinite(h.groupError[g]));
      for (const c of groupInputs(h, g)) { const s = h.clusterSelfGroup[c]; if (s >= 0) assert.ok(h.groupError[s] <= h.groupError[g]); }
    }
    assert.equal(h.stats.maxGroupError, Math.max(0, ...h.groupError));
  }
});

test('a flat mesh has exactly zero error at every level', () => {
  const h = fixture('grid').hierarchy;
  assert.ok(h.groupCount > 0);
  for (let g = 0; g < h.groupCount; g++) assert.equal(h.groupError[g], 0);
  // and the simplified levels really are the same surface: every source vertex lies on the root triangles
  const root = trianglesOf(h, Array.from(h.rootClusters)), P = h.positions;
  for (let v = 0; v < h.vertexCount; v += 7) assert.ok(distanceToSoup(P, P[v * 3], P[v * 3 + 1], P[v * 3 + 2], root) < 1e-9);
});

// The honest part: sampled away from the vertices, and measured in both directions, the deviation of one
// simplification step can exceed the stored step error. The full table is made by tools/error-audit.mjs;
// here a subset guards the documented empirical factor.
const DOCUMENTED_FACTOR = 3;
test(`sampled two-sided deviation of a step stays within ${DOCUMENTED_FACTOR}x the stored step error (empirical, not proven)`, (t) => {
  for (const [name, every] of [['terrain', 1], ['roughSphere', 3], ['building', 5]]) {
    const h = fixture(name).hierarchy, P = h.positions;
    let forward = 0, reverse = 0, checked = 0, zeroDeviation = 0;
    for (let g = 0; g < h.groupCount; g += every) {
      const tin = trianglesOf(h, groupInputs(h, g)), tout = trianglesOf(h, groupOutputs(h, g));
      const centroids = (tris, other) => {
        let worst = 0;
        for (let i = 0; i < tris.length; i += 3) {
          const a = tris[i] * 3, b = tris[i + 1] * 3, c = tris[i + 2] * 3;
          worst = Math.max(worst, distanceToSoup(P, (P[a] + P[b] + P[c]) / 3, (P[a + 1] + P[b + 1] + P[c + 1]) / 3, (P[a + 2] + P[b + 2] + P[c + 2]) / 3, other));
        }
        return worst;
      };
      const f = centroids(tin, tout), r = centroids(tout, tin), step = h.groupStepError[g];
      checked++;
      if (step > 0) { forward = Math.max(forward, f / step); reverse = Math.max(reverse, r / step); }
      else { zeroDeviation = Math.max(zeroDeviation, f, r); }
    }
    assert.ok(forward <= DOCUMENTED_FACTOR && reverse <= DOCUMENTED_FACTOR, `${name}: forward ${forward}, reverse ${reverse}`);
    // a step that claims zero error must really have changed nothing
    assert.ok(zeroDeviation < 1e-6, `${name}: a zero-error step moved the surface by ${zeroDeviation}`);
    t.diagnostic(`${name}: ${checked} groups sampled at triangle centroids, deviation / stored step error: input->output ${forward.toFixed(3)}, output->input ${reverse.toFixed(3)}`);
  }
});

test('source vertices stay within the stored error of the cut that replaces them (empirical)', (t) => {
  for (const name of ['terrain', 'sphere', 'roughSphere']) {
    const h = fixture(name).hierarchy, P = h.positions, rng = L.makeRng(4);
    let worstRatio = 0, cuts = 0;
    const check = (clusters, label) => {
      let claimed = 0;
      for (const c of clusters) { const s = h.clusterSelfGroup[c]; if (s >= 0) claimed = Math.max(claimed, h.groupError[s]); }
      const tris = trianglesOf(h, clusters);
      let measured = 0;
      for (let v = 0; v < h.vertexCount; v += 5) measured = Math.max(measured, distanceToSoup(P, P[v * 3], P[v * 3 + 1], P[v * 3 + 2], tris));
      assert.ok(measured <= claimed * (1 + 1e-9) + 1e-9, `${name} ${label}: a source vertex is ${measured} from the cut, stored error ${claimed}`);
      if (claimed > 0) worstRatio = Math.max(worstRatio, measured / claimed);
      cuts++;
    };
    check(Array.from(h.rootClusters), 'coarsest cut');
    for (let i = 0; i < 2; i++) check(randomCut(h, rng, 0.5).clusters, `random cut ${i}`);
    t.diagnostic(`${name}: ${cuts} cuts, largest measured / stored = ${worstRatio.toFixed(3)}`);
  }
});
