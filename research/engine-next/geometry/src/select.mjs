// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — LOD selection by screen-space error, frustum and cone culling.
//
// Rule. For a group g let raw(g) = "its error, projected to pixels, exceeds the threshold". A group is
// REFINED (its input clusters are used instead of its output clusters) when
//     raw(g)  and  the page holding its inputs is resident  and  every group that consumes one of its
//     output clusters is refined too.
// A cluster is in the cut when the group that made it is not refined (or it is a leaf) and the group that
// consumes it is refined (or it is a root). The last condition of "refined" makes the set of non-refined
// groups closed under "the groups that made my inputs", so the cut covers the surface exactly once whatever
// the numbers are; it does not rely on floating-point monotonicity of the projected error.
// Culling (frustum, optional normal cone) then removes cut clusters that cannot be seen.
//
// Two implementations with the same result: mode 'flat' scans every group and cluster (reference),
// mode 'traverse' walks down from the roots and skips groups whose bounding sphere is outside the frustum.
import { ErrorCode, fail, readOptions, numOption, boolOption, cleanTypedArray } from './errors.mjs';
import { isHierarchy, BOUNDS_STRIDE } from './hierarchy.mjs';
import { viewRecord, transformRecord, localizeView, IDENTITY_TRANSFORM } from './camera.mjs';

// A group sphere is treated as outside a plane only beyond this relative margin. It is larger than the
// slack verifyHierarchy() allows for sphere nesting over the deepest possible hierarchy, so a group that
// is skipped can never hide a cluster that the per-cluster test would have kept.
const GROUP_CULL_MARGIN = 1e-4;

export function createSelector(hierarchy) {
  if (!isHierarchy(hierarchy)) fail(ErrorCode.BAD_HIERARCHY, 'H_NOT_HIERARCHY', 'expected a hierarchy made by buildHierarchy() or adoptHierarchy()');
  return new Selector(hierarchy);
}

class Selector {
  #h; #C; #G;
  #off; #self; #parent; #bounds; #gError; #gSphere; #gOff; #gChildren; #gFirst; #gCount; #roots;
  #coordScale;
  #planes = new Float64Array(24);
  #ex = 0; #ey = 0; #ez = 0; #near = 0; #projScale = 0;
  #tau = 0; #residency = null; #frustumCull = true; #coneCull = false;
  #selected; #refined; #wanted; #wantedErr; #flatRefine; #evalStamp; #evalVal; #visitStamp; #stack;
  #frame = 0;
  #nSelected = 0; #nRefined = 0; #nWanted = 0; #triangles = 0; #cut = 0; #culledFrustum = 0; #culledCone = 0; #groupsCulled = 0; #groupsEvaluated = 0;

  constructor(h) {
    this.#h = h;
    const C = (this.#C = h.clusterCount), G = (this.#G = h.groupCount);
    this.#off = h.clusterIndexOffset;
    this.#self = h.clusterSelfGroup;
    this.#parent = h.clusterParentGroup;
    this.#bounds = h.clusterBounds;
    this.#gError = h.groupError;
    this.#gSphere = h.groupSphere;
    this.#gOff = h.groupChildOffset;
    this.#gChildren = h.groupChildren;
    this.#gFirst = h.groupOutFirst;
    this.#gCount = h.groupOutCount;
    this.#roots = h.rootClusters;
    let scale = 1;
    for (const v of h.aabb) if (Math.abs(v) > scale) scale = Math.abs(v);
    this.#coordScale = scale;
    this.#selected = new Uint32Array(C);
    this.#refined = new Uint32Array(G);
    this.#wanted = new Uint32Array(G);
    this.#wantedErr = new Float64Array(G);
    this.#flatRefine = new Uint8Array(G);
    this.#evalStamp = new Uint32Array(G);
    this.#evalVal = new Uint8Array(G);
    this.#visitStamp = new Uint32Array(G);
    this.#stack = new Int32Array(G);
    Object.freeze(this);
  }

  get hierarchy() {
    return this.#h;
  }

  // options: errorThresholdPx (default 1), transform (default identity), residency (Uint8Array, one flag per
  // group: are the group's input clusters loaded; default all), frustumCull (true), coneCull (false),
  // mode ('traverse' | 'flat').
  select(view, options) {
    const v = viewRecord(view);
    const o = readOptions(options, ['errorThresholdPx', 'transform', 'residency', 'frustumCull', 'coneCull', 'mode'], 'select options');
    this.#tau = numOption(o, 'errorThresholdPx', 1, 0, 1e9);
    const tr = transformRecord(o.transform === undefined ? IDENTITY_TRANSFORM : o.transform);
    this.#frustumCull = boolOption(o, 'frustumCull', true);
    this.#coneCull = boolOption(o, 'coneCull', false);
    const mode = o.mode === undefined ? 'traverse' : o.mode;
    if (mode !== 'traverse' && mode !== 'flat') fail(ErrorCode.BAD_ARGUMENT, 'A_MODE', "mode must be 'traverse' or 'flat'");
    if (o.residency === undefined || o.residency === null) this.#residency = null;
    else {
      const r = cleanTypedArray(o.residency, Uint8Array, (why) => fail(ErrorCode.BAD_ARGUMENT, 'A_RESIDENCY', `residency must be a plain Uint8Array (${why})`));
      if (r.length < this.#G) fail(ErrorCode.BAD_ARGUMENT, 'A_RESIDENCY', 'residency must hold one flag per group');
      this.#residency = r;
    }
    const local = localizeView(v, tr, { ex: 0, ey: 0, ez: 0, near: 0, projScale: 0, planes: this.#planes });
    this.#ex = local.ex; this.#ey = local.ey; this.#ez = local.ez;
    this.#near = local.near;
    this.#projScale = local.projScale;
    this.#nSelected = this.#nRefined = this.#nWanted = 0;
    this.#triangles = this.#cut = this.#culledFrustum = this.#culledCone = this.#groupsCulled = this.#groupsEvaluated = 0;

    if (mode === 'flat') this.#selectFlat();
    else this.#selectTraverse();
    this.#residency = null;

    const clusters = this.#selected.slice(0, this.#nSelected).sort();
    const refinedGroups = this.#refined.slice(0, this.#nRefined).sort();
    const nW = this.#nWanted;
    const order = Array.from({ length: nW }, (_, i) => i).sort((a, b) => this.#wanted[a] - this.#wanted[b]);
    const wantedGroups = new Uint32Array(nW), wantedError = new Float64Array(nW);
    for (let i = 0; i < nW; i++) { wantedGroups[i] = this.#wanted[order[i]]; wantedError[i] = this.#wantedErr[order[i]]; }
    return Object.freeze({
      mode,
      clusters, // ascending cluster ids to draw
      triangles: this.#triangles, // triangles in `clusters`
      cutClusters: this.#cut, // clusters that passed the LOD rule and were tested for visibility
      culledFrustum: this.#culledFrustum,
      culledCone: this.#culledCone,
      groupsEvaluated: this.#groupsEvaluated,
      groupsCulled: this.#groupsCulled, // refined groups skipped as a whole ('traverse' only)
      refinedGroups, // ascending; their pages are in use this frame
      wantedGroups, // ascending; groups that should be refined but whose page is not resident
      wantedError, // projected error in pixels of each wanted group
    });
  }

  #projError(g) {
    const s = this.#gSphere, i = g * 4;
    const dx = s[i] - this.#ex, dy = s[i + 1] - this.#ey, dz = s[i + 2] - this.#ez;
    let d = Math.sqrt(dx * dx + dy * dy + dz * dz) - s[i + 3];
    if (d < this.#near) d = this.#near;
    return (this.#gError[g] * this.#projScale) / d;
  }

  #groupOutside(g) {
    const s = this.#gSphere, i = g * 4, P = this.#planes;
    const x = s[i], y = s[i + 1], z = s[i + 2];
    const limit = -(s[i + 3] + GROUP_CULL_MARGIN * (s[i + 3] + this.#coordScale));
    for (let k = 0; k < 24; k += 4) if (P[k] * x + P[k + 1] * y + P[k + 2] * z + P[k + 3] < limit) return true;
    return false;
  }

  // Tests cluster c and records it: selected, frustum-culled or cone-culled.
  #emit(c) {
    this.#cut++;
    const cb = this.#bounds, b = c * BOUNDS_STRIDE;
    if (this.#frustumCull) {
      const P = this.#planes;
      const sx = cb[b], sy = cb[b + 1], sz = cb[b + 2], nr = -cb[b + 3];
      for (let k = 0; k < 24; k += 4) {
        const nx = P[k], ny = P[k + 1], nz = P[k + 2], d = P[k + 3];
        if (nx * sx + ny * sy + nz * sz + d < nr) { this.#culledFrustum++; return; }
        const x = nx >= 0 ? cb[b + 7] : cb[b + 4], y = ny >= 0 ? cb[b + 8] : cb[b + 5], z = nz >= 0 ? cb[b + 9] : cb[b + 6];
        if (nx * x + ny * y + nz * z + d < 0) { this.#culledFrustum++; return; }
      }
    }
    if (this.#coneCull) {
      const cutoff = cb[b + 13];
      if (cutoff <= 1) {
        const vx = cb[b] - this.#ex, vy = cb[b + 1] - this.#ey, vz = cb[b + 2] - this.#ez;
        if (vx * cb[b + 10] + vy * cb[b + 11] + vz * cb[b + 12] >= cutoff * Math.sqrt(vx * vx + vy * vy + vz * vz) + cb[b + 3]) { this.#culledCone++; return; }
      }
    }
    this.#selected[this.#nSelected++] = c;
    this.#triangles += (this.#off[c + 1] - this.#off[c]) / 3;
  }

  // ---- reference: every group (newest first), then every cluster -------------------------------------
  #selectFlat() {
    const G = this.#G, C = this.#C, refine = this.#flatRefine, parent = this.#parent, self = this.#self;
    const first = this.#gFirst, count = this.#gCount, residency = this.#residency, tau = this.#tau;
    for (let g = G - 1; g >= 0; g--) {
      let val = 0;
      const e = this.#projError(g);
      if (e > tau) {
        val = 1;
        for (let c = first[g], end = c + count[g]; c < end; c++) {
          const p = parent[c];
          if (p >= 0 && refine[p] === 0) { val = 0; break; }
        }
        if (val === 1 && residency !== null && residency[g] === 0) {
          val = 0;
          this.#wanted[this.#nWanted] = g;
          this.#wantedErr[this.#nWanted++] = e;
        }
      }
      refine[g] = val;
      if (val === 1) this.#refined[this.#nRefined++] = g;
    }
    this.#groupsEvaluated = G;
    for (let c = 0; c < C; c++) {
      const gs = self[c], gp = parent[c];
      if (gs >= 0 && refine[gs] === 1) continue;
      if (gp >= 0 && refine[gp] === 0) continue;
      this.#emit(c);
    }
  }

  // ---- top-down traversal ----------------------------------------------------------------------------
  #selectTraverse() {
    if (this.#frame >= 0xfffffff0) {
      this.#evalStamp.fill(0);
      this.#visitStamp.fill(0);
      this.#frame = 0;
    }
    const frame = ++this.#frame;
    const roots = this.#roots, stack = this.#stack, gOff = this.#gOff, children = this.#gChildren;
    let sp = 0;
    for (let i = 0; i < roots.length; i++) sp = this.#examine(roots[i], frame, sp);
    while (sp > 0) {
      const g = stack[--sp];
      for (let k = gOff[g], end = gOff[g + 1]; k < end; k++) sp = this.#examine(children[k], frame, sp);
    }
  }

  // Cluster c is reachable (its consumer is refined, or it is a root): draw it or descend into its maker.
  #examine(c, frame, sp) {
    const gs = this.#self[c];
    if (gs < 0 || this.#refine(gs, frame) === 0) {
      this.#emit(c);
      return sp;
    }
    if (this.#visitStamp[gs] !== frame) {
      this.#visitStamp[gs] = frame;
      if (this.#frustumCull && this.#groupOutside(gs)) this.#groupsCulled++;
      else this.#stack[sp++] = gs;
    }
    return sp;
  }

  // Memoised per frame. Recursion goes up the DAG only, so its depth is at most the number of levels.
  #refine(g, frame) {
    if (this.#evalStamp[g] === frame) return this.#evalVal[g];
    let val = 0;
    const e = this.#projError(g);
    if (e > this.#tau) {
      val = 1;
      const parent = this.#parent;
      for (let c = this.#gFirst[g], end = c + this.#gCount[g]; c < end; c++) {
        const p = parent[c];
        if (p >= 0 && this.#refine(p, frame) === 0) { val = 0; break; }
      }
      if (val === 1 && this.#residency !== null && this.#residency[g] === 0) {
        val = 0;
        this.#wanted[this.#nWanted] = g;
        this.#wantedErr[this.#nWanted++] = e;
      }
    }
    this.#evalStamp[g] = frame;
    this.#evalVal[g] = val;
    this.#groupsEvaluated++;
    if (val === 1) this.#refined[this.#nRefined++] = g;
    return val;
  }
}
