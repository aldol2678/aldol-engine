// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — CPU measurements of one stage.
//
//   node --expose-gc tools/measure.mjs --stage small|1M|sphere1M|10M|100M|city [--out <file.json>]
//
// One stage per process, so that memory numbers belong to that stage only. Everything printed is measured
// in this run on this machine. These are CPU sandbox numbers of a reference implementation:
//   - nothing is rasterised, no GPU and no browser is involved, no frame rate is derived or implied;
//   - "selected" means "in the cluster list selection returned", not "drawn" and not "visible".
// The five kinds of numbers are kept apart on purpose:
//   counts      source / stored over all levels / resident / selected triangles (unique vs instanced for the city)
//   cost        time (wall and CPU) and memory after each phase: generate, validate, build, verify,
//               page table, selection, streaming
//   accuracy    cut validity, projected-error criterion, frustum- and cone-culling checks (brute force)
//   cache       byte budget results per scenario
//   failures    denied requests, coarser frames, detail never reached under a budget, failed loads,
//               phases that could not run
// When a phase fails (for a large stage typically for lack of memory) the report is still written with what
// was measured up to that point, and the stage ends INCOMPLETE. The report is also written after every phase,
// so a stage that is killed from outside leaves the phases it completed.
import { renameSync, writeFileSync } from 'node:fs';
import { cpus, totalmem, release, arch, platform } from 'node:os';
import * as L from '../src/index.mjs';

const args = process.argv.slice(2);
const arg = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const stage = arg('--stage', 'small');
const outFile = arg('--out', '');
const STAGES = {
  small: { kind: 'terrain', nx: 128, nz: 96, repeats: 5, frames: 31 },
  '1M': { kind: 'terrain', nx: 1000, nz: 500, repeats: 7, frames: 61 },
  sphere1M: { kind: 'sphere', n: 289, repeats: 7, frames: 61 },
  '10M': { kind: 'terrain', nx: 2500, nz: 2000, repeats: 5, frames: 61 },
  '100M': { kind: 'terrain', nx: 10000, nz: 5000, repeats: 3, frames: 31 },
  city: { kind: 'city', side: 32, repeats: 5, frames: 61 },
};
const cfg = STAGES[stage];
if (!cfg) { console.error(`unknown stage ${stage}`); process.exit(2); }

const gc = typeof globalThis.gc === 'function' ? globalThis.gc : null;
const MiB = 1048576;
const round = (x, d = 3) => Math.round(x * 10 ** d) / 10 ** d;
// Memory is read after two forced collections: buffers found dead by the first one are released in the
// background and are only certain to be gone (and off the counters) once the second one has started.
const mem = () => {
  if (gc) { gc(); gc(); }
  const m = process.memoryUsage();
  return { rssMiB: round(m.rss / MiB, 1), heapUsedMiB: round(m.heapUsed / MiB, 1), arrayBuffersMiB: round(m.arrayBuffers / MiB, 1), peakRssMiB: round(process.resourceUsage().maxRSS / 1024, 1) };
};
const report = {
  lab: L.LAB_VERSION, stage, config: cfg, startedAt: new Date().toISOString(),
  what: 'CPU sandbox measurement of a reference implementation. No GPU, no browser, no rasterisation; no frame rate is derived.',
  environment: { node: process.version, v8: process.versions.v8, platform: platform(), arch: arch(), kernel: release(), cpuModel: cpus()[0]?.model ?? 'unknown', logicalCpus: cpus().length, totalMemMiB: round(totalmem() / MiB, 0), exposeGc: gc !== null },
  counts: {}, cost: { phases: [] }, accuracy: {}, cache: [], failures: [], notRun: [],
};
// The report so far is written after every phase (temporary file, then rename), so that a stage that is
// stopped from outside - for example by tools/memory-guard.sh - still leaves what was measured.
function writePartial() {
  if (outFile === '') return;
  const partial = { ...report, verdict: 'INCOMPLETE (written after a phase; if this is what is on disk, the stage did not reach its end)' };
  writeFileSync(`${outFile}.partial`, JSON.stringify(partial, null, 2) + '\n');
  renameSync(`${outFile}.partial`, outFile);
}
// Runs one phase and records wall time, CPU time and memory after it.
function phase(name, fn) {
  const c0 = process.cpuUsage(), t0 = process.hrtime.bigint();
  let value;
  try {
    value = fn();
  } catch (e) {
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    report.cost.phases.push({ phase: name, status: 'FAIL', wallMs: round(ms, 1), error: e && e.code ? `${e.code}:${e.reason}` : String(e && e.message ? e.message : e), memoryAtFailure: mem() });
    report.failures.push({ where: name, kind: 'PHASE_FAILED', detail: String(e && e.message ? e.message : e) });
    console.log(`[${name}] FAILED after ${round(ms, 1)} ms: ${e && e.message}`);
    throw e;
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6, c1 = process.cpuUsage(c0);
  const entry = { phase: name, status: 'OK', wallMs: round(ms, 1), cpuMs: round((c1.user + c1.system) / 1000, 1), memoryAfter: mem() };
  report.cost.phases.push(entry);
  console.log(`[${name}] wall ${entry.wallMs} ms, cpu ${entry.cpuMs} ms, rss ${entry.memoryAfter.rssMiB} MiB, typed arrays ${entry.memoryAfter.arrayBuffersMiB} MiB, peak rss ${entry.memoryAfter.peakRssMiB} MiB`);
  writePartial();
  return value;
}
const sum = (list) => list.reduce((x, y) => x + y, 0);
const median = (list) => { const s = list.slice().sort((a, b) => a - b); return s.length === 0 ? 0 : s[(s.length - 1) >> 1]; };
const percentile = (sorted, q) => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]);
function timed(repeats, fn) {
  const times = [];
  let value;
  for (let i = 0; i < repeats; i++) {
    const t0 = process.hrtime.bigint();
    value = fn();
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  return { value, firstMs: round(times[0]), minMs: round(Math.min(...times)), medianMs: round(median(times)), maxMs: round(Math.max(...times)), repeats };
}
function finish(code) {
  report.finishedAt = new Date().toISOString();
  report.peakRssMiB = round(process.resourceUsage().maxRSS / 1024, 1);
  if (outFile !== '') writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n');
  console.log(`peak rss ${report.peakRssMiB} MiB; failures recorded: ${report.failures.length}; not run: ${report.notRun.length}`);
  process.exit(code);
}

function main() {
  // ---- the mesh ----------------------------------------------------------------------------------------
  let mesh, transforms = undefined, label;
  if (cfg.kind === 'terrain') {
    label = `terrain ${cfg.nx} x ${cfg.nz} cells, seed 2678 (open surface)`;
    mesh = phase('generate', () => L.makeTerrain({ nx: cfg.nx, nz: cfg.nz }));
  } else if (cfg.kind === 'sphere') {
    label = `rough sphere n=${cfg.n}, seed 2678 (closed surface)`;
    mesh = phase('generate', () => L.makeSphere({ n: cfg.n, radius: 500, roughness: 0.2 }));
  } else {
    label = `one building (closed surface), ${cfg.side} x ${cfg.side} instances`;
    mesh = phase('generate', () => L.makeBuilding({ seed: 7 }));
  }
  console.log(`stage ${stage}: ${label}; ${mesh.triangleCount} source triangles, ${mesh.vertexCount} vertices`);
  const meshInfo = phase('validate', () => L.validateMeshOrThrow(mesh));
  // copyPositions: false - the hierarchy shares the vertex array of the mesh (which this tool never modifies)
  const h = phase('build', () => L.buildHierarchy(mesh, { copyPositions: false }));
  const verified = phase('verify', () => L.verifyHierarchyOrThrow(h, { mesh }));
  const table = phase('pageTable', () => L.buildPageTable(h));

  const a = h.aabb, sizeX = a[3] - a[0], sizeZ = a[5] - a[2];
  const cityPitch = cfg.kind === 'city' ? Math.max(sizeX, sizeZ) * 1.6 : 0;
  const offsets = []; // translation of every instance (the city uses translations only)
  if (cfg.kind === 'city') {
    const list = [];
    for (let i = 0; i < cfg.side; i++) for (let j = 0; j < cfg.side; j++) { offsets.push([i * cityPitch, 0, j * cityPitch]); list.push(L.createTransform({ translation: [i * cityPitch, 0, j * cityPitch] })); }
    transforms = list;
  } else offsets.push([0, 0, 0]);
  const scene = L.createScene(h, transforms);
  const instances = scene.instanceCount;
  let rootTriangles = 0;
  for (let i = 0; i < h.rootClusters.length; i++) rootTriangles += (h.clusterIndexOffset[h.rootClusters[i] + 1] - h.clusterIndexOffset[h.rootClusters[i]]) / 3;
  report.counts = {
    note: 'source = triangles of the input mesh. lod = triangles stored over all levels of the hierarchy (what a store holds). resident = triangles in pages held by the cache. selected = triangles in the cluster list selection returned.',
    mesh: label,
    sourceTrianglesUnique: mesh.triangleCount,
    sourceVertices: mesh.vertexCount,
    instances,
    sourceTrianglesInstanced: mesh.triangleCount * instances,
    instancedNote: instances > 1 ? 'instanced = the same unique triangles repeated per instance; it is NOT unique geometry' : 'single instance: instanced equals unique',
    leafClusters: h.leafClusterCount, clusters: h.clusterCount, groups: h.groupCount, levels: h.levelCount,
    lodTrianglesAllLevels: h.stats.lodTriangles, rootClusters: h.rootClusters.length, rootTriangles, terminalClusters: h.stats.terminalClusters,
    maxGroupError: h.stats.maxGroupError,
    pages: table.pageCount, pageBytesTotal: table.totalBytes, pageBytesRoot: table.pageBytes[table.rootPage],
    pageBytesPerLodTriangle: round(table.totalBytes / h.stats.lodTriangles, 2), pageBytesPerSourceTriangle: round(table.totalBytes / mesh.triangleCount, 2),
    borderEdges: meshInfo.borderEdges,
  };
  report.cost.perSourceTriangleMicroseconds = Object.fromEntries(report.cost.phases.map((p) => [p.phase, round((p.wallMs * 1000) / mesh.triangleCount, 3)]));
  report.accuracy.verifier = { result: 'PASS', ...verified };
  console.log(`hierarchy: ${h.clusterCount} clusters (${h.leafClusterCount} leaves), ${h.groupCount} groups, ${h.levelCount} levels, ${h.stats.lodTriangles} triangles over all levels, ${rootTriangles} in the coarsest cut`);
  console.log(`pages: ${table.pageCount}, ${table.totalBytes} bytes in all (${report.counts.pageBytesPerLodTriangle} bytes per stored triangle)`);

  // ---- views --------------------------------------------------------------------------------------------
  const world = cfg.kind === 'city'
    ? { x0: a[0], x1: a[3] + (cfg.side - 1) * cityPitch, y0: a[1], y1: a[4], z0: a[2], z1: a[5] + (cfg.side - 1) * cityPitch }
    : { x0: a[0], x1: a[3], y0: a[1], y1: a[4], z0: a[2], z1: a[5] };
  const wx = world.x1 - world.x0, wz = world.z1 - world.z0, wy = world.y1 - world.y0;
  const cxw = (world.x0 + world.x1) / 2, czw = (world.z0 + world.z1) / 2;
  const span = Math.max(wx, wz);
  const far = span * 20, near = span * 1e-3;
  const fixedViews = [
    ['overview', { position: [cxw, world.y1 + span * 1.1, czw], forward: [0, -1, 0], up: [0, 0, 1], near, far }],
    ['oblique', { position: [world.x0 - wx * 0.1, world.y1 + span * 0.15, world.z0 - wz * 0.1], forward: [wx * 0.6, -span * 0.15, wz * 0.6], near, far }],
    ['ground', { position: [world.x0 + wx * 0.25, world.y1 + wy * 0.25 + span * 0.004, czw], forward: [1, -0.05, 0.1], near, far }],
    ['close', { position: [cxw, world.y1 + span * 0.01, czw], forward: [0.3, -1, 0.2], up: [0, 0, 1], near: near * 0.1, far }],
    // from underneath, looking up: an open terrain shows only back faces here, which is what cone culling is for
    ['below', { position: [cxw + wx * 0.1, world.y0 - span * 0.4, czw], forward: [-0.1, 1, 0.05], up: [0, 0, 1], near, far }],
  ].map(([name, o]) => [name, L.createView(o)]);
  const flyView = (i, frames) => {
    const half = (frames - 1) / 2, lap = i <= half ? 0 : 1;
    const u = lap === 0 ? i / half : 1 - (i - half) / half;
    const eye = [world.x0 + wx * (0.05 + 0.9 * u), world.y1 + span * 0.04, world.z0 + wz * (lap === 0 ? 0.3 : 0.7)];
    return L.createView({ position: eye, forward: [lap === 0 ? 1 : -1, -0.35, 0.1], near: span * 1e-3, far: span * 12 });
  };

  // ---- selection: counts, cost, accuracy ---------------------------------------------------------------
  const selector = L.createSelector(h);
  const off = h.clusterIndexOffset, ix = h.indices, pos = h.positions;
  const trisOf = (c) => (off[c + 1] - off[c]) / 3;
  // The checks below are written against the public arrays only. `t` is the translation of the instance.
  // independent re-statement of the criterion: stored error of the group that made a cluster, projected
  const projected = (view, g, t) => {
    const s = h.groupSphere, i = g * 4, p = view.position;
    const d = Math.max(Math.hypot(s[i] + t[0] - p[0], s[i + 1] + t[1] - p[1], s[i + 2] + t[2] - p[2]) - s[i + 3], view.near);
    return (h.groupError[g] * view.projScale) / d;
  };
  // brute force: is every vertex of the cluster outside one and the same frustum plane?
  function allVerticesOutsideOnePlane(view, c, t) {
    const P = view.planes;
    for (let k = 0; k < 24; k += 4) {
      const d = P[k] * t[0] + P[k + 1] * t[1] + P[k + 2] * t[2] + P[k + 3];
      let all = true;
      for (let q = off[c]; q < off[c + 1] && all; q++) {
        const v = ix[q] * 3;
        if (P[k] * pos[v] + P[k + 1] * pos[v + 1] + P[k + 2] * pos[v + 2] + d >= 0) all = false;
      }
      if (all) return true;
    }
    return false;
  }
  // brute force: does the cluster have a triangle whose front side faces the eye?
  function hasFrontFacingTriangle(view, c, t) {
    const ex = view.position[0] - t[0], ey = view.position[1] - t[1], ez = view.position[2] - t[2];
    for (let q = off[c]; q < off[c + 1]; q += 3) {
      const i0 = ix[q] * 3, i1 = ix[q + 1] * 3, i2 = ix[q + 2] * 3;
      const ux = pos[i1] - pos[i0], uy = pos[i1 + 1] - pos[i0 + 1], uz = pos[i1 + 2] - pos[i0 + 2];
      const vx = pos[i2] - pos[i0], vy = pos[i2 + 1] - pos[i0 + 1], vz = pos[i2 + 2] - pos[i0 + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      if (nx * (ex - pos[i0]) + ny * (ey - pos[i0 + 1]) + nz * (ez - pos[i0 + 2]) > 0) return true;
    }
    return false;
  }
  const minus = (all, kept) => { const k = new Set(kept); return Array.from(all).filter((c) => !k.has(c)); };
  const ZERO = [0, 0, 0];

  const thresholds = [0.5, 1, 2, 4];
  const selection = [];
  const accuracy = { cutChecks: 0, cutInvalid: 0, clustersCheckedAgainstCriterion: 0, criterionViolations: 0, frustumFalseCulls: 0, frustumCulledChecked: 0, frustumKeptButOutside: 0, coneFalseCulls: 0, coneCulledChecked: 0, coneKeptButBackFacing: 0, modesDisagree: 0, perView: [] };
  const single = instances === 1;
  // one instance: the cut, the selection and the cone-culled selection are checked against brute force
  function checkInstance(view, tau, t, cutClusters, selClusters, conedClusters, where) {
    const out = { cutValid: true, worst: 0, errs: [], goneFrustum: 0, falseCulls: 0, keptOutside: 0, goneCone: 0, goneConeTriangles: 0, coneFalse: 0, keptBack: 0 };
    const chk = L.checkCutOrThrow(h, cutClusters);
    accuracy.cutChecks++;
    if (!chk.valid) { out.cutValid = false; accuracy.cutInvalid++; report.failures.push({ where, kind: 'CUT_INVALID', detail: JSON.stringify(chk) }); }
    for (let i = 0; i < cutClusters.length; i++) {
      const g = h.clusterSelfGroup[cutClusters[i]];
      const e = g < 0 ? 0 : projected(view, g, t);
      out.errs.push(e);
      if (e > out.worst) out.worst = e;
      accuracy.clustersCheckedAgainstCriterion++;
      if (e > tau * (1 + 1e-9)) accuracy.criterionViolations++;
    }
    const goneFrustum = minus(cutClusters, selClusters);
    out.goneFrustum = goneFrustum.length;
    for (const c of goneFrustum) if (!allVerticesOutsideOnePlane(view, c, t)) out.falseCulls++;
    for (let i = 0; i < selClusters.length; i++) if (allVerticesOutsideOnePlane(view, selClusters[i], t)) out.keptOutside++;
    const goneCone = minus(selClusters, conedClusters);
    out.goneCone = goneCone.length;
    for (const c of goneCone) { out.goneConeTriangles += trisOf(c); if (hasFrontFacingTriangle(view, c, t)) out.coneFalse++; }
    for (let i = 0; i < conedClusters.length; i++) if (!hasFrontFacingTriangle(view, conedClusters[i], t)) out.keptBack++;
    accuracy.frustumFalseCulls += out.falseCulls; accuracy.frustumCulledChecked += out.goneFrustum; accuracy.frustumKeptButOutside += out.keptOutside;
    accuracy.coneFalseCulls += out.coneFalse; accuracy.coneCulledChecked += out.goneCone; accuracy.coneKeptButBackFacing += out.keptBack;
    return out;
  }
  const EMPTY = new Uint32Array(0);
  phase('selection', () => {
    for (const [name, view] of fixedViews) {
      for (const tau of thresholds) {
        if (single) {
          const lodOnly = timed(cfg.repeats, () => selector.select(view, { errorThresholdPx: tau, frustumCull: false }));
          const culled = timed(cfg.repeats, () => selector.select(view, { errorThresholdPx: tau }));
          const coned = selector.select(view, { errorThresholdPx: tau, coneCull: true });
          const flat = timed(Math.min(3, cfg.repeats), () => selector.select(view, { errorThresholdPx: tau, mode: 'flat' }));
          const cut = lodOnly.value, sel = culled.value;
          const r = checkInstance(view, tau, ZERO, cut.clusters, sel.clusters, coned.clusters, `selection ${name} tau=${tau}`);
          // the reference mode gives the same list
          const same = flat.value.clusters.length === sel.clusters.length && flat.value.clusters.every((c, i) => c === sel.clusters[i]);
          if (!same) accuracy.modesDisagree++;
          r.errs.sort((x, y) => x - y);
          selection.push({
            view: name, errorThresholdPx: tau,
            cutTriangles: cut.triangles, cutClusters: cut.clusters.length,
            selectedTriangles: sel.triangles, selectedClusters: sel.clusters.length, culledFrustumClusters: sel.culledFrustum,
            selectedTrianglesWithCone: coned.triangles, culledConeClusters: coned.culledCone,
            selectedShareOfSource: round(sel.triangles / mesh.triangleCount, 6),
            groupsEvaluated: sel.groupsEvaluated, groupsSkippedWhole: sel.groupsCulled,
            selectMs: { lodOnly: lodOnly.medianMs, withFrustum: culled.medianMs, withFrustumMin: culled.minMs, withFrustumMax: culled.maxMs, withFrustumFirstCall: culled.firstMs, flatReference: flat.medianMs, repeats: culled.repeats },
          });
          accuracy.perView.push({ view: name, errorThresholdPx: tau, cutValid: r.cutValid, projectedErrorMaxPx: round(r.worst, 4), projectedErrorP95Px: round(percentile(r.errs, 0.95), 4),
            frustumCulled: r.goneFrustum, frustumFalseCulls: r.falseCulls, keptButAllVerticesOutside: r.keptOutside, coneCulled: r.goneCone, coneCulledTriangles: r.goneConeTriangles, coneFalseCulls: r.coneFalse, keptButBackFacing: r.keptBack });
        } else {
          const culled = timed(cfg.repeats, () => scene.select(view, { errorThresholdPx: tau, collect: false }));
          const unculled = scene.select(view, { errorThresholdPx: tau, frustumCull: false, collect: false });
          const sel = culled.value;
          const row = {
            view: name, errorThresholdPx: tau, instances, visibleInstances: sel.visibleInstances, culledInstances: sel.culledInstances,
            cutTrianglesInstanced: unculled.triangles, selectedTrianglesInstanced: sel.triangles, selectedClustersInstanced: sel.clusters,
            selectedShareOfInstancedSource: round(sel.triangles / (mesh.triangleCount * instances), 6),
            refinedGroupsUnique: sel.refinedGroups.length, selectMs: { withFrustum: culled.medianMs, withFrustumMin: culled.minMs, withFrustumMax: culled.maxMs, withFrustumFirstCall: culled.firstMs, repeats: culled.repeats },
          };
          if (tau === 1) {
            // accuracy for every instance at one threshold: the same brute-force checks, per instance
            const cutAll = scene.select(view, { errorThresholdPx: tau, frustumCull: false }).perInstance;
            const selBy = new Map(scene.select(view, { errorThresholdPx: tau }).perInstance.map((p) => [p.instance, p.clusters]));
            const coneScene = scene.select(view, { errorThresholdPx: tau, coneCull: true });
            const coneBy = new Map(coneScene.perInstance.map((p) => [p.instance, p.clusters]));
            const sum = { instancesChecked: 0, cutInvalid: 0, worst: 0, goneFrustum: 0, falseCulls: 0, keptOutside: 0, goneCone: 0, goneConeTriangles: 0, coneFalse: 0, keptBack: 0 };
            for (const p of cutAll) {
              const r = checkInstance(view, tau, offsets[p.instance], p.clusters, selBy.get(p.instance) ?? EMPTY, coneBy.get(p.instance) ?? EMPTY, `selection ${name} tau=${tau} instance ${p.instance}`);
              sum.instancesChecked++;
              if (!r.cutValid) sum.cutInvalid++;
              if (r.worst > sum.worst) sum.worst = r.worst;
              sum.goneFrustum += r.goneFrustum; sum.falseCulls += r.falseCulls; sum.keptOutside += r.keptOutside;
              sum.goneCone += r.goneCone; sum.goneConeTriangles += r.goneConeTriangles; sum.coneFalse += r.coneFalse; sum.keptBack += r.keptBack;
            }
            row.selectedTrianglesInstancedWithCone = coneScene.triangles;
            accuracy.perView.push({ view: name, errorThresholdPx: tau, instancesChecked: sum.instancesChecked, cutsInvalid: sum.cutInvalid, projectedErrorMaxPx: round(sum.worst, 4),
              frustumCulled: sum.goneFrustum, frustumFalseCulls: sum.falseCulls, keptButAllVerticesOutside: sum.keptOutside, coneCulled: sum.goneCone, coneCulledTriangles: sum.goneConeTriangles, coneFalseCulls: sum.coneFalse, keptButBackFacing: sum.keptBack });
          }
          selection.push(row);
        }
      }
    }
  });
  report.counts.selection = selection;
  report.accuracy.selection = accuracy;
  report.accuracy.notes = [
    'cutValid: checkCut() on the unculled cut - no directed edge twice (overlap), no open edge away from the source border (crack/hole), same Euler characteristic and border loops as the source.',
    'projectedError: stored group error (an ESTIMATE of the deviation, see docs) projected with the selection formula, recomputed here from the public arrays.',
    'frustumFalseCulls: culled clusters for which NO single frustum plane has all vertices outside. Must be 0.',
    'keptButAllVerticesOutside: kept although all vertices are outside one plane (allowed: the test is conservative).',
    'coneFalseCulls: cone-culled clusters that do have a triangle facing the eye. Must be 0.',
    'keptButBackFacing: kept although no triangle faces the eye (allowed: the cone test is conservative).',
    single ? 'one instance: every view and threshold is checked.' : 'instanced scene: every instance is checked at the threshold 1 px for every view (a culled instance counts with all clusters of its cut).',
  ];
  if (single) {
    for (const s of selection) console.log(`select ${s.view.padEnd(8)} tau=${String(s.errorThresholdPx).padEnd(3)} cut ${String(s.cutTriangles).padStart(9)} tris, after frustum ${String(s.selectedTriangles).padStart(9)}, with cone ${String(s.selectedTrianglesWithCone).padStart(9)}; ${s.selectMs.withFrustum} ms (flat reference ${s.selectMs.flatReference} ms)`);
  } else {
    for (const s of selection) console.log(`select ${s.view.padEnd(8)} tau=${String(s.errorThresholdPx).padEnd(3)} visible instances ${s.visibleInstances}/${instances}, selected ${s.selectedTrianglesInstanced} instanced triangles; ${s.selectMs.withFrustum} ms`);
  }
  console.log(`accuracy: ${accuracy.cutChecks} cuts checked, ${accuracy.cutInvalid} invalid; criterion violations ${accuracy.criterionViolations} of ${accuracy.clustersCheckedAgainstCriterion}; frustum false culls ${accuracy.frustumFalseCulls}/${accuracy.frustumCulledChecked}; cone false culls ${accuracy.coneFalseCulls}/${accuracy.coneCulledChecked}; mode disagreements ${accuracy.modesDisagree}`);
  for (const [k, n] of [['CRITERION_VIOLATED', accuracy.criterionViolations], ['FRUSTUM_FALSE_CULL', accuracy.frustumFalseCulls], ['CONE_FALSE_CULL', accuracy.coneFalseCulls], ['MODES_DISAGREE', accuracy.modesDisagree]]) {
    if (n > 0) report.failures.push({ where: 'selection', kind: k, detail: `${n} cases` });
  }

  // ---- streaming: byte budget -------------------------------------------------------------------------
  const tauStream = 1;
  const frames = cfg.frames * 2 - 1;
  // reference: the same path with everything resident
  const reference = [];
  phase('flyoverReference', () => {
    for (let i = 0; i < frames; i++) reference.push(scene.select(flyView(i, frames), { errorThresholdPx: tauStream, collect: false }).triangles);
  });
  function runBudget(name, budgetBytes, options = {}) {
    const entry = { scenario: name, budgetBytes, budgetMiB: round(budgetBytes / MiB, 2), shareOfAllPageBytes: round(budgetBytes / table.totalBytes, 4), errorThresholdPx: tauStream, frames, loader: options.loader ? options.loaderName : 'none (accounting only)', evictBeforeLoad: options.evictBeforeLoad !== false };
    if (budgetBytes < table.pageBytes[table.rootPage]) {
      entry.status = 'NOT_RUN';
      entry.reason = `budget ${budgetBytes} is below the pinned root page (${table.pageBytes[table.rootPage]} bytes)`;
      report.notRun.push({ what: `cache scenario ${name}`, reason: entry.reason });
      return entry;
    }
    const cacheOptions = { budgetBytes };
    if (options.loader) cacheOptions.loader = options.loader;
    if (options.evictBeforeLoad === false) cacheOptions.evictBeforeLoad = false;
    const cache = L.createStreamingCache(table, cacheOptions);
    const selected = [], frameMs = [];
    let coarser = 0, finer = 0, maxResidentTriangles = 0, cutsChecked = 0, cutsInvalid = 0, failedFrames = 0, deniedFrames = 0, lastLoaded = 0, firstMatch = -1, lastCoarser = -1;
    for (let i = 0; i < frames; i++) {
      const view = flyView(i, frames);
      const t0 = process.hrtime.bigint();
      const r = scene.select(view, { errorThresholdPx: tauStream, cache, collect: false });
      frameMs.push(Number(process.hrtime.bigint() - t0) / 1e6);
      selected.push(r.triangles);
      if (r.triangles < reference[i]) { coarser++; lastCoarser = i; }
      if (r.triangles > reference[i]) finer++;
      if (r.triangles === reference[i] && firstMatch < 0) firstMatch = i;
      if (r.stream.failed > 0) failedFrames++;
      if (r.stream.denied > 0) deniedFrames++;
      lastLoaded = r.stream.loaded;
      if (r.stream.residentTriangles > maxResidentTriangles) maxResidentTriangles = r.stream.residentTriangles;
      if (i % 15 === 0) {
        // what selection gives with exactly these pages resident must still be a valid cut
        // (instanced scene: the first, the middle and the last instance are checked)
        const residency = cache.residency();
        for (const k of single ? [0] : [0, instances >> 1, instances - 1]) {
          const cut = selector.select(view, { errorThresholdPx: tauStream, frustumCull: false, residency, transform: transforms ? transforms[k] : undefined });
          cutsChecked++;
          if (!L.checkCutOrThrow(h, cut.clusters).valid) cutsInvalid++;
        }
      }
    }
    cache.checkInvariants();
    const s = cache.stats();
    // Hold still: the view of one frame of the path is repeated until the selection has as many triangles as
    // with everything resident. Pages arrive one level per frame, so this counts the frames a standing camera
    // waits for full detail; under a budget that is too small it never gets there (framesUntilEqual = -1).
    const holdIndex = Math.floor(frames / 4), holdView = flyView(holdIndex, frames), HOLD_MAX = 64;
    const hold = { frameOfPath: holdIndex, referenceSelectedTriangles: reference[holdIndex], maxFrames: HOLD_MAX, framesUntilEqual: -1, selectedTrianglesAtEnd: 0, loadsWhileHolding: 0, deniedWhileHolding: 0 };
    for (let k = 1; k <= HOLD_MAX; k++) {
      const r = scene.select(holdView, { errorThresholdPx: tauStream, cache, collect: false });
      hold.selectedTrianglesAtEnd = r.triangles;
      hold.loadsWhileHolding += r.stream.loaded;
      hold.deniedWhileHolding += r.stream.denied;
      if (r.triangles === reference[holdIndex]) { hold.framesUntilEqual = k; break; }
    }
    cache.checkInvariants();
    const afterHold = cache.stats();
    hold.peakResidentBytes = afterHold.peakResidentBytes;
    hold.withinBudget = afterHold.peakResidentBytes <= budgetBytes;
    if (!hold.withinBudget) report.failures.push({ where: `cache ${name} (hold still)`, kind: 'OVER_BUDGET', detail: `${afterHold.peakResidentBytes} > ${budgetBytes}` });
    if (hold.framesUntilEqual < 0) report.failures.push({ where: `cache ${name} (hold still)`, kind: 'DETAIL_NOT_REACHED', detail: `after ${HOLD_MAX} frames without moving: ${hold.selectedTrianglesAtEnd} selected triangles, ${hold.referenceSelectedTriangles} with everything resident; ${hold.deniedWhileHolding} requests denied while holding` });
    entry.holdStill = hold;
    Object.assign(entry, {
      status: 'OK', loads: s.loads, bytesLoaded: s.bytesLoaded, evictions: s.evictions, bytesEvicted: s.bytesEvicted, hits: s.hits, misses: s.misses,
      deniedOverBudget: s.deniedOverBudget, deniedFrames, rejectedRequests: s.rejectedRequests, loadFailures: s.loadFailures, failedFrames, evictedForFailedLoad: s.evictedForFailedLoad,
      residentBytesEnd: s.residentBytes, peakResidentBytes: s.peakResidentBytes, peakHeldBytes: s.peakHeldBytes, withinBudget: s.peakResidentBytes <= budgetBytes, heldWithinBudget: s.peakHeldBytes <= budgetBytes,
      residentPagesEnd: s.residentPages, residentTrianglesEnd: s.residentTriangles, residentTrianglesMax: maxResidentTriangles,
      selectedTriangles: { min: Math.min(...selected), median: median(selected), max: Math.max(...selected), last: selected[selected.length - 1] },
      referenceSelectedTriangles: { min: Math.min(...reference), median: median(reference), max: Math.max(...reference), last: reference[reference.length - 1] },
      selectedTrianglesSum: sum(selected), referenceSelectedTrianglesSum: sum(reference), selectedShareOfReference: sum(reference) > 0 ? round(sum(selected) / sum(reference), 4) : 1,
      framesCoarserThanReference: coarser, framesFinerThanReference: finer, firstFrameEqualToReference: firstMatch, lastFrameCoarserThanReference: lastCoarser, stillLoadingAtEnd: lastLoaded > 0,
      cutsChecked, cutsInvalid, frameMs: { median: round(median(frameMs)), max: round(Math.max(...frameMs)) },
    });
    console.log(`cache ${name.padEnd(30)} budget ${String(entry.budgetMiB).padStart(8)} MiB: loads ${s.loads}, evictions ${s.evictions}, denied ${s.deniedOverBudget}, failed ${s.loadFailures}, peak resident ${s.peakResidentBytes}, peak held ${s.peakHeldBytes}, coarser frames ${coarser}/${frames}, selected ${entry.selectedShareOfReference} of the reference over the path, resident triangles ${s.residentTriangles}; holding still: ${hold.framesUntilEqual < 0 ? `full detail NOT reached in ${HOLD_MAX} frames` : `full detail after ${hold.framesUntilEqual} frames`}`);
    if (s.peakResidentBytes > budgetBytes) report.failures.push({ where: `cache ${name}`, kind: 'OVER_BUDGET', detail: `${s.peakResidentBytes} > ${budgetBytes}` });
    if (options.evictBeforeLoad !== false && s.peakHeldBytes > budgetBytes) report.failures.push({ where: `cache ${name}`, kind: 'HELD_OVER_BUDGET', detail: `${s.peakHeldBytes} > ${budgetBytes}` });
    if (cutsInvalid > 0) report.failures.push({ where: `cache ${name}`, kind: 'CUT_INVALID_UNDER_BUDGET', detail: `${cutsInvalid} of ${cutsChecked}` });
    if (s.deniedOverBudget > 0) report.failures.push({ where: `cache ${name}`, kind: 'REQUESTS_DENIED_BY_BUDGET', detail: `${s.deniedOverBudget} requests in ${deniedFrames} frames; ${coarser} of ${frames} frames coarser than with everything resident (expected behaviour: the parent level is used)` });
    if (s.loadFailures > 0) report.failures.push({ where: `cache ${name}`, kind: 'LOADS_FAILED', detail: `${s.loadFailures} loads failed in ${failedFrames} frames (${JSON.stringify(s.rejections)}); ${s.evictedForFailedLoad} pages had been evicted for them` });
    return entry;
  }
  phase('streaming', () => {
    for (const share of [0.05, 0.1, 0.25, 0.5, 1]) report.cache.push(runBudget(`${share * 100}% of all page bytes`, Math.floor(table.totalBytes * share)));
    // fixed budgets: the small ones are there so that a large stage also meets a budget that binds
    report.cache.push(runBudget('16 MiB', 16 * MiB));
    report.cache.push(runBudget('64 MiB', 64 * MiB));
    report.cache.push(runBudget('128 MiB (proposal, mobile)', 128 * MiB));
    report.cache.push(runBudget('512 MiB (proposal, desktop)', 512 * MiB));
    report.cache.push(runBudget('25%, fetch first', Math.floor(table.totalBytes * 0.25), { evictBeforeLoad: false }));
    if (stage === 'small' || stage === '1M' || stage === 'sphere1M' || stage === 'city') {
      // real bytes: every page is encoded on demand, copied and decoded by the cache before it is admitted
      report.cache.push(runBudget('25%, real page bytes', Math.floor(table.totalBytes * 0.25), { loader: (p) => L.encodePage(table, p), loaderName: 'encodePage on demand, verified' }));
      // failure injection: every 5th answer of the loader is a throw, every 7th is a corrupted page
      let n = 0;
      const flaky = (p) => {
        if (p === table.rootPage) return L.encodePage(table, p);
        n++;
        if (n % 5 === 0) throw new Error('injected loader failure');
        const bytes = L.encodePage(table, p);
        if (n % 7 === 0) bytes[bytes.length - 6] ^= 0x40;
        return bytes;
      };
      report.cache.push(runBudget('25%, failing loader (injected)', Math.floor(table.totalBytes * 0.25), { loader: flaky, loaderName: 'injected failures: every 5th call throws, every 7th page is corrupted' }));
    } else {
      report.notRun.push({ what: 'cache scenarios with real page bytes and with an injected failing loader', reason: `run on the small, 1M, sphere1M and city stages only; at ${stage} the accounting-only cache is measured` });
    }
  });
}

// ---- run, and say what was not done ---------------------------------------------------------------------
const outOfScope = { what: 'rasterisation, visible-triangle counts, occlusion, GPU time, browser, real assets', reason: 'outside the scope of this lab (CPU only); nothing here can be read as rendering performance' };
let completed = false;
try {
  main();
  completed = true;
} catch (e) {
  // a phase could not finish (for a large stage typically: memory). What was measured up to here is kept.
  const done = report.cost.phases.filter((p) => p.status === 'OK').map((p) => p.phase);
  const failed = report.cost.phases.find((p) => p.status === 'FAIL');
  const detail = String(e && e.message ? e.message : e);
  if (!failed) report.failures.push({ where: 'outside a phase', kind: 'STAGE_ABORTED', detail });
  report.notRun.push({ what: `everything after the phase "${failed ? failed.phase : 'unknown'}" of stage ${stage}`, reason: `that phase failed: ${detail}. Phases that did complete: ${done.join(', ') || 'none'}` });
  console.log(`stage ${stage} stopped: ${detail}`);
}
report.notRun.push(outOfScope);
// Recorded but expected: a budget that denies requests, a budget too small for full detail, injected load failures.
const bad = report.failures.filter((f) => !['REQUESTS_DENIED_BY_BUDGET', 'DETAIL_NOT_REACHED', 'LOADS_FAILED'].includes(f.kind));
report.verdict = !completed ? 'INCOMPLETE (a phase failed; see failures and notRun)' : bad.length === 0 ? 'PASS (self-measured; not an independent verification)' : 'FAIL';
console.log(`verdict for stage ${stage}: ${report.verdict}`);
finish(completed && bad.length === 0 ? 0 : 1);
