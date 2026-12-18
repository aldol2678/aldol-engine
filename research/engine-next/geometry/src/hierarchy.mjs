// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — cluster LOD hierarchy (a DAG of cluster groups).
//
// Build, bottom up:
//   level 0   the source triangles are split into leaf clusters of at most N triangles;
//   a round   the clusters that have no parent yet ("the cut") are grouped by shared boundary edges;
//             each group is simplified to about half of its triangles while every vertex that is also
//             used outside the group stays fixed, and the result is split into new clusters.
// A group therefore replaces its input clusters ("children") by its output clusters ("parents") over
// exactly the same region with exactly the same outline. Applying any set of groups that is closed
// under "the groups that made my inputs" gives a crack-free mesh; selection picks such a set
// (src/select.mjs). Nothing here reads a clock or a random source; ties are broken by index.
import { ErrorCode, fail, readOptions, intOption, numOption, boolOption } from './errors.mjs';
import { LIMITS, FORMAT_VERSION } from './limits.mjs';
import { isMesh, validateMeshOrThrow } from './mesh.mjs';
import { EdgeMap } from './edgemap.mjs';
import { kdSplit, computeClusterBounds, encloseSpheres, ClusterEdgeScratch } from './cluster.mjs';
import { GroupSimplifier } from './simplify.mjs';

export const BOUNDS_STRIDE = 14; // sphere 4, aabb 6, cone 4
const MAX_ROUNDS = 250;

class Grow {
  constructor(Ctor, capacity) {
    this.Ctor = Ctor;
    this.a = new Ctor(Math.max(16, capacity));
    this.n = 0;
  }

  ensure(extra) {
    const need = this.n + extra;
    if (need <= this.a.length) return;
    let cap = this.a.length;
    while (cap < need) cap += Math.max(cap >> 2, 1024);
    const b = new this.Ctor(cap);
    b.set(this.a.subarray(0, this.n));
    this.a = b;
  }

  push(v) {
    if (this.n === this.a.length) this.ensure(1);
    this.a[this.n++] = v;
  }

  // Exact-size array. Large buffers are returned as a view instead of being copied a second time.
  finish() {
    if (this.n === this.a.length) return this.a;
    if (this.n * this.Ctor.BYTES_PER_ELEMENT > 64 * 1024 * 1024) return this.a.subarray(0, this.n);
    return this.a.slice(0, this.n);
  }
}

const hierarchyBrand = new WeakSet();
export const isHierarchy = (value) => typeof value === 'object' && value !== null && hierarchyBrand.has(value);
// Used by adoptHierarchy() in verify.mjs after a full structural verification.
export const brandHierarchy = (h) => {
  hierarchyBrand.add(h);
  return h;
};

export const HIERARCHY_DEFAULTS = Object.freeze({
  maxClusterTriangles: 128,
  maxGroupClusters: 16,
  simplifyRatio: 0.5,
  acceptRatio: 0.85,
  maxStuckRounds: 2,
});

export function buildHierarchy(mesh, options) {
  if (!isMesh(mesh)) fail(ErrorCode.BAD_MESH, 'M_NOT_MESH', 'expected a mesh made by createMesh()');
  const o = readOptions(options, ['maxClusterTriangles', 'maxGroupClusters', 'simplifyRatio', 'acceptRatio', 'maxStuckRounds', 'sourceTriangleMap', 'copyPositions'], 'buildHierarchy options');
  const maxTris = intOption(o, 'maxClusterTriangles', HIERARCHY_DEFAULTS.maxClusterTriangles, LIMITS.minClusterTriangles, LIMITS.maxClusterTrianglesCap);
  const groupCap = intOption(o, 'maxGroupClusters', HIERARCHY_DEFAULTS.maxGroupClusters, 2, LIMITS.maxGroupClustersCap);
  const simplifyRatio = numOption(o, 'simplifyRatio', HIERARCHY_DEFAULTS.simplifyRatio, 0.1, 0.9);
  const acceptRatio = numOption(o, 'acceptRatio', HIERARCHY_DEFAULTS.acceptRatio, simplifyRatio, 0.99);
  const maxStuck = intOption(o, 'maxStuckRounds', HIERARCHY_DEFAULTS.maxStuckRounds, 1, 8);
  const keepMap = boolOption(o, 'sourceTriangleMap', true);
  const copyPositions = boolOption(o, 'copyPositions', true);
  const hardCap = Math.min(LIMITS.maxGroupClustersCap, groupCap + (groupCap >> 1));
  const minGroup = Math.max(2, groupCap >> 2);

  const meshStats = validateMeshOrThrow(mesh);
  // The hierarchy owns its vertex positions unless the caller opts out (then the mesh must not change).
  const pos = copyPositions ? new Float32Array(mesh.positions) : mesh.positions;
  const src = mesh.indices, V = mesh.vertexCount, T = mesh.triangleCount;

  const estClusters = Math.ceil(T / maxTris) * 2 + 64;
  const idx = new Grow(Uint32Array, Math.ceil(T * 3 * 2.02) + 4096);
  const cOff = new Grow(Uint32Array, estClusters + 1);
  const cSelf = new Grow(Int32Array, estClusters);
  const cParent = new Grow(Int32Array, estClusters);
  const cLevel = new Grow(Uint8Array, estClusters);
  const cVerts = new Grow(Uint16Array, estClusters);
  const cStuck = new Grow(Uint8Array, estClusters);
  const cBounds = new Grow(Float64Array, estClusters * BOUNDS_STRIDE);
  const estGroups = Math.ceil(estClusters / 8) + 16;
  const gError = new Grow(Float64Array, estGroups);
  const gStep = new Grow(Float64Array, estGroups);
  const gSphere = new Grow(Float64Array, estGroups * 4);
  const gChildOff = new Grow(Uint32Array, estGroups + 1);
  const gChildren = new Grow(Uint32Array, estClusters);
  const gOutFirst = new Grow(Uint32Array, estGroups);
  const gOutCount = new Grow(Uint32Array, estGroups);
  cOff.push(0);
  gChildOff.push(0);
  let clusterCount = 0, groupCount = 0, maxLevel = 0;

  const tmpB = new Float64Array(BOUNDS_STRIDE);
  const addCluster = (start, end, self, level, vertexCount) => {
    cOff.push(end);
    cSelf.push(self);
    cParent.push(-1);
    cLevel.push(level);
    cVerts.push(vertexCount);
    cStuck.push(0);
    computeClusterBounds(pos, idx.a, start, end, tmpB);
    cBounds.ensure(BOUNDS_STRIDE);
    cBounds.a.set(tmpB, cBounds.n);
    cBounds.n += BOUNDS_STRIDE;
    if (level > maxLevel) maxLevel = level;
    return clusterCount++;
  };

  // owner[v]: scratch per vertex. Round use: -1 unused, >= 0 the only group key using v, -2 used by several.
  const owner = new Int32Array(V);

  // ---- level 0: leaf clusters ---------------------------------------------------------------------
  let leafSource = null;
  {
    const cx = new Float32Array(T), cy = new Float32Array(T), cz = new Float32Array(T);
    for (let t = 0; t < T; t++) {
      const a = src[t * 3] * 3, b = src[t * 3 + 1] * 3, c = src[t * 3 + 2] * 3;
      cx[t] = (pos[a] + pos[b] + pos[c]) / 3;
      cy[t] = (pos[a + 1] + pos[b + 1] + pos[c + 1]) / 3;
      cz[t] = (pos[a + 2] + pos[b + 2] + pos[c + 2]) / 3;
    }
    const order = new Uint32Array(T);
    for (let t = 0; t < T; t++) order[t] = t;
    idx.ensure(T * 3);
    kdSplit(order, 0, T, cx, cy, cz, maxTris, (lo, hi) => {
      order.subarray(lo, hi).sort();
      const A = idx.a, start = idx.n, stamp = clusterCount + 1;
      let q = start, vc = 0;
      for (let k = lo; k < hi; k++) {
        const t3 = order[k] * 3;
        for (let e = 0; e < 3; e++) {
          const v = src[t3 + e];
          A[q++] = v;
          if (owner[v] !== stamp) { owner[v] = stamp; vc++; }
        }
      }
      idx.n = q;
      addCluster(start, q, -1, 0, vc);
    });
    if (keepMap) leafSource = order;
  }
  const leafClusterCount = clusterCount;

  // ---- rounds --------------------------------------------------------------------------------------
  const simpCap = hardCap * maxTris;
  const simp = new GroupSimplifier(simpCap);
  const edgeScratch = new ClusterEdgeScratch(maxTris);
  const g2l = new Int32Array(V).fill(-1);
  const l2g = new Uint32Array(simpCap * 3);
  const lStamp = new Uint32Array(simpCap * 3);
  let lStampCounter = 0;
  const outTri = new Uint32Array(simpCap * 3);
  const lcx = new Float64Array(simpCap), lcy = new Float64Array(simpCap), lcz = new Float64Array(simpCap);
  const lOrder = new Uint32Array(simpCap);
  const sph = new Float64Array(hardCap * 2 * 4);
  const sphGet = (i, out) => { out[0] = sph[i * 4]; out[1] = sph[i * 4 + 1]; out[2] = sph[i * 4 + 2]; out[3] = sph[i * 4 + 3]; };

  const rounds = [];
  const terminal = [];
  let active = new Int32Array(clusterCount);
  for (let i = 0; i < clusterCount; i++) active[i] = i;

  while (active.length > 1) {
    if (rounds.length >= MAX_ROUNDS) fail(ErrorCode.INTERNAL, 'ROUND_LIMIT', 'hierarchy build did not converge');
    const n = active.length;

    // 1. adjacency: weight(i, j) = number of boundary edges shared by active clusters i and j
    let trianglesIn = 0;
    for (let i = 0; i < n; i++) trianglesIn += (cOff.a[active[i] + 1] - cOff.a[active[i]]) / 3;
    const edgeMap = new EdgeMap(Math.ceil(trianglesIn * 0.3) + 1024);
    const pairMap = new EdgeMap(n * 4 + 16);
    const pLo = new Grow(Int32Array, n * 4 + 16), pHi = new Grow(Int32Array, n * 4 + 16), pW = new Grow(Int32Array, n * 4 + 16);
    for (let i = 0; i < n; i++) {
      const c = active[i];
      const nb = edgeScratch.boundaryEdges(idx.a, cOff.a[c], cOff.a[c + 1]);
      const elo = edgeScratch.lo, ehi = edgeScratch.hi;
      for (let k = 0; k < nb; k++) {
        const s = edgeMap.find(elo[k], ehi[k]);
        if (s < 0) { edgeMap.insertAt(s, elo[k], ehi[k], i); continue; }
        const j = edgeMap.vals[s];
        if (j < 0) fail(ErrorCode.INTERNAL, 'CUT_NON_MANIFOLD', 'a cut edge is shared by more than two clusters');
        edgeMap.vals[s] = -1;
        const p = pairMap.find(j, i);
        if (p < 0) { pairMap.insertAt(p, j, i, pLo.n); pLo.push(j); pHi.push(i); pW.push(1); }
        else pW.a[pairMap.vals[p]]++;
      }
    }

    // 2. grouping
    const { node, nSuper } = groupClusters(n, pLo.a, pHi.a, pW.a, pLo.n, groupCap, hardCap, minGroup, active, cBounds.a);
    const gStart = new Int32Array(nSuper + 1);
    for (let i = 0; i < n; i++) gStart[node[i] + 1]++;
    for (let s = 0; s < nSuper; s++) gStart[s + 1] += gStart[s];
    const members = new Int32Array(n);
    {
      const cursor = gStart.slice(0, nSuper);
      for (let i = 0; i < n; i++) members[cursor[node[i]]++] = active[i];
    }

    // 3. which vertices are used by more than one group (or by a cluster that is in no group)
    owner.fill(-1);
    {
      const A = idx.a;
      const mark = (c, key) => {
        for (let p = cOff.a[c], e = cOff.a[c + 1]; p < e; p++) {
          const v = A[p], w = owner[v];
          if (w === -1) owner[v] = key;
          else if (w !== key) owner[v] = -2;
        }
      };
      for (let i = 0; i < n; i++) mark(active[i], node[i]);
      for (let t = 0; t < terminal.length; t++) mark(terminal[t], nSuper + t);
    }

    // 4. simplify each group
    const info = { round: rounds.length + 1, activeClusters: n, trianglesIn, groups: 0, accepted: 0, rejected: 0, singletons: 0, trianglesOut: 0, newClusters: 0, newTerminal: 0, lockedVertices: 0, groupVertices: 0 };
    const roundFirst = clusterCount;
    for (let s = 0; s < nSuper; s++) {
      const m0 = gStart[s], m1 = gStart[s + 1], cnt = m1 - m0;
      if (cnt === 0) continue;
      if (cnt === 1) {
        cStuck.a[members[m0]]++;
        info.singletons++;
        continue;
      }
      info.groups++;
      let tin = 0;
      for (let k = m0; k < m1; k++) tin += (cOff.a[members[k] + 1] - cOff.a[members[k]]) / 3;
      idx.ensure(tin * 3);
      const A = idx.a;
      let nV = 0, q = 0, childErr = 0, level = 0, locked = 0;
      for (let k = m0; k < m1; k++) {
        const c = members[k];
        for (let p = cOff.a[c], e = cOff.a[c + 1]; p < e; p++) {
          const v = A[p];
          let l = g2l[v];
          if (l < 0) {
            l = nV++;
            g2l[v] = l;
            l2g[l] = v;
            simp.px[l] = pos[v * 3]; simp.py[l] = pos[v * 3 + 1]; simp.pz[l] = pos[v * 3 + 2];
            if (owner[v] === -2) { simp.vLock[l] = 2; locked++; } else simp.vLock[l] = 0;
          }
          simp.tv[q++] = l;
        }
        const gs = cSelf.a[c];
        if (gs >= 0 && gError.a[gs] > childErr) childErr = gError.a[gs];
        if (cLevel.a[c] > level) level = cLevel.a[c];
      }
      for (let l = 0; l < nV; l++) g2l[l2g[l]] = -1;
      info.lockedVertices += locked;
      info.groupVertices += nV;
      simp.load(nV, tin);
      const tout = simp.run(Math.max(1, Math.floor(tin * simplifyRatio)));
      if (tout > acceptRatio * tin) {
        for (let k = m0; k < m1; k++) cStuck.a[members[k]]++;
        info.rejected++;
        continue;
      }
      if (level >= 250) fail(ErrorCode.INTERNAL, 'LEVEL_LIMIT', 'hierarchy is deeper than 250 levels');
      const stepError = simp.measureError();
      const nOut = simp.extract(outTri);
      for (let t = 0; t < nOut; t++) {
        const a = outTri[t * 3], b = outTri[t * 3 + 1], c = outTri[t * 3 + 2];
        lcx[t] = (simp.px[a] + simp.px[b] + simp.px[c]) / 3;
        lcy[t] = (simp.py[a] + simp.py[b] + simp.py[c]) / 3;
        lcz[t] = (simp.pz[a] + simp.pz[b] + simp.pz[c]) / 3;
        lOrder[t] = t;
      }
      const g = groupCount++;
      const firstOut = clusterCount;
      kdSplit(lOrder, 0, nOut, lcx, lcy, lcz, maxTris, (lo, hi) => {
        lOrder.subarray(lo, hi).sort();
        const B = idx.a, start = idx.n, stamp = ++lStampCounter;
        let w = start, vc = 0;
        for (let k = lo; k < hi; k++) {
          const t3 = lOrder[k] * 3;
          for (let e = 0; e < 3; e++) {
            const l = outTri[t3 + e];
            B[w++] = l2g[l];
            if (lStamp[l] !== stamp) { lStamp[l] = stamp; vc++; }
          }
        }
        idx.n = w;
        addCluster(start, w, g, level + 1, vc);
      });
      gError.push(childErr + stepError);
      gStep.push(stepError);
      gOutFirst.push(firstOut);
      gOutCount.push(clusterCount - firstOut);
      let sc = 0;
      for (let k = m0; k < m1; k++) {
        const c = members[k];
        gChildren.push(c);
        cParent.a[c] = g;
        for (let e = 0; e < 4; e++) sph[sc * 4 + e] = cBounds.a[c * BOUNDS_STRIDE + e];
        sc++;
        const gs = cSelf.a[c];
        if (gs >= 0) {
          for (let e = 0; e < 4; e++) sph[sc * 4 + e] = gSphere.a[gs * 4 + e];
          sc++;
        }
      }
      gChildOff.push(gChildren.n);
      gSphere.ensure(4);
      encloseSpheres(sc, sphGet, gSphere.a, gSphere.n);
      gSphere.n += 4;
      info.accepted++;
      info.trianglesOut += nOut;
    }
    info.newClusters = clusterCount - roundFirst;

    // 5. next cut
    const next = [];
    for (let i = 0; i < n; i++) {
      const c = active[i];
      if (cParent.a[c] !== -1) continue;
      if (cStuck.a[c] >= maxStuck) { terminal.push(c); info.newTerminal++; } else next.push(c);
    }
    for (let c = roundFirst; c < clusterCount; c++) next.push(c);
    active = Int32Array.from(next);
    rounds.push(Object.freeze(info));
  }

  // ---- result --------------------------------------------------------------------------------------
  let rootCount = 0;
  for (let c = 0; c < clusterCount; c++) if (cParent.a[c] === -1) rootCount++;
  const rootClusters = new Uint32Array(rootCount);
  for (let c = 0, r = 0; c < clusterCount; c++) if (cParent.a[c] === -1) rootClusters[r++] = c;
  let maxError = 0;
  for (let g = 0; g < groupCount; g++) if (gError.a[g] > maxError) maxError = gError.a[g];

  const h = Object.freeze({
    formatVersion: FORMAT_VERSION,
    options: Object.freeze({ maxClusterTriangles: maxTris, maxGroupClusters: groupCap, simplifyRatio, acceptRatio, maxStuckRounds: maxStuck }),
    vertexCount: V,
    positions: pos,
    sourceTriangleCount: T,
    leafSourceTriangle: leafSource,
    clusterCount,
    groupCount,
    leafClusterCount,
    levelCount: maxLevel + 1,
    indices: idx.finish(),
    clusterIndexOffset: cOff.finish(),
    clusterSelfGroup: cSelf.finish(),
    clusterParentGroup: cParent.finish(),
    clusterLevel: cLevel.finish(),
    clusterVertexCount: cVerts.finish(),
    clusterBounds: cBounds.finish(),
    groupError: gError.finish(),
    groupStepError: gStep.finish(),
    groupSphere: gSphere.finish(),
    groupChildOffset: gChildOff.finish(),
    groupChildren: gChildren.finish(),
    groupOutFirst: gOutFirst.finish(),
    groupOutCount: gOutCount.finish(),
    rootClusters,
    aabb: meshStats.aabb,
    stats: Object.freeze({
      sourceTriangles: T,
      sourceVertices: V,
      sourceBorderEdges: meshStats.borderEdges,
      leafClusters: leafClusterCount,
      clusters: clusterCount,
      groups: groupCount,
      levels: maxLevel + 1,
      lodTriangles: idx.n / 3,
      rootClusters: rootCount,
      terminalClusters: terminal.length,
      maxGroupError: maxError,
      rounds: Object.freeze(rounds),
    }),
  });
  hierarchyBrand.add(h);
  return h;
}

// ---- grouping ----------------------------------------------------------------------------------------
// Repeated heavy-edge matching: pairs of adjacent groups are merged, heaviest shared boundary first, while
// the merged size stays within `cap` clusters. Then groups smaller than `minGroup` may join a neighbour
// up to `hardCap`, and single clusters with no neighbour at all are grouped by position.
// Returns node[i] = group key of active cluster i (keys < nSuper, not necessarily dense).
function groupClusters(n, lo, hi, w, m, cap, hardCap, minGroup, active, bounds) {
  const node = new Int32Array(n);
  const size = new Int32Array(n).fill(1);
  const match = new Int32Array(n);
  const newId = new Int32Array(n);
  const newSize = new Int32Array(n);
  for (let i = 0; i < n; i++) node[i] = i;
  let nSuper = n;

  const matchRound = (limit, smallOnly) => {
    if (m === 0) return 0;
    const ord = new Uint32Array(m);
    for (let i = 0; i < m; i++) ord[i] = i;
    ord.sort((p, q) => (w[q] - w[p]) || (lo[p] - lo[q]) || (hi[p] - hi[q]));
    match.fill(-1, 0, nSuper);
    let merged = 0;
    for (let k = 0; k < m; k++) {
      const p = ord[k], a = lo[p], b = hi[p];
      if (match[a] !== -1 || match[b] !== -1) continue;
      if (size[a] + size[b] > limit) continue;
      if (smallOnly && size[a] >= minGroup && size[b] >= minGroup) continue;
      match[a] = b;
      match[b] = a;
      merged++;
    }
    if (merged === 0) return 0;
    newId.fill(-1, 0, nSuper);
    let k2 = 0;
    for (let a = 0; a < nSuper; a++) {
      if (newId[a] !== -1) continue;
      newId[a] = k2;
      let s = size[a];
      const b = match[a];
      if (b !== -1) { newId[b] = k2; s += size[b]; }
      newSize[k2++] = s;
    }
    for (let i = 0; i < n; i++) node[i] = newId[node[i]];
    size.set(newSize.subarray(0, k2));
    const pm = new EdgeMap(m + 16);
    let m2 = 0;
    for (let p = 0; p < m; p++) {
      let a = newId[lo[p]], b = newId[hi[p]];
      if (a === b) continue;
      if (a > b) { const t = a; a = b; b = t; }
      const wp = w[p];
      const s = pm.find(a, b);
      if (s < 0) { pm.insertAt(s, a, b, m2); lo[m2] = a; hi[m2] = b; w[m2] = wp; m2++; }
      else w[pm.vals[s]] += wp;
    }
    m = m2;
    nSuper = k2;
    return merged;
  };

  for (let iter = 0; iter < 16; iter++) if (matchRound(cap, false) === 0) break;
  for (let iter = 0; iter < 4; iter++) if (matchRound(hardCap, true) === 0) break;

  // single clusters without any neighbour: group them by position
  const hasPair = new Uint8Array(nSuper);
  for (let p = 0; p < m; p++) { hasPair[lo[p]] = 1; hasPair[hi[p]] = 1; }
  let iso = 0;
  for (let i = 0; i < n; i++) if (size[node[i]] === 1 && !hasPair[node[i]]) iso++;
  if (iso >= 2) {
    const item = new Int32Array(iso);
    const kx = new Float64Array(iso), ky = new Float64Array(iso), kz = new Float64Array(iso);
    const order = new Uint32Array(iso);
    for (let i = 0, k = 0; i < n; i++) {
      if (size[node[i]] !== 1 || hasPair[node[i]]) continue;
      const c = active[i] * BOUNDS_STRIDE;
      item[k] = i; kx[k] = bounds[c]; ky[k] = bounds[c + 1]; kz[k] = bounds[c + 2];
      order[k] = k;
      k++;
    }
    kdSplit(order, 0, iso, kx, ky, kz, cap, (a, b) => {
      let key = node[item[order[a]]];
      for (let k = a + 1; k < b; k++) if (node[item[order[k]]] < key) key = node[item[order[k]]];
      for (let k = a; k < b; k++) node[item[order[k]]] = key;
    });
  }
  return { node, nSuper };
}
