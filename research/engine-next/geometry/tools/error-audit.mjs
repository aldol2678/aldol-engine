// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — what is the stored LOD error worth?
//
//   node tools/error-audit.mjs [--fixtures grid,terrain,sphere,roughSphere,building[,terrainLarge]] [--out <file.json>]
//
// For every group of every fixture this compares the stored step error with brute-force measurements made
// with an independent point-to-triangle distance (tests/fixtures/oracles.mjs):
//   brute      largest distance from a vertex the simplification removed to the group's output surface
//              (this is what the builder means to store)
//   forward    largest distance from sample points of the INPUT surface to the output surface
//   reverse    largest distance from sample points and vertices of the OUTPUT surface to the input surface
// Sample points: the centroid and the three edge midpoints of every triangle. Sampling can only
// under-estimate a true maximum, so the ratios printed here are lower bounds of the real ones.
// The result is a measurement, not a proof: the stored error is an estimate of the deviation, not a bound.
// terrainLarge is left out of the distance audit by default because it takes several minutes on its own.
//
// Two cheap counts are added for every fixture (terrainLarge always included):
//   zero threshold  triangles of the cut selected with an error threshold of 0 px. Groups whose stored error
//                   is 0 are never refined, so a mesh with flat parts is selected with fewer triangles than
//                   its source even at a threshold of 0.
//   folds           height fields only (terrain, terrainLarge): every source triangle faces up. LOD triangles
//                   whose projection on the ground plane has zero area ("vertical") or the opposite
//                   orientation ("overhang") show that simplification folded the surface there.
//                   Counted, not prevented: the flip test of the simplifier limits this, it does not rule it out.
import { writeFileSync } from 'node:fs';
import * as L from '../src/index.mjs';
import { pointTriangleDistanceSq } from '../src/simplify.mjs';
import { fixture } from '../tests/fixtures/meshes.mjs';
import { pointTriangleDistanceSqRef } from '../tests/fixtures/oracles.mjs';

const args = process.argv.slice(2);
const arg = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const names = arg('--fixtures', 'grid,terrain,sphere,roughSphere,building').split(',');
const outFile = arg('--out', '');
const report = { lab: L.LAB_VERSION, what: 'stored LOD step error versus brute-force distances; sampled, so ratios are lower bounds', distanceFunctions: null, fixtures: [] };

// 1. the library's distance function against the independent one (general, tiny, collinear, sliver triangles)
{
  const rng = L.makeRng(1);
  const worst = { general: 0, tiny: 0, collinear: 0, sliver: 0 };
  for (let i = 0; i < 200000; i++) {
    const kind = i % 11 === 0 ? 'collinear' : i % 13 === 0 ? 'sliver' : i % 7 === 0 ? 'tiny' : 'general';
    const v = Array.from({ length: 12 }, () => (rng.float() - 0.5) * (kind === 'tiny' ? 1e-3 : 100));
    if (kind === 'collinear') for (let k = 0; k < 3; k++) v[9 + k] = v[3 + k] + (v[6 + k] - v[3 + k]) * 0.3;
    if (kind === 'sliver') for (let k = 0; k < 3; k++) v[9 + k] = v[3 + k] + (v[6 + k] - v[3 + k]) * 0.3 + (rng.float() - 0.5) * 1e-7;
    const a = Math.sqrt(pointTriangleDistanceSq(...v)), b = Math.sqrt(pointTriangleDistanceSqRef(...v));
    const d = Math.abs(a - b) / Math.max(1e-12, Math.max(a, b));
    if (d > worst[kind]) worst[kind] = d;
  }
  report.distanceFunctions = { samples: 200000, worstRelativeDifference: worst };
  console.log(`distance functions, worst relative difference: ${JSON.stringify(worst)}`);
}

const trisOf = (h, clusters) => {
  const out = [];
  for (const c of clusters) for (let i = h.clusterIndexOffset[c]; i < h.clusterIndexOffset[c + 1]; i += 3) out.push(h.indices[i], h.indices[i + 1], h.indices[i + 2]);
  return out;
};
function distToSoup(P, x, y, z, tris) {
  let best = Infinity;
  for (let i = 0; i < tris.length; i += 3) {
    const a = tris[i] * 3, b = tris[i + 1] * 3, c = tris[i + 2] * 3;
    const d = pointTriangleDistanceSqRef(x, y, z, P[a], P[a + 1], P[a + 2], P[b], P[b + 1], P[b + 2], P[c], P[c + 1], P[c + 2]);
    if (d < best) best = d;
  }
  return Math.sqrt(best);
}
function samples(P, tris) {
  const out = [];
  for (let i = 0; i < tris.length; i += 3) {
    const a = tris[i] * 3, b = tris[i + 1] * 3, c = tris[i + 2] * 3;
    out.push((P[a] + P[b] + P[c]) / 3, (P[a + 1] + P[b + 1] + P[c + 1]) / 3, (P[a + 2] + P[b + 2] + P[c + 2]) / 3);
    out.push((P[a] + P[b]) / 2, (P[a + 1] + P[b + 1]) / 2, (P[a + 2] + P[b + 2]) / 2);
    out.push((P[b] + P[c]) / 2, (P[b + 1] + P[c + 1]) / 2, (P[b + 2] + P[c + 2]) / 2);
    out.push((P[c] + P[a]) / 2, (P[c + 1] + P[a + 1]) / 2, (P[c + 2] + P[a + 2]) / 2);
  }
  return out;
}
let failed = false;
for (const name of names) {
  const h = fixture(name).hierarchy, P = h.positions;
  let equal = 0, storedLarger = 0, storedSmaller = 0, worstUnder = 0, maxOver = 1;
  let fwdRatio = 0, revRatio = 0, zeroStep = 0, zeroStepDev = 0, monotoneBroken = 0, sumBroken = 0;
  for (let g = 0; g < h.groupCount; g++) {
    const inputs = Array.from(h.groupChildren.subarray(h.groupChildOffset[g], h.groupChildOffset[g + 1]));
    const outputs = Array.from({ length: h.groupOutCount[g] }, (_, k) => h.groupOutFirst[g] + k);
    const tin = trisOf(h, inputs), tout = trisOf(h, outputs);
    const vout = new Set(tout), vin = new Set(tin);
    let brute = 0, childErr = 0;
    for (const v of vin) if (!vout.has(v)) brute = Math.max(brute, distToSoup(P, P[v * 3], P[v * 3 + 1], P[v * 3 + 2], tout));
    for (const c of inputs) if (h.clusterSelfGroup[c] >= 0) childErr = Math.max(childErr, h.groupError[h.clusterSelfGroup[c]]);
    if (!(h.groupError[g] >= childErr)) monotoneBroken++;
    if (h.groupError[g] !== childErr + h.groupStepError[g]) sumBroken++;
    const stored = h.groupStepError[g];
    if (Math.abs(stored - brute) <= 1e-6 * (1 + brute)) equal++;
    else if (stored > brute) { storedLarger++; maxOver = Math.max(maxOver, stored / Math.max(brute, 1e-300)); }
    else { storedSmaller++; worstUnder = Math.max(worstUnder, brute - stored); }
    let f = 0, r = 0;
    const si = samples(P, tin), so = samples(P, tout);
    for (let i = 0; i < si.length; i += 3) f = Math.max(f, distToSoup(P, si[i], si[i + 1], si[i + 2], tout));
    for (let i = 0; i < so.length; i += 3) r = Math.max(r, distToSoup(P, so[i], so[i + 1], so[i + 2], tin));
    for (const v of vout) r = Math.max(r, distToSoup(P, P[v * 3], P[v * 3 + 1], P[v * 3 + 2], tin));
    if (stored > 0) { fwdRatio = Math.max(fwdRatio, f / stored); revRatio = Math.max(revRatio, r / stored); }
    else { zeroStep++; zeroStepDev = Math.max(zeroStepDev, f, r); }
  }
  // accumulated error: source vertices against the coarsest cut
  const root = trisOf(h, Array.from(h.rootClusters));
  let sourceToCoarsest = 0;
  const step = Math.max(1, Math.floor(h.vertexCount / 3000));
  for (let v = 0; v < h.vertexCount; v += step) sourceToCoarsest = Math.max(sourceToCoarsest, distToSoup(P, P[v * 3], P[v * 3 + 1], P[v * 3 + 2], root));
  const row = {
    fixture: name, sourceTriangles: h.sourceTriangleCount, groups: h.groupCount,
    storedEqualsBruteForce: equal, storedLargerThanBruteForce: storedLarger, storedSmallerThanBruteForce: storedSmaller, worstShortfall: worstUnder,
    denseForwardOverStoredMax: Math.round(fwdRatio * 1000) / 1000, denseReverseOverStoredMax: Math.round(revRatio * 1000) / 1000,
    zeroStepGroups: zeroStep, zeroStepGroupsMaxDeviation: zeroStepDev,
    monotonicityViolations: monotoneBroken, errorSumViolations: sumBroken,
    sourceVerticesToCoarsestCutMax: Math.round(sourceToCoarsest * 1000) / 1000, maxGroupError: Math.round(h.stats.maxGroupError * 1000) / 1000,
    accumulatedRatio: h.stats.maxGroupError > 0 ? Math.round((sourceToCoarsest / h.stats.maxGroupError) * 1000) / 1000 : 0,
  };
  report.fixtures.push(row);
  console.log(`${name}: groups ${row.groups}; stored==brute ${equal}, stored>brute ${storedLarger}, stored<brute ${storedSmaller}; dense forward/stored max ${row.denseForwardOverStoredMax}, reverse/stored max ${row.denseReverseOverStoredMax}; zero-step groups ${zeroStep} (max deviation ${zeroStepDev.toExponential(2)}); monotonicity violations ${monotoneBroken}; source vertices -> coarsest cut ${row.sourceVerticesToCoarsestCutMax} vs max group error ${row.maxGroupError} (ratio ${row.accumulatedRatio})`);
  if (storedSmaller > 0 || monotoneBroken > 0 || sumBroken > 0) failed = true;
}
// 3. cheap counts: the cut at a threshold of 0 px, and folded triangles on height fields
report.zeroThreshold = [];
report.folds = [];
const HEIGHT_FIELDS = ['terrain', 'terrainLarge'];
for (const name of [...new Set([...names, ...HEIGHT_FIELDS])]) {
  const h = fixture(name).hierarchy;
  // any view will do: with a threshold of 0 the rule "projected error > 0" does not depend on the eye
  const a = h.aabb;
  const view = L.createView({ position: [(a[0] + a[3]) / 2, a[4] + (a[3] - a[0]) + 1, (a[2] + a[5]) / 2], forward: [0, -1, 0], up: [0, 0, 1], near: 0.1, far: 1e7 });
  const cut = L.createSelector(h).select(view, { errorThresholdPx: 0, frustumCull: false });
  let zeroGroups = 0;
  for (let g = 0; g < h.groupCount; g++) if (h.groupError[g] === 0) zeroGroups++;
  const z = { fixture: name, sourceTriangles: h.sourceTriangleCount, cutTrianglesAtZeroThreshold: cut.triangles, groups: h.groupCount, groupsWithZeroError: zeroGroups, cutValid: L.checkCutOrThrow(h, cut.clusters).valid };
  report.zeroThreshold.push(z);
  console.log(`${name}: threshold 0 px selects ${z.cutTrianglesAtZeroThreshold} of ${z.sourceTriangles} source triangles (${zeroGroups} of ${h.groupCount} groups have a stored error of 0); cut valid: ${z.cutValid}`);
  if (!z.cutValid) failed = true;
  if (!HEIGHT_FIELDS.includes(name)) continue;
  const P = h.positions, ix = h.indices, off = h.clusterIndexOffset;
  const perLevel = Array.from({ length: h.levelCount }, (_, level) => ({ level, triangles: 0, vertical: 0, overhang: 0 }));
  for (let c = 0; c < h.clusterCount; c++) {
    const s = perLevel[h.clusterLevel[c]];
    for (let i = off[c]; i < off[c + 1]; i += 3) {
      const p0 = ix[i] * 3, p1 = ix[i + 1] * 3, p2 = ix[i + 2] * 3;
      // signed area of the projection on the ground plane (float32 inputs, double arithmetic); > 0 = faces up
      const area = (P[p1 + 2] - P[p0 + 2]) * (P[p2] - P[p0]) - (P[p1] - P[p0]) * (P[p2 + 2] - P[p0 + 2]);
      s.triangles++;
      if (area === 0) s.vertical++; else if (area < 0) s.overhang++;
    }
  }
  const lod = perLevel.slice(1);
  const f = {
    fixture: name, sourceTriangles: perLevel[0].triangles, sourceVertical: perLevel[0].vertical, sourceOverhang: perLevel[0].overhang,
    lodTrianglesAboveSource: lod.reduce((n, s) => n + s.triangles, 0), vertical: lod.reduce((n, s) => n + s.vertical, 0), overhang: lod.reduce((n, s) => n + s.overhang, 0), perLevel,
  };
  report.folds.push(f);
  console.log(`${name}: folds in the simplified levels: ${f.vertical} vertical and ${f.overhang} overhanging of ${f.lodTrianglesAboveSource} triangles (source level: ${f.sourceVertical} and ${f.sourceOverhang} of ${f.sourceTriangles})`);
  // the source of a height field has neither; if it had, this count would mean nothing
  if (f.sourceVertical !== 0 || f.sourceOverhang !== 0) failed = true;
}
report.verdict = failed ? 'FAIL' : 'PASS (stored step error equals the brute-force vertex distance and errors are monotone; the dense ratios above 1 show it is an estimate, not a bound; folds are counted, not judged)';
console.log(`verdict: ${report.verdict}`);
if (outFile !== '') writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n');
process.exit(failed ? 1 : 0);
