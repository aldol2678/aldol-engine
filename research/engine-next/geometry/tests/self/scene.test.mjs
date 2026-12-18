// Self test: scenes (one hierarchy, many instances) and one frame of selection plus streaming.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../../src/index.mjs';
import { fixture } from '../fixtures/meshes.mjs';
import { sameArray } from '../fixtures/oracles.mjs';

const throwsGeo = (fn, code, reason) => assert.throws(fn, (e) => e instanceof L.GeoError && e.code === code && e.reason === reason, `${code}:${reason}`);
// Rotations with exact entries only (no trigonometry anywhere in this package).
const ROTATIONS = [
  [1, 0, 0, 0, 1, 0, 0, 0, 1],
  [0, 0, 1, 0, 1, 0, -1, 0, 0],
  [0.6, 0, 0.8, 0, 1, 0, -0.8, 0, 0.6],
  [-1, 0, 0, 0, 1, 0, 0, 0, -1],
  [0.28, 0, -0.96, 0, 1, 0, 0.96, 0, 0.28],
];
// A block of buildings on a regular lot grid.
function city(h, nx, nz, seed = 3) {
  const a = h.aabb, lot = Math.max(a[3] - a[0], a[5] - a[2]) * 1.6;
  const rng = L.makeRng(seed), list = [];
  for (let z = 0; z < nz; z++) for (let x = 0; x < nx; x++) {
    list.push(L.createTransform({ rotation: ROTATIONS[rng.int(ROTATIONS.length)], scale: 0.75 + rng.int(3) * 0.25, translation: [x * lot, 0, z * lot] }));
  }
  return { transforms: list, lot, extent: [nx * lot, nz * lot] };
}
function cityViews(c, h, count, seed = 21) {
  const rng = L.makeRng(seed), out = [], height = h.aabb[4] - h.aabb[1];
  for (let i = 0; i < count; i++) {
    const eye = [(rng.float() * 1.4 - 0.2) * c.extent[0], height * (0.2 + rng.float() * 3), (rng.float() * 1.4 - 0.2) * c.extent[1]];
    const target = [rng.float() * c.extent[0], height * 0.3, rng.float() * c.extent[1]];
    const forward = [target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]];
    if (Math.hypot(...forward) < 1e-3) forward[2] = 1;
    out.push(L.createView({ position: eye, forward, up: [0, 1, 0.05], near: 0.5, far: c.extent[0] * 6 + 1000 }));
  }
  return out;
}

test('a scene with one untransformed instance equals plain selection', () => {
  const h = fixture('terrain').hierarchy, scene = L.createScene(h), sel = L.createSelector(h);
  assert.equal(scene.instanceCount, 1);
  assert.equal(scene.hierarchy, h);
  assert.ok(Object.isFrozen(scene));
  const view = L.createView({ position: [500, 400, -300], forward: [0, -0.6, 0.8], near: 1, far: 9000 });
  for (const tau of [0.5, 2, 8]) {
    const a = scene.select(view, { errorThresholdPx: tau }), b = sel.select(view, { errorThresholdPx: tau });
    assert.equal(a.triangles, b.triangles);
    assert.equal(a.perInstance.length, b.clusters.length > 0 ? 1 : 0);
    if (b.clusters.length > 0) assert.ok(sameArray(a.perInstance[0].clusters, b.clusters));
    assert.ok(sameArray(a.refinedGroups, b.refinedGroups));
    assert.equal(a.stream, null);
    assert.ok(Object.isFrozen(a) && Object.isFrozen(a.perInstance));
  }
});

test('a scene equals the sum of its instances, and culling a whole instance never drops a visible cluster', (t) => {
  const h = fixture('building').hierarchy, c = city(h, 6, 5), scene = L.createScene(h, c.transforms), sel = L.createSelector(h);
  assert.equal(scene.instanceCount, 30);
  let culledTotal = 0, visibleTotal = 0, frames = 0;
  for (const view of cityViews(c, h, 60)) {
    for (const coneCull of [false, true]) {
      const options = { errorThresholdPx: 1.5, coneCull };
      const r = scene.select(view, options);
      let triangles = 0, clusters = 0, cut = 0, visible = 0;
      const per = [];
      c.transforms.forEach((transform, i) => {
        const one = sel.select(view, { ...options, transform });
        triangles += one.triangles; clusters += one.clusters.length;
        if (one.clusters.length > 0) { visible++; per.push([i, one.clusters]); }
      });
      assert.equal(r.triangles, triangles);
      assert.equal(r.clusters, clusters);
      assert.equal(r.visibleInstances, visible);
      assert.equal(r.instances, 30);
      assert.equal(r.visibleInstances + r.culledInstances <= 30, true);
      assert.equal(r.perInstance.length, per.length);
      r.perInstance.forEach((x, k) => {
        assert.equal(x.instance, per[k][0]);
        assert.ok(sameArray(x.clusters, per[k][1]));
      });
      const flat = scene.select(view, { ...options, mode: 'flat' });
      assert.deepEqual([flat.triangles, flat.clusters, flat.visibleInstances], [r.triangles, r.clusters, r.visibleInstances]);
      const lean = scene.select(view, { ...options, collect: false });
      assert.equal(lean.perInstance, null);
      assert.equal(lean.triangles, r.triangles);
      culledTotal += r.culledInstances; visibleTotal += r.visibleInstances; frames++;
    }
  }
  assert.ok(culledTotal > 0 && visibleTotal > 0, 'the views must both show and hide instances');
  t.diagnostic(`${frames} frames, instances culled as a whole ${culledTotal}, instances with visible clusters ${visibleTotal}`);
});

test('unique and instanced source triangles are reported separately', () => {
  const h = fixture('roughSphere').hierarchy, c = city(h, 4, 4), scene = L.createScene(h, c.transforms);
  assert.equal(scene.uniqueSourceTriangles, h.sourceTriangleCount);
  assert.equal(scene.instancedSourceTriangles, h.sourceTriangleCount * 16);
  // every group of this mesh has a positive error, so the finest possible frame draws every instance in
  // full: 16 repeats of the same unique triangles
  const view = L.createView({ position: [c.extent[0] / 2, 5000, c.extent[1] / 2], forward: [0, -1, 0], up: [0, 0, 1], near: 1, far: 20000 });
  const r = scene.select(view, { errorThresholdPx: 0, frustumCull: false });
  assert.equal(r.triangles, scene.instancedSourceTriangles);
  assert.equal(r.visibleInstances, 16);
  // a mesh with flat parts needs fewer: a group whose simplification changed nothing is never refined
  const hb = fixture('building').hierarchy, cb = city(hb, 4, 4), sb = L.createScene(hb, cb.transforms);
  const one = L.createSelector(hb).select(view, { errorThresholdPx: 0, frustumCull: false }).triangles;
  assert.equal(sb.select(view, { errorThresholdPx: 0, frustumCull: false }).triangles, one * 16);
  assert.ok(one < hb.sourceTriangleCount);
});

test('selection results do not depend on earlier frames', () => {
  const h = fixture('building').hierarchy, c = city(h, 4, 3), scene = L.createScene(h, c.transforms);
  const views = cityViews(c, h, 12, 5);
  const first = views.map((v) => scene.select(v, { errorThresholdPx: 2 }));
  const again = views.slice().reverse().map((v) => scene.select(v, { errorThresholdPx: 2 })).reverse();
  first.forEach((a, i) => {
    const b = again[i];
    assert.deepEqual([a.triangles, a.clusters, a.visibleInstances, a.culledInstances, a.cutClusters], [b.triangles, b.clusters, b.visibleInstances, b.culledInstances, b.cutClusters]);
    assert.ok(sameArray(a.refinedGroups, b.refinedGroups));
    a.perInstance.forEach((x, k) => assert.ok(x.instance === b.perInstance[k].instance && sameArray(x.clusters, b.perInstance[k].clusters)));
  });
});

test('streaming: with room for everything the frames converge to the fully resident result', (t) => {
  const h = fixture('building').hierarchy, c = city(h, 5, 4), scene = L.createScene(h, c.transforms);
  const table = L.buildPageTable(h);
  const cache = L.createStreamingCache(table, { budgetBytes: table.totalBytes, loader: (p) => L.encodePage(table, p) });
  let framesToSettle = 0;
  for (const view of cityViews(c, h, 10, 8)) {
    const target = scene.select(view, { errorThresholdPx: 1 });
    let r = null, frames = 0;
    for (; frames < 40; frames++) {
      r = scene.select(view, { errorThresholdPx: 1, cache });
      assert.ok(r.stream !== null && r.stream.residentBytes <= cache.budgetBytes);
      assert.ok(r.triangles <= target.triangles, 'a missing page can only make the frame coarser');
      if (r.wantedGroups.length === 0) break;
    }
    assert.equal(r.wantedGroups.length, 0, 'did not settle');
    assert.equal(r.triangles, target.triangles);
    assert.equal(r.perInstance.length, target.perInstance.length);
    r.perInstance.forEach((x, k) => assert.ok(sameArray(x.clusters, target.perInstance[k].clusters)));
    framesToSettle = Math.max(framesToSettle, frames + 1);
  }
  assert.equal(cache.stats().evictions, 0);
  assert.ok(cache.checkInvariants());
  t.diagnostic(`at most ${framesToSettle} frames until a still view settled; pages resident ${cache.stats().residentPages}/${table.pageCount}`);
});

test('streaming: under a tight budget the budget holds, every instance still gets a valid cut, coarser levels fill in', (t) => {
  const h = fixture('building').hierarchy, c = city(h, 5, 4), scene = L.createScene(h, c.transforms), sel = L.createSelector(h);
  const table = L.buildPageTable(h);
  const budget = Math.floor(table.totalBytes * 0.12);
  const cache = L.createStreamingCache(table, { budgetBytes: budget });
  let coarserFrames = 0, frames = 0, denied = 0;
  for (const view of cityViews(c, h, 50, 9)) {
    const before = cache.residency();
    const r = scene.select(view, { errorThresholdPx: 0.5, cache });
    frames++;
    assert.ok(r.stream.residentBytes <= budget);
    cache.checkInvariants();
    denied += r.stream.denied;
    // each instance drew exactly what selection gives for the residency the frame started with ...
    let sum = 0;
    c.transforms.forEach((transform) => { sum += sel.select(view, { errorThresholdPx: 0.5, transform, residency: before }).triangles; });
    assert.equal(r.triangles, sum);
    // ... and without culling that is a complete surface for every instance
    c.transforms.slice(0, 4).forEach((transform) => {
      const cut = sel.select(view, { errorThresholdPx: 0.5, transform, residency: before, frustumCull: false });
      assert.equal(L.checkCutOrThrow(h, cut.clusters).valid, true);
    });
    const target = scene.select(view, { errorThresholdPx: 0.5 });
    assert.ok(r.triangles <= target.triangles);
    if (r.triangles < target.triangles) coarserFrames++;
    // every refined group was resident when the frame started, every wanted one was not
    for (const g of r.refinedGroups) assert.equal(before[g], 1);
    for (const g of r.wantedGroups) assert.equal(before[g], 0);
  }
  assert.ok(coarserFrames > 0 && denied > 0, `coarser=${coarserFrames} denied=${denied}`);
  const s = cache.stats();
  assert.ok(s.peakResidentBytes <= budget);
  t.diagnostic(`city: ${frames} frames, budget ${budget} of ${table.totalBytes} bytes, peak ${s.peakResidentBytes}, loads ${s.loads}, evictions ${s.evictions}, denied ${s.deniedOverBudget}, frames drawn coarser than asked ${coarserFrames}`);
});

test('streaming: flying low over a terrain evicts what was left behind and keeps the cut valid', (t) => {
  const h = fixture('terrainLarge').hierarchy, scene = L.createScene(h), sel = L.createSelector(h);
  const table = L.buildPageTable(h);
  // With a much smaller budget only the coarsest levels fit; they cover the whole terrain, stay in use in
  // every frame and nothing is ever evicted (measured: see docs/RESULTS.md). 40 % leaves room for pages
  // near the camera, which is what gets left behind.
  const TAU = 6;
  const budget = Math.floor(table.totalBytes * 0.4);
  const cache = L.createStreamingCache(table, { budgetBytes: budget, loader: (p) => L.encodePage(table, p) });
  const a = h.aabb;
  let frames = 0, evicted = 0, loaded = 0, denied = 0, coarser = 0, maxWanted = 0;
  for (let lap = 0; lap < 2; lap++) {
    for (let i = 0; i <= 60; i++) {
      const u = lap === 0 ? i / 60 : 1 - i / 60;
      const eye = [a[0] + (a[3] - a[0]) * (0.05 + 0.9 * u), a[4] + 40, a[2] + (a[5] - a[2]) * (lap === 0 ? 0.3 : 0.7)];
      const view = L.createView({ position: eye, forward: [lap === 0 ? 1 : -1, -0.35, 0.1], near: 1, far: 12000 });
      const before = cache.residency();
      const r = scene.select(view, { errorThresholdPx: TAU, cache });
      frames++;
      assert.ok(r.stream.residentBytes <= budget);
      cache.checkInvariants();
      evicted += r.stream.evicted; loaded += r.stream.loaded; denied += r.stream.denied;
      maxWanted = Math.max(maxWanted, r.wantedGroups.length);
      const cut = sel.select(view, { errorThresholdPx: TAU, residency: before, frustumCull: false });
      const check = L.checkCutOrThrow(h, cut.clusters);
      assert.equal(check.valid, true, `frame ${frames}: ${JSON.stringify(check)}`);
      const ideal = sel.select(view, { errorThresholdPx: TAU, frustumCull: false });
      assert.ok(cut.triangles <= ideal.triangles);
      if (cut.triangles < ideal.triangles) coarser++;
      // what is resident and decoded is what would be drawn
      if (frames % 10 === 0) {
        for (const g of r.refinedGroups) assert.equal(L.decodePageOrThrow(cache.pageData(g)).pageId, g);
      }
    }
  }
  assert.ok(evicted > 0 && loaded > 0 && coarser > 0, `evicted=${evicted} loaded=${loaded} coarser=${coarser}`);
  const s = cache.stats();
  assert.equal(s.loadFailures, 0);
  t.diagnostic(`terrain: ${frames} frames, budget ${budget} of ${table.totalBytes} bytes, peak ${s.peakResidentBytes}, loads ${s.loads}, evictions ${s.evictions}, denied ${s.deniedOverBudget}, frames coarser than asked ${coarser}, most pages wanted in one frame ${maxWanted}`);
});

test('createScene and scene.select reject bad arguments', () => {
  const h = fixture('grid').hierarchy, other = fixture('terrain').hierarchy;
  throwsGeo(() => L.createScene({}), L.ErrorCode.BAD_HIERARCHY, 'H_NOT_HIERARCHY');
  throwsGeo(() => L.createScene(h, []), L.ErrorCode.BAD_ARGUMENT, 'S_NO_INSTANCES');
  for (const junk of [null, 5, 'x', {}, { length: 1, 0: L.IDENTITY_TRANSFORM }, new Proxy([], { getOwnPropertyDescriptor() { throw new Error('boom'); } })]) throwsGeo(() => L.createScene(h, junk), L.ErrorCode.BAD_ARGUMENT, 'A_TYPE');
  // the list is read as own data elements: a getter is refused without being called, a `get` trap is not asked
  let called = 0;
  const withGetter = [L.IDENTITY_TRANSFORM];
  Object.defineProperty(withGetter, 0, { get() { called++; return L.IDENTITY_TRANSFORM; }, enumerable: true });
  throwsGeo(() => L.createScene(h, withGetter), L.ErrorCode.BAD_ARGUMENT, 'A_ACCESSOR');
  assert.equal(L.createScene(h, new Proxy([L.IDENTITY_TRANSFORM], { get(target, key) { called++; return target[key]; } })).instanceCount, 1);
  assert.equal(called, 0);
  throwsGeo(() => L.createScene(h, [, L.IDENTITY_TRANSFORM]), L.ErrorCode.BAD_CAMERA, 'C_NOT_TRANSFORM');
  for (const junk of [null, 5, {}, { rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1], scale: 1, translation: [0, 0, 0] }]) throwsGeo(() => L.createScene(h, [junk]), L.ErrorCode.BAD_CAMERA, 'C_NOT_TRANSFORM');
  const scene = L.createScene(h, [L.IDENTITY_TRANSFORM]);
  const view = L.createView({ position: [0, 50, 0], forward: [0, -1, 0], up: [0, 0, 1] });
  throwsGeo(() => scene.select({}, {}), L.ErrorCode.BAD_CAMERA, 'C_NOT_VIEW');
  throwsGeo(() => scene.select(view, { mode: 'fast' }), L.ErrorCode.BAD_ARGUMENT, 'A_MODE');
  throwsGeo(() => scene.select(view, { errorThresholdPx: -1 }), L.ErrorCode.BAD_ARGUMENT, 'A_RANGE');
  throwsGeo(() => scene.select(view, { errorThresholdPx: NaN }), L.ErrorCode.BAD_ARGUMENT, 'A_NONFINITE');
  throwsGeo(() => scene.select(view, { collect: 'yes' }), L.ErrorCode.BAD_ARGUMENT, 'A_TYPE');
  throwsGeo(() => scene.select(view, { threshold: 1 }), L.ErrorCode.BAD_ARGUMENT, 'A_UNKNOWN_KEY');
  throwsGeo(() => scene.select(view, { cache: {} }), L.ErrorCode.BAD_ARGUMENT, 'S_CACHE_MISMATCH');
  const foreign = L.createStreamingCache(L.buildPageTable(other), { budgetBytes: 1e9 });
  throwsGeo(() => scene.select(view, { cache: foreign }), L.ErrorCode.BAD_ARGUMENT, 'S_CACHE_MISMATCH');
  // a cache that is already inside a frame is a protocol error, and the scene leaves it as it found it
  const cache = L.createStreamingCache(L.buildPageTable(h), { budgetBytes: 1e9 });
  cache.beginFrame();
  throwsGeo(() => scene.select(view, { cache }), L.ErrorCode.BAD_REQUEST, 'R_FRAME_ORDER');
  cache.endFrame();
  assert.ok(scene.select(view, { cache }).stream !== null);
  assert.ok(cache.checkInvariants());
});
