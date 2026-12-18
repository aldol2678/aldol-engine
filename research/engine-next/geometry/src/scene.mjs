// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — a scene: one hierarchy drawn many times, and one frame of
// selection (plus streaming when a cache is given).
// Instances share the geometry: "instanced" triangle counts are repeats of the same unique triangles and
// are always reported next to the unique count, never instead of it.
import { ErrorCode, fail, readOptions, numOption, boolOption, listLength, readList } from './errors.mjs';
import { LIMITS } from './limits.mjs';
import { isHierarchy } from './hierarchy.mjs';
import { createSelector } from './select.mjs';
import { viewRecord, transformRecord, IDENTITY_TRANSFORM } from './camera.mjs';
import { isStreamingCache } from './cache.mjs';

// An instance is skipped as a whole only when its bounding sphere is outside a frustum plane by more than
// this relative margin, so that skipping never removes a cluster the per-cluster test would have kept.
const INSTANCE_CULL_MARGIN = 1e-9;

export function createScene(hierarchy, transforms) {
  if (!isHierarchy(hierarchy)) fail(ErrorCode.BAD_HIERARCHY, 'H_NOT_HIERARCHY', 'expected a hierarchy made by buildHierarchy() or adoptHierarchy()');
  let list;
  if (transforms === undefined) list = [IDENTITY_TRANSFORM];
  else {
    // own data elements only: an element that is a getter is refused without being called
    const n = listLength(transforms);
    if (n < 0) fail(ErrorCode.BAD_ARGUMENT, 'A_TYPE', 'transforms must be an array of transforms made by createTransform()');
    if (n < 1) fail(ErrorCode.BAD_ARGUMENT, 'S_NO_INSTANCES', 'a scene needs at least one instance');
    if (n > LIMITS.maxInstances) fail(ErrorCode.LIMIT_EXCEEDED, 'S_TOO_MANY_INSTANCES', `more than ${LIMITS.maxInstances} instances`);
    list = readList(transforms, n);
    if (list === null) fail(ErrorCode.BAD_ARGUMENT, 'A_ACCESSOR', 'transforms must hold plain elements (no accessors)');
  }
  return new Scene(hierarchy, list);
}

class Scene {
  #h; #n; #handles; #spheres; #selector; #resBuf = null;
  #seen; #wantErr; #wantSeen; #stamp = 0;

  constructor(h, list) {
    const n = list.length;
    this.#h = h; this.#n = n; this.#handles = list;
    const a = h.aabb;
    const cx = (a[0] + a[3]) / 2, cy = (a[1] + a[4]) / 2, cz = (a[2] + a[5]) / 2;
    const hx = (a[3] - a[0]) / 2, hy = (a[4] - a[1]) / 2, hz = (a[5] - a[2]) / 2;
    const radius = Math.sqrt(hx * hx + hy * hy + hz * hz);
    const spheres = (this.#spheres = new Float64Array(n * 4));
    for (let i = 0; i < n; i++) {
      const t = transformRecord(list[i]), m = t.r, s = t.s;
      spheres[i * 4] = s * (m[0] * cx + m[1] * cy + m[2] * cz) + t.tx;
      spheres[i * 4 + 1] = s * (m[3] * cx + m[4] * cy + m[5] * cz) + t.ty;
      spheres[i * 4 + 2] = s * (m[6] * cx + m[7] * cy + m[8] * cz) + t.tz;
      spheres[i * 4 + 3] = s * radius;
    }
    this.#selector = createSelector(h);
    this.#seen = new Uint32Array(h.groupCount);
    this.#wantSeen = new Uint32Array(h.groupCount);
    this.#wantErr = new Float64Array(h.groupCount);
    Object.freeze(this);
  }

  get hierarchy() { return this.#h; }
  get instanceCount() { return this.#n; }
  get uniqueSourceTriangles() { return this.#h.sourceTriangleCount; }
  get instancedSourceTriangles() { return this.#h.sourceTriangleCount * this.#n; }

  // options: errorThresholdPx (1), frustumCull (true), coneCull (false), mode ('traverse' | 'flat'),
  //          collect (true: keep the cluster list of every instance), cache (a streaming cache of this
  //          hierarchy: the frame then also reports page use, requests missing pages and loads them).
  select(view, options) {
    const v = viewRecord(view);
    const o = readOptions(options, ['errorThresholdPx', 'frustumCull', 'coneCull', 'mode', 'collect', 'cache'], 'scene select options');
    const errorThresholdPx = numOption(o, 'errorThresholdPx', 1, 0, 1e9);
    const frustumCull = boolOption(o, 'frustumCull', true);
    const coneCull = boolOption(o, 'coneCull', false);
    const collect = boolOption(o, 'collect', true);
    const mode = o.mode === undefined ? 'traverse' : o.mode;
    if (mode !== 'traverse' && mode !== 'flat') fail(ErrorCode.BAD_ARGUMENT, 'A_MODE', "mode must be 'traverse' or 'flat'");
    const cache = o.cache === undefined || o.cache === null ? null : o.cache;
    if (cache !== null && (!isStreamingCache(cache) || cache.table.hierarchy !== this.#h)) fail(ErrorCode.BAD_ARGUMENT, 'S_CACHE_MISMATCH', 'cache must be a streaming cache made for the hierarchy of this scene');

    if (this.#stamp >= 0xfffffff0) { this.#seen.fill(0); this.#wantSeen.fill(0); this.#stamp = 0; }
    const stamp = ++this.#stamp;
    const n = this.#n, spheres = this.#spheres, planes = v.planes, handles = this.#handles, selector = this.#selector;
    const seen = this.#seen, wantSeen = this.#wantSeen, wantErr = this.#wantErr;
    const eyeScale = Math.max(Math.abs(v.px), Math.abs(v.py), Math.abs(v.pz), 1);
    const refinedList = [], wantedList = [];
    const perInstance = collect ? [] : null;
    let visibleInstances = 0, culledInstances = 0, triangles = 0, clusters = 0, cutClusters = 0, culledFrustum = 0, culledCone = 0, groupsEvaluated = 0, groupsCulled = 0;

    let residency;
    if (cache !== null) {
      cache.beginFrame();
      if (this.#resBuf === null) this.#resBuf = new Uint8Array(cache.table.pageCount);
      residency = cache.residency(this.#resBuf);
    }
    let stream = null;
    try {
      const selectOptions = { errorThresholdPx, frustumCull, coneCull, mode, transform: IDENTITY_TRANSFORM, residency };
      for (let i = 0; i < n; i++) {
        if (frustumCull) {
          const x = spheres[i * 4], y = spheres[i * 4 + 1], z = spheres[i * 4 + 2], r = spheres[i * 4 + 3];
          const limit = -(r + INSTANCE_CULL_MARGIN * (r + Math.max(Math.abs(x), Math.abs(y), Math.abs(z)) + eyeScale));
          let outside = false;
          for (let k = 0; k < 24; k += 4) if (planes[k] * x + planes[k + 1] * y + planes[k + 2] * z + planes[k + 3] < limit) { outside = true; break; }
          if (outside) { culledInstances++; continue; }
        }
        selectOptions.transform = handles[i];
        const r = selector.select(view, selectOptions);
        cutClusters += r.cutClusters; culledFrustum += r.culledFrustum; culledCone += r.culledCone;
        groupsEvaluated += r.groupsEvaluated; groupsCulled += r.groupsCulled;
        for (let k = 0; k < r.refinedGroups.length; k++) {
          const g = r.refinedGroups[k];
          if (seen[g] !== stamp) { seen[g] = stamp; refinedList.push(g); }
        }
        for (let k = 0; k < r.wantedGroups.length; k++) {
          const g = r.wantedGroups[k], e = r.wantedError[k];
          if (wantSeen[g] !== stamp) { wantSeen[g] = stamp; wantErr[g] = e; wantedList.push(g); }
          else if (e > wantErr[g]) wantErr[g] = e;
        }
        if (r.clusters.length === 0) continue;
        visibleInstances++;
        triangles += r.triangles;
        clusters += r.clusters.length;
        if (collect) perInstance.push(Object.freeze({ instance: i, clusters: r.clusters, triangles: r.triangles }));
      }
    } catch (e) {
      if (cache !== null) cache.endFrame();
      throw e;
    }
    const refinedGroups = Uint32Array.from(refinedList).sort();
    const wantedGroups = Uint32Array.from(wantedList).sort();
    const wantedError = new Float64Array(wantedGroups.length);
    for (let k = 0; k < wantedGroups.length; k++) wantedError[k] = wantErr[wantedGroups[k]];
    if (cache !== null) {
      cache.reportUse(refinedGroups);
      for (let k = 0; k < wantedGroups.length; k++) cache.request(wantedGroups[k], wantedError[k]);
      stream = cache.endFrame();
    }
    return Object.freeze({
      instances: n, visibleInstances, culledInstances,
      triangles, // selected triangles summed over instances (repeats of shared geometry count each time)
      clusters, cutClusters, culledFrustum, culledCone, groupsEvaluated, groupsCulled,
      perInstance: collect ? Object.freeze(perInstance) : null,
      refinedGroups, wantedGroups, wantedError, stream,
    });
  }
}
