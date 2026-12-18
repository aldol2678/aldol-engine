// Self test: LOD selection by screen-space error, frustum culling, normal-cone culling.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../../src/index.mjs';
import { SMALL, fixture, viewsAround } from '../fixtures/meshes.mjs';
import { sameArray, referenceSelect, localRuleCut } from '../fixtures/oracles.mjs';

const ALL = [...SMALL, 'terrainLarge'];
const TAUS = [0.25, 1, 4, 16];
const UNCULLED = { frustumCull: false, coneCull: false };

test('both modes agree with each other and with the definition; the unculled cut is valid', (t) => {
  for (const name of ALL) {
    const h = fixture(name).hierarchy, sel = L.createSelector(h);
    let localMismatch = 0, views = 0, minT = Infinity, maxT = 0;
    viewsAround(h, 40).forEach(({ view }, i) => {
      const tau = TAUS[i % 4];
      const flat = sel.select(view, { ...UNCULLED, errorThresholdPx: tau, mode: 'flat' });
      const trav = sel.select(view, { ...UNCULLED, errorThresholdPx: tau, mode: 'traverse' });
      assert.ok(sameArray(flat.clusters, trav.clusters), `${name} view ${i}: modes differ`);
      assert.ok(sameArray(flat.refinedGroups, trav.refinedGroups), `${name} view ${i}: refined groups differ`);
      assert.equal(flat.triangles, trav.triangles);
      assert.equal(flat.wantedGroups.length, 0);
      const ref = referenceSelect(h, view, tau, null);
      assert.ok(sameArray(ref.clusters, flat.clusters), `${name} view ${i}: differs from the definition`);
      assert.ok(sameArray(ref.refined, flat.refinedGroups));
      if (!sameArray(localRuleCut(h, ref.raw), ref.clusters)) localMismatch++;
      const check = L.checkCutOrThrow(h, flat.clusters);
      assert.equal(check.valid, true, `${name} view ${i}: ${JSON.stringify(check)}`);
      assert.equal(check.refinedGroups, flat.refinedGroups.length);
      views++; minT = Math.min(minT, flat.triangles); maxT = Math.max(maxT, flat.triangles);
    });
    assert.equal(localMismatch, 0, `${name}: the closure rule and the purely local rule differ in ${localMismatch} views`);
    t.diagnostic(`${name}: ${views} views, selected triangles ${minT}..${maxT} of ${h.sourceTriangleCount}`);
  }
});

test('culling only removes clusters that cannot be seen (brute force over their triangles)', (t) => {
  for (const name of ALL) {
    const h = fixture(name).hierarchy, sel = L.createSelector(h);
    const pos = h.positions, off = h.clusterIndexOffset, ix = h.indices;
    let frustumCulled = 0, coneCulled = 0;
    viewsAround(h, 40).forEach(({ view, eye }, i) => {
      const tau = TAUS[i % 4];
      const full = sel.select(view, { ...UNCULLED, errorThresholdPx: tau });
      for (const coneCull of [false, true]) {
        const flat = sel.select(view, { errorThresholdPx: tau, coneCull, mode: 'flat' });
        const trav = sel.select(view, { errorThresholdPx: tau, coneCull, mode: 'traverse' });
        assert.ok(sameArray(flat.clusters, trav.clusters), `${name} view ${i} cone=${coneCull}: modes differ`);
        assert.equal(flat.triangles, trav.triangles);
        assert.equal(flat.cutClusters, full.clusters.length);
        assert.equal(flat.cutClusters, flat.clusters.length + flat.culledFrustum + flat.culledCone);
        assert.equal(trav.clusters.length + trav.culledFrustum + trav.culledCone, trav.cutClusters);
        const kept = new Set(flat.clusters);
        const inCut = new Set(full.clusters);
        for (const c of flat.clusters) assert.ok(inCut.has(c));
        const P = view.planes;
        for (const c of full.clusters) {
          if (kept.has(c)) continue;
          let outside = false;
          for (let k = 0; k < 24 && !outside; k += 4) {
            let all = true;
            for (let j = off[c]; j < off[c + 1] && all; j++) {
              const v = ix[j] * 3;
              if (P[k] * pos[v] + P[k + 1] * pos[v + 1] + P[k + 2] * pos[v + 2] + P[k + 3] >= 0) all = false;
            }
            outside = all;
          }
          let backFacing = coneCull && !outside;
          for (let j = off[c]; backFacing && j < off[c + 1]; j += 3) {
            const p0 = ix[j] * 3, p1 = ix[j + 1] * 3, p2 = ix[j + 2] * 3;
            const e1 = [pos[p1] - pos[p0], pos[p1 + 1] - pos[p0 + 1], pos[p1 + 2] - pos[p0 + 2]];
            const e2 = [pos[p2] - pos[p0], pos[p2 + 1] - pos[p0 + 1], pos[p2 + 2] - pos[p0 + 2]];
            const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
            if (n[0] * (eye[0] - pos[p0]) + n[1] * (eye[1] - pos[p0 + 1]) + n[2] * (eye[2] - pos[p0 + 2]) > 0) backFacing = false;
          }
          assert.ok(outside || backFacing, `${name} view ${i} cone=${coneCull}: cluster ${c} was dropped but is visible`);
        }
        if (coneCull) coneCulled += flat.culledCone; else frustumCulled += flat.culledFrustum;
      }
    });
    t.diagnostic(`${name}: clusters culled by frustum=${frustumCulled}, by normal cone=${coneCulled}`);
  }
});

test('cone culling actually removes back faces of closed meshes and nothing from a terrain seen from above', () => {
  for (const name of ['sphere', 'building']) {
    const h = fixture(name).hierarchy, sel = L.createSelector(h);
    let culled = 0;
    for (const { view } of viewsAround(h, 20)) culled += sel.select(view, { coneCull: true, errorThresholdPx: 0.25 }).culledCone;
    assert.ok(culled > 0, name);
  }
  const h = fixture('grid').hierarchy, sel = L.createSelector(h);
  const a = h.aabb;
  const view = L.createView({ position: [(a[0] + a[3]) / 2, 500, (a[2] + a[5]) / 2], forward: [0, -1, 0], up: [0, 0, -1], far: 5000 });
  const above = sel.select(view, { coneCull: true });
  assert.equal(above.culledCone, 0);
  assert.ok(above.clusters.length > 0);
  const below = L.createView({ position: [(a[0] + a[3]) / 2, -500, (a[2] + a[5]) / 2], forward: [0, 1, 0], up: [0, 0, -1], far: 5000 });
  const under = sel.select(below, { coneCull: true });
  assert.equal(under.clusters.length, 0);
  assert.equal(under.culledCone, under.cutClusters);
});

test('a lower threshold never selects fewer triangles; the extremes are the finest and the coarsest cut', () => {
  for (const name of ['terrain', 'sphere', 'roughSphere', 'building', 'terrainLarge']) {
    const h = fixture(name).hierarchy, sel = L.createSelector(h);
    let allPositive = true;
    for (let g = 0; g < h.groupCount; g++) if (!(h.groupError[g] > 0)) allPositive = false;
    let rootTriangles = 0;
    for (const c of h.rootClusters) rootTriangles += (h.clusterIndexOffset[c + 1] - h.clusterIndexOffset[c]) / 3;
    for (const { view } of viewsAround(h, 10)) {
      let last = Infinity;
      for (const tau of [0, 0.01, 0.1, 0.5, 1, 2, 8, 64, 1e9]) {
        const r = sel.select(view, { ...UNCULLED, errorThresholdPx: tau });
        assert.ok(r.triangles <= last, `${name}: threshold ${tau} selected more triangles than a lower one`);
        last = r.triangles;
        if (tau === 0 && allPositive) assert.equal(r.triangles, h.sourceTriangleCount);
        if (tau === 1e9) { assert.equal(r.triangles, rootTriangles); assert.ok(sameArray(r.clusters, h.rootClusters)); }
      }
    }
  }
});

test('a flat mesh is always drawn at its coarsest level: zero error needs no refinement', () => {
  const h = fixture('grid').hierarchy, sel = L.createSelector(h);
  for (const { view } of viewsAround(h, 10)) assert.ok(sameArray(sel.select(view, { ...UNCULLED, errorThresholdPx: 0 }).clusters, h.rootClusters));
});

test('moving closer never selects fewer triangles (unculled)', () => {
  for (const name of ['terrain', 'sphere', 'building']) {
    const h = fixture(name).hierarchy, sel = L.createSelector(h), a = h.aabb;
    const c = [(a[0] + a[3]) / 2, (a[1] + a[4]) / 2, (a[2] + a[5]) / 2], size = Math.max(a[3] - a[0], a[4] - a[1], a[5] - a[2]);
    let last = 0;
    for (const k of [64, 32, 16, 8, 4, 2, 1.5]) {
      const view = L.createView({ position: [c[0] + size * k, c[1] + size * k * 0.5, c[2]], forward: [-1, -0.5, 0], far: size * 400 });
      const r = sel.select(view, UNCULLED);
      assert.ok(r.triangles >= last, `${name}: distance factor ${k}`);
      last = r.triangles;
    }
    assert.ok(last > 0);
  }
});

test('missing pages fall back to the parent level: the cut stays valid and the missing groups are reported', () => {
  for (const name of ['terrain', 'building', 'terrainLarge']) {
    const h = fixture(name).hierarchy, sel = L.createSelector(h);
    const rng = L.makeRng(31);
    viewsAround(h, 16).forEach(({ view }, i) => {
      const residency = new Uint8Array(h.groupCount + 1);
      const p = [0, 1, 0.5, 0.9][i % 4];
      for (let g = 0; g < h.groupCount; g++) residency[g] = rng.float() < p ? 1 : 0;
      const tau = 0.5;
      const flat = sel.select(view, { ...UNCULLED, errorThresholdPx: tau, residency, mode: 'flat' });
      const trav = sel.select(view, { ...UNCULLED, errorThresholdPx: tau, residency, mode: 'traverse' });
      const ref = referenceSelect(h, view, tau, residency);
      assert.ok(sameArray(flat.clusters, trav.clusters) && sameArray(flat.wantedGroups, trav.wantedGroups) && sameArray(flat.wantedError, trav.wantedError), `${name} view ${i}`);
      assert.ok(sameArray(ref.clusters, flat.clusters), `${name} view ${i}: differs from the definition`);
      assert.ok(sameArray(ref.wanted, flat.wantedGroups), `${name} view ${i}: wanted groups differ from the definition`);
      for (let k = 0; k < flat.wantedGroups.length; k++) {
        assert.equal(residency[flat.wantedGroups[k]], 0);
        assert.equal(flat.wantedError[k], ref.projected[flat.wantedGroups[k]]);
        assert.ok(flat.wantedError[k] > tau);
      }
      for (const g of flat.refinedGroups) assert.equal(residency[g], 1);
      assert.equal(L.checkCutOrThrow(h, flat.clusters).valid, true);
      const everything = sel.select(view, { ...UNCULLED, errorThresholdPx: tau });
      assert.ok(flat.triangles <= everything.triangles);
      if (p === 0) assert.ok(sameArray(flat.clusters, h.rootClusters));
      if (p === 1) assert.ok(sameArray(flat.clusters, everything.clusters));
    });
  }
});

// rotation matrix (row-major) from a quaternion, without trigonometry
const rotation = (x, y, z, w) => {
  const n = Math.hypot(x, y, z, w);
  x /= n; y /= n; z /= n; w /= n;
  return [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), 2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), 2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)];
};

test('selecting through an instance transform equals moving the camera into the local space', () => {
  const h = fixture('building').hierarchy, sel = L.createSelector(h);
  const cases = [
    { rotation: [0, 0, 1, 0, 1, 0, -1, 0, 0], scale: 2, translation: [512, -64, 128] },
    { rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1], scale: 0.5, translation: [-1024, 0, 4096] },
    { rotation: rotation(0.3, -0.5, 0.2, 0.7), scale: 3.7, translation: [123.4, 56.7, -890.1] },
    { rotation: rotation(-0.9, 0.1, 0.4, 0.05), scale: 0.013, translation: [0.5, 2.5, -7.25] },
  ];
  for (const tr of cases) {
    const transform = L.createTransform(tr);
    const m = tr.rotation, s = tr.scale, t = tr.translation;
    const toLocalDir = (d) => [m[0] * d[0] + m[3] * d[1] + m[6] * d[2], m[1] * d[0] + m[4] * d[1] + m[7] * d[2], m[2] * d[0] + m[5] * d[1] + m[8] * d[2]];
    const toWorldPoint = (p) => [s * (m[0] * p[0] + m[1] * p[1] + m[2] * p[2]) + t[0], s * (m[3] * p[0] + m[4] * p[1] + m[5] * p[2]) + t[1], s * (m[6] * p[0] + m[7] * p[1] + m[8] * p[2]) + t[2]];
    const toWorldDir = (d) => [m[0] * d[0] + m[1] * d[1] + m[2] * d[2], m[3] * d[0] + m[4] * d[1] + m[5] * d[2], m[6] * d[0] + m[7] * d[1] + m[8] * d[2]];
    viewsAround(h, 12, 5).forEach(({ view: local }, i) => {
      const world = L.createView({ position: toWorldPoint(local.position), forward: toWorldDir(local.forward), up: toWorldDir(local.up), near: local.near * s, far: local.far * s });
      for (const coneCull of [false, true]) {
        const a = sel.select(local, { coneCull });
        const b = sel.select(world, { coneCull, transform });
        assert.ok(sameArray(a.clusters, b.clusters), `transform ${JSON.stringify(tr.translation)} view ${i} cone=${coneCull}: ${a.clusters.length} vs ${b.clusters.length} clusters`);
        assert.ok(sameArray(a.refinedGroups, b.refinedGroups));
      }
      assert.ok(toLocalDir(toWorldDir([1, 2, 3])).every((v, k) => Math.abs(v - [1, 2, 3][k]) < 1e-9));
    });
  }
});

test('a selector can be reused: a result does not depend on earlier calls', () => {
  const h = fixture('terrainLarge').hierarchy, sel = L.createSelector(h), fresh = () => L.createSelector(h);
  const views = viewsAround(h, 6, 3);
  const first = views.map(({ view }) => sel.select(view, { coneCull: true }));
  views.forEach(({ view }, i) => {
    const again = sel.select(view, { coneCull: true });
    const other = fresh().select(view, { coneCull: true });
    for (const r of [again, other]) {
      assert.ok(sameArray(r.clusters, first[i].clusters));
      assert.deepEqual([r.triangles, r.cutClusters, r.culledFrustum, r.culledCone, r.groupsEvaluated, r.groupsCulled], [first[i].triangles, first[i].cutClusters, first[i].culledFrustum, first[i].culledCone, first[i].groupsEvaluated, first[i].groupsCulled]);
    }
    assert.ok(Object.isFrozen(again));
  });
});

test('traversal evaluates fewer groups than the flat scan when the camera sees little', () => {
  const h = fixture('terrainLarge').hierarchy, sel = L.createSelector(h), a = h.aabb;
  // close to one corner, looking at the ground
  const view = L.createView({ position: [a[0] + 50, a[4] + 30, a[2] + 50], forward: [0.3, -1, 0.3], up: [0, 0, 1], far: 400 });
  const flat = sel.select(view, { mode: 'flat' }), trav = sel.select(view, { mode: 'traverse' });
  assert.ok(sameArray(flat.clusters, trav.clusters));
  assert.equal(flat.groupsEvaluated, h.groupCount);
  assert.ok(trav.groupsEvaluated < flat.groupsEvaluated, `${trav.groupsEvaluated} vs ${flat.groupsEvaluated}`);
  assert.ok(trav.groupsCulled > 0);
  assert.ok(trav.cutClusters < flat.cutClusters);
});

test('select and createView reject bad arguments', () => {
  const h = fixture('grid').hierarchy, sel = L.createSelector(h), view = L.createView();
  const bad = (fn, code, reason) => assert.throws(fn, (e) => e instanceof L.GeoError && e.code === code && e.reason === reason, `${code}:${reason}`);
  const A = L.ErrorCode.BAD_ARGUMENT, C = L.ErrorCode.BAD_CAMERA;
  bad(() => L.createSelector({}), L.ErrorCode.BAD_HIERARCHY, 'H_NOT_HIERARCHY');
  bad(() => sel.select({}), C, 'C_NOT_VIEW');
  bad(() => sel.select({ ...view }), C, 'C_NOT_VIEW');
  bad(() => sel.select(null), C, 'C_NOT_VIEW');
  bad(() => sel.select(view, { errorThresholdPx: -1 }), A, 'A_RANGE');
  bad(() => sel.select(view, { errorThresholdPx: NaN }), A, 'A_NONFINITE');
  bad(() => sel.select(view, { errorThresholdPx: '1' }), A, 'A_NONFINITE');
  bad(() => sel.select(view, { mode: 'fast' }), A, 'A_MODE');
  bad(() => sel.select(view, { frustumCull: 1 }), A, 'A_TYPE');
  bad(() => sel.select(view, { threshold: 1 }), A, 'A_UNKNOWN_KEY');
  bad(() => sel.select(view, { transform: {} }), C, 'C_NOT_TRANSFORM');
  bad(() => sel.select(view, { residency: new Uint8Array(h.groupCount - 1) }), A, 'A_RESIDENCY');
  bad(() => sel.select(view, { residency: new Array(h.groupCount).fill(1) }), A, 'A_RESIDENCY');
  bad(() => sel.select(view, { residency: new Uint8Array(new SharedArrayBuffer(h.groupCount + 1)) }), A, 'A_RESIDENCY');
  bad(() => L.createView({ position: [0, 0] }), C, 'C_VECTOR');
  bad(() => L.createView({ position: [0, NaN, 0] }), C, 'C_NONFINITE');
  bad(() => L.createView({ position: [1e13, 0, 0] }), C, 'C_RANGE');
  bad(() => L.createView({ forward: [0, 0, 0] }), C, 'C_FORWARD');
  bad(() => L.createView({ forward: [0, 1, 0], up: [0, 2, 0] }), C, 'C_UP');
  bad(() => L.createView({ up: [0, 0, 0] }), C, 'C_UP');
  bad(() => L.createView({ near: 10, far: 1 }), C, 'C_RANGE');
  bad(() => L.createView({ near: 0 }), C, 'C_RANGE');
  bad(() => L.createView({ cotHalfFovY: Infinity }), C, 'C_NONFINITE');
  bad(() => L.createView({ aspect: 0 }), C, 'C_RANGE');
  bad(() => L.createView({ viewportHeight: 0 }), C, 'C_RANGE');
  bad(() => L.createView({ fov: 60 }), A, 'A_UNKNOWN_KEY');
  bad(() => L.createTransform({ scale: 0 }), C, 'C_RANGE');
  bad(() => L.createTransform({ rotation: [1, 0, 0, 0, 1, 0, 0, 0] }), C, 'C_ROTATION');
  bad(() => L.createTransform({ rotation: [1, 0, 0, 0, 1, 0, 0, 0, -1] }), C, 'C_ROTATION');
  bad(() => L.createTransform({ rotation: [2, 0, 0, 0, 1, 0, 0, 0, 1] }), C, 'C_ROTATION');
  bad(() => L.createTransform({ rotation: [1, 0, 0, 0, 1, 0, 0, 0, NaN] }), C, 'C_NONFINITE');
  bad(() => L.createTransform({ translation: ['a', 0, 0] }), C, 'C_NONFINITE');
});

test('the view handle is frozen and its planes face inwards', () => {
  const view = L.createView({ position: [1, 2, 3], forward: [0, 0, -5], near: 1, far: 100 });
  assert.ok(Object.isFrozen(view) && Object.isFrozen(view.planes) && Object.isFrozen(view.position));
  assert.deepEqual(view.forward, [0, 0, -1]);
  const inside = [1, 2, 3 - 50];
  for (let k = 0; k < 24; k += 4) assert.ok(view.planes[k] * inside[0] + view.planes[k + 1] * inside[1] + view.planes[k + 2] * inside[2] + view.planes[k + 3] > 0);
  for (const outside of [[1, 2, 3 + 1], [1, 2, 3 - 200], [1 + 1000, 2, 3 - 50], [1, 2 + 1000, 3 - 50]]) {
    let anyNegative = false;
    for (let k = 0; k < 24; k += 4) if (view.planes[k] * outside[0] + view.planes[k + 1] * outside[1] + view.planes[k + 2] * outside[2] + view.planes[k + 3] < 0) anyNegative = true;
    assert.ok(anyNegative);
  }
  assert.equal(view.projScale, (1080 * 1.7320508075688772) / 2);
});
