// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — structural verifier for a cluster LOD hierarchy.
// verifyHierarchy() re-derives every rule the hierarchy must obey from the raw arrays and rejects the
// first violation with a specific reason. It trusts nothing the builder computed: bounds, cones, levels,
// links, error monotonicity, sphere nesting and the crack-prevention rule are all re-checked.
// It accepts a hierarchy made by buildHierarchy() or any plain object of the same shape (e.g. a mutant).
import { ErrorCode, GeoError, fail, ok, err, readOptions, boolOption, cleanTypedArray, ownData } from './errors.mjs';
import { LIMITS, FORMAT_VERSION } from './limits.mjs';
import { isMesh } from './mesh.mjs';
import { CONE_DISABLED } from './cluster.mjs';
import { BOUNDS_STRIDE, brandHierarchy } from './hierarchy.mjs';

const bad = (reason, message) => fail(ErrorCode.BAD_HIERARCHY, reason, message);

const FIELDS = [
  ['positions', Float32Array], ['indices', Uint32Array], ['clusterIndexOffset', Uint32Array],
  ['clusterSelfGroup', Int32Array], ['clusterParentGroup', Int32Array], ['clusterLevel', Uint8Array],
  ['clusterVertexCount', Uint16Array], ['clusterBounds', Float64Array], ['groupError', Float64Array],
  ['groupStepError', Float64Array], ['groupSphere', Float64Array], ['groupChildOffset', Uint32Array],
  ['groupChildren', Uint32Array], ['groupOutFirst', Uint32Array], ['groupOutCount', Uint32Array],
  ['rootClusters', Uint32Array],
];
const COUNTS = ['vertexCount', 'sourceTriangleCount', 'clusterCount', 'groupCount', 'leafClusterCount', 'levelCount'];

// Reads the fields of a hierarchy-shaped object into clean typed arrays and plain integers.
// Only own data properties are read: an accessor is refused (H_ACCESSOR) without being called, and an
// inherited field counts as missing. A Proxy can still run its own traps; whatever they throw is H_HOSTILE.
function readParts(h) {
  if (h === null || typeof h !== 'object') bad('H_TYPE', 'hierarchy must be an object');
  const p = Object.create(null);
  const accessor = (k) => bad('H_ACCESSOR', `${String(k)} is an accessor property; only plain data fields are read`);
  try {
    const get = (k) => ownData(h, k, accessor);
    for (const k of COUNTS) {
      const v = get(k);
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) bad('H_COUNT', `${k} must be a non-negative integer`);
      p[k] = v;
    }
    if (get('formatVersion') !== FORMAT_VERSION) bad('H_VERSION', 'unsupported hierarchy format version');
    for (const [k, Ctor] of FIELDS) p[k] = cleanTypedArray(get(k), Ctor, (r) => bad('H_ARRAY', `${k} must be a plain ${Ctor.name} (${r})`));
    const lst = get('leafSourceTriangle');
    p.leafSourceTriangle = lst === null || lst === undefined ? null : cleanTypedArray(lst, Uint32Array, (r) => bad('H_ARRAY', `leafSourceTriangle must be a plain Uint32Array (${r})`));
    const opt = get('options');
    const mct = opt !== null && typeof opt === 'object' ? ownData(opt, 'maxClusterTriangles', accessor) : undefined;
    if (typeof mct !== 'number' || !Number.isInteger(mct) || mct < LIMITS.minClusterTriangles || mct > LIMITS.maxClusterTrianglesCap) bad('H_OPTIONS', 'options.maxClusterTriangles is out of range');
    p.maxClusterTriangles = mct;
  } catch (e) {
    if (e instanceof GeoError) throw e;
    bad('H_HOSTILE', 'hierarchy fields could not be read');
  }
  return p;
}

// Open-addressing multiset of directed edges (a -> b keyed as a * 2^26 + b) with O(used) clearing.
class DirectedEdges {
  constructor() {
    this.cap = 1024;
    this.keys = new Float64Array(this.cap).fill(-1);
    this.count = new Uint8Array(this.cap);
    this.slots = new Int32Array(this.cap);
    this.used = 0;
  }

  reset(expected) {
    for (let i = 0; i < this.used; i++) this.keys[this.slots[i]] = -1;
    this.used = 0;
    let cap = this.cap;
    while (cap < expected * 2 + 16) cap *= 2;
    if (cap !== this.cap) {
      this.cap = cap;
      this.keys = new Float64Array(cap).fill(-1);
      this.count = new Uint8Array(cap);
      this.slots = new Int32Array(cap);
    }
  }

  #slot(a, b) {
    const key = a * 67108864 + b, mask = this.cap - 1, keys = this.keys;
    let s = (Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca6b) ^ (a >>> 7)) & mask;
    for (;;) {
      const k = keys[s];
      if (k === key) return s;
      if (k === -1) return -1 - s;
      s = (s + 1) & mask;
    }
  }

  // Returns how many times a -> b had been added before.
  add(a, b) {
    const s = this.#slot(a, b);
    if (s >= 0) return this.count[s]++;
    const t = -1 - s;
    this.keys[t] = a * 67108864 + b;
    this.count[t] = 1;
    this.slots[this.used++] = t;
    return 0;
  }

  has(a, b) {
    return this.#slot(a, b) >= 0;
  }
}

export function verifyHierarchy(hierarchy, options) {
  try {
    return ok(verifyHierarchyOrThrow(hierarchy, options));
  } catch (e) {
    if (e instanceof GeoError) return err(e.code, e.reason, e.message);
    throw e;
  }
}

export function verifyHierarchyOrThrow(hierarchy, options) {
  const o = readOptions(options, ['mesh', 'checkGeometry', 'checkLocks'], 'verifyHierarchy options');
  const checkGeometry = boolOption(o, 'checkGeometry', true);
  const checkLocks = boolOption(o, 'checkLocks', true);
  const mesh = o.mesh;
  if (mesh !== undefined && !isMesh(mesh)) fail(ErrorCode.BAD_ARGUMENT, 'A_TYPE', 'options.mesh must be a mesh made by createMesh()');
  const p = readParts(hierarchy);
  const { vertexCount: V, sourceTriangleCount: T, clusterCount: C, groupCount: G, leafClusterCount: L, maxClusterTriangles: maxTris } = p;
  const { positions: pos, indices: ix, clusterIndexOffset: off, clusterSelfGroup: self, clusterParentGroup: parent, clusterLevel: level } = p;

  // ---- A. shape -------------------------------------------------------------------------------------
  if (V < 3 || V > LIMITS.maxVertices) bad('H_COUNT', 'vertexCount out of range');
  if (T < 1 || T > LIMITS.maxTriangles) bad('H_COUNT', 'sourceTriangleCount out of range');
  if (C < 1 || L < 1 || L > C) bad('H_COUNT', 'cluster counts are inconsistent');
  const len = (k, n) => { if (p[k].length !== n) bad('H_LENGTH', `${k} has length ${p[k].length}, expected ${n}`); };
  len('positions', V * 3);
  len('clusterIndexOffset', C + 1);
  len('clusterSelfGroup', C);
  len('clusterParentGroup', C);
  len('clusterLevel', C);
  len('clusterVertexCount', C);
  len('clusterBounds', C * BOUNDS_STRIDE);
  len('groupError', G);
  len('groupStepError', G);
  len('groupSphere', G * 4);
  len('groupChildOffset', G + 1);
  len('groupOutFirst', G);
  len('groupOutCount', G);
  if (off[0] !== 0) bad('H_OFFSETS', 'clusterIndexOffset must start at 0');
  len('indices', off[C]);
  if (p.groupChildOffset[0] !== 0) bad('H_OFFSETS', 'groupChildOffset must start at 0');
  len('groupChildren', p.groupChildOffset[G]);

  // ---- B. positions ---------------------------------------------------------------------------------
  const cap = LIMITS.maxAbsCoordinate;
  let scale = 1;
  for (let k = 0; k < pos.length; k++) {
    const x = pos[k];
    if (!(x >= -cap && x <= cap)) bad('H_POSITIONS', `position component ${k} is not finite or beyond the cap`);
    const ax = x < 0 ? -x : x;
    if (ax > scale) scale = ax;
  }
  if (mesh !== undefined) {
    if (mesh.vertexCount !== V || mesh.triangleCount !== T) bad('H_MESH_MISMATCH', 'mesh size differs from the hierarchy');
    if (mesh.positions !== pos) {
      const mp = mesh.positions;
      for (let k = 0; k < pos.length; k++) if (mp[k] !== pos[k]) bad('H_MESH_MISMATCH', 'mesh positions differ from the hierarchy');
    }
  }

  // ---- C. clusters ----------------------------------------------------------------------------------
  const relSq = LIMITS.degenerateRel * LIMITS.degenerateRel;
  const stamp = new Int32Array(V).fill(-1);
  let lodTriangles = 0, leafTriangles = 0;
  for (let c = 0; c < C; c++) {
    const a0 = off[c], a1 = off[c + 1];
    const n = a1 - a0;
    if (!(a1 > a0) || n % 3 !== 0 || n / 3 > maxTris) bad('H_CLUSTER_SIZE', `cluster ${c} has ${n / 3} triangles (limit ${maxTris})`);
    let vc = 0;
    for (let t = a0; t < a1; t += 3) {
      const a = ix[t], b = ix[t + 1], d = ix[t + 2];
      if (a >= V || b >= V || d >= V) bad('H_INDEX_RANGE', `cluster ${c} references a vertex beyond ${V - 1}`);
      if (a === b || b === d || a === d) bad('H_DEGENERATE', `cluster ${c} has a triangle that repeats a vertex`);
      const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
      const e1x = pos[b * 3] - ax, e1y = pos[b * 3 + 1] - ay, e1z = pos[b * 3 + 2] - az;
      const e2x = pos[d * 3] - ax, e2y = pos[d * 3 + 1] - ay, e2z = pos[d * 3 + 2] - az;
      const e3x = e2x - e1x, e3y = e2y - e1y, e3z = e2z - e1z;
      const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
      const l1 = e1x * e1x + e1y * e1y + e1z * e1z, l2 = e2x * e2x + e2y * e2y + e2z * e2z, l3 = e3x * e3x + e3y * e3y + e3z * e3z;
      const lm = l1 > l2 ? (l1 > l3 ? l1 : l3) : l2 > l3 ? l2 : l3;
      if (!(nx * nx + ny * ny + nz * nz > relSq * lm * lm)) bad('H_DEGENERATE', `cluster ${c} has a triangle without area`);
      if (stamp[a] !== c) { stamp[a] = c; vc++; }
      if (stamp[b] !== c) { stamp[b] = c; vc++; }
      if (stamp[d] !== c) { stamp[d] = c; vc++; }
    }
    if (p.clusterVertexCount[c] !== vc) bad('H_VERTEX_COUNT', `cluster ${c} stores ${p.clusterVertexCount[c]} vertices, has ${vc}`);
    lodTriangles += n / 3;
    const isLeaf = c < L;
    if (isLeaf) {
      if (self[c] !== -1 || level[c] !== 0) bad('H_LEAF', `leaf cluster ${c} must have no producing group and level 0`);
      leafTriangles += n / 3;
    } else if (!(self[c] >= 0 && self[c] < G)) bad('H_SELF_LINK', `cluster ${c} has no valid producing group`);
    if (!(parent[c] >= -1 && parent[c] < G)) bad('H_PARENT_LINK', `cluster ${c} has an invalid consuming group`);
  }
  if (leafTriangles !== T) bad('H_LEAF_COUNT', `leaf clusters hold ${leafTriangles} triangles, the source has ${T}`);

  // ---- D. leaves are the source triangles ---------------------------------------------------------
  let leafSourceChecked = false;
  if (p.leafSourceTriangle !== null) {
    const map = p.leafSourceTriangle;
    if (map.length !== T) bad('H_LEAF_MAP', 'leafSourceTriangle has the wrong length');
    const seen = new Uint8Array(T);
    for (let k = 0; k < T; k++) {
      const t = map[k];
      if (t >= T || seen[t]) bad('H_LEAF_MAP', 'leafSourceTriangle is not a permutation of the source triangles');
      seen[t] = 1;
    }
    if (mesh !== undefined) {
      const mi = mesh.indices;
      for (let k = 0; k < T; k++) {
        const t = map[k] * 3;
        if (ix[k * 3] !== mi[t] || ix[k * 3 + 1] !== mi[t + 1] || ix[k * 3 + 2] !== mi[t + 2]) bad('H_LEAF_MISMATCH', `leaf triangle ${k} differs from source triangle ${map[k]}`);
      }
      leafSourceChecked = true;
    }
  } else if (mesh !== undefined) bad('H_LEAF_MAP', 'a mesh was given but the hierarchy has no leafSourceTriangle map');

  // ---- E. groups ------------------------------------------------------------------------------------
  const { groupError: gErr, groupStepError: gStep, groupSphere: gSph, groupChildOffset: gOff, groupChildren: gCh, groupOutFirst: gFirst, groupOutCount: gCount, clusterBounds: cb } = p;
  const tolAbs = scale * 1e-7;
  let nextOut = L, childTotal = 0, maxLevel = 0, maxError = 0;
  for (let g = 0; g < G; g++) {
    const first = gFirst[g], count = gCount[g];
    if (first !== nextOut || count < 1 || first + count > C) bad('H_GROUP_OUT', `group ${g} output range is not contiguous`);
    nextOut = first + count;
    const k0 = gOff[g], k1 = gOff[g + 1];
    if (!(k1 > k0)) bad('H_GROUP_CHILDREN', `group ${g} has no input clusters`);
    const step = gStep[g], e = gErr[g];
    if (!(step >= 0 && step <= Number.MAX_VALUE) || !(e >= 0 && e <= Number.MAX_VALUE)) bad('H_ERROR_RANGE', `group ${g} has a negative or non-finite error`);
    const sx = gSph[g * 4], sy = gSph[g * 4 + 1], sz = gSph[g * 4 + 2], sr = gSph[g * 4 + 3];
    if (!(sr >= 0 && sr <= Number.MAX_VALUE) || !Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz)) bad('H_SPHERE_RANGE', `group ${g} has a non-finite sphere`);
    const slack = sr * 1e-7 + tolAbs;
    let childErr = 0, childLevel = 0, trisIn = 0, prev = -1;
    for (let k = k0; k < k1; k++) {
      const c = gCh[k];
      if (c >= first) bad('H_GROUP_ORDER', `group ${g} consumes cluster ${c}, which is not older than its own output`);
      if (c <= prev) bad('H_GROUP_CHILDREN', `group ${g} input clusters are not strictly ascending`);
      prev = c;
      if (parent[c] !== g) bad('H_PARENT_LINK', `cluster ${c} is consumed by group ${g} but links to ${parent[c]}`);
      trisIn += (off[c + 1] - off[c]) / 3;
      if (level[c] > childLevel) childLevel = level[c];
      const b = c * BOUNDS_STRIDE;
      let dx = cb[b] - sx, dy = cb[b + 1] - sy, dz = cb[b + 2] - sz;
      if (!(Math.sqrt(dx * dx + dy * dy + dz * dz) + cb[b + 3] <= sr + slack)) bad('H_SPHERE_NEST', `group ${g} sphere does not contain input cluster ${c}`);
      const gs = self[c];
      if (gs >= 0) {
        if (gErr[gs] > childErr) childErr = gErr[gs];
        dx = gSph[gs * 4] - sx; dy = gSph[gs * 4 + 1] - sy; dz = gSph[gs * 4 + 2] - sz;
        if (!(Math.sqrt(dx * dx + dy * dy + dz * dz) + gSph[gs * 4 + 3] <= sr + slack)) bad('H_SPHERE_NEST', `group ${g} sphere does not contain the sphere of group ${gs}`);
      }
    }
    childTotal += k1 - k0;
    if (!(e >= childErr)) bad('H_ERROR_MONOTONE', `group ${g} error ${e} is below its input error ${childErr}`);
    if (e !== childErr + step) bad('H_ERROR_SUM', `group ${g} error is not input error + step error`);
    let trisOut = 0;
    for (let c = first; c < first + count; c++) {
      if (self[c] !== g) bad('H_SELF_LINK', `cluster ${c} is produced by group ${g} but links to ${self[c]}`);
      if (level[c] !== childLevel + 1) bad('H_LEVEL', `cluster ${c} has level ${level[c]}, expected ${childLevel + 1}`);
      trisOut += (off[c + 1] - off[c]) / 3;
    }
    if (!(trisOut < trisIn)) bad('H_NOT_SIMPLIFIED', `group ${g} does not reduce its triangle count`);
    if (childLevel + 1 > maxLevel) maxLevel = childLevel + 1;
    if (e > maxError) maxError = e;
  }
  if (nextOut !== C) bad('H_GROUP_OUT', 'group outputs do not cover every non-leaf cluster');
  let consumed = 0, roots = 0;
  for (let c = 0; c < C; c++) if (parent[c] >= 0) consumed++; else roots++;
  if (consumed !== childTotal) bad('H_PARENT_LINK', 'a cluster links to a group that does not list it');
  if (p.levelCount !== maxLevel + 1) bad('H_LEVEL', 'levelCount does not match the cluster levels');

  // ---- F. roots -------------------------------------------------------------------------------------
  if (p.rootClusters.length !== roots) bad('H_ROOTS', 'rootClusters does not list every cluster without a consuming group');
  for (let c = 0, r = 0; c < C; c++) if (parent[c] === -1 && p.rootClusters[r++] !== c) bad('H_ROOTS', 'rootClusters is not the ascending list of clusters without a consuming group');

  // ---- G. bounds and cones re-derived from the geometry ---------------------------------------------
  if (checkGeometry) {
    for (let c = 0; c < C; c++) {
      const b = c * BOUNDS_STRIDE;
      const sx = cb[b], sy = cb[b + 1], sz = cb[b + 2], sr = cb[b + 3];
      for (let e = 0; e < BOUNDS_STRIDE; e++) if (!Number.isFinite(cb[b + e])) bad('H_BOUNDS_RANGE', `cluster ${c} has a non-finite bound`);
      if (!(sr >= 0)) bad('H_BOUNDS_RANGE', `cluster ${c} has a negative radius`);
      const lim = sr + sr * 1e-7 + tolAbs;
      const ax = cb[b + 10], ay = cb[b + 11], az = cb[b + 12], cutoff = cb[b + 13];
      let minDot = -1;
      if (cutoff !== CONE_DISABLED) {
        if (!(cutoff >= 0 && cutoff <= 1)) bad('H_CONE', `cluster ${c} has an invalid cone cutoff`);
        const al = Math.sqrt(ax * ax + ay * ay + az * az);
        if (!(al > 1 - 1e-6 && al < 1 + 1e-6)) bad('H_CONE', `cluster ${c} cone axis is not a unit vector`);
        minDot = Math.sqrt(1 - cutoff * cutoff) - 1e-7;
      }
      for (let t = off[c]; t < off[c + 1]; t += 3) {
        const i0 = ix[t] * 3, i1 = ix[t + 1] * 3, i2 = ix[t + 2] * 3;
        for (let e = 0; e < 3; e++) {
          const i = e === 0 ? i0 : e === 1 ? i1 : i2;
          const x = pos[i], y = pos[i + 1], z = pos[i + 2];
          const dx = x - sx, dy = y - sy, dz = z - sz;
          if (!(Math.sqrt(dx * dx + dy * dy + dz * dz) <= lim)) bad('H_SPHERE', `cluster ${c} has a vertex outside its sphere`);
          if (!(x >= cb[b + 4] && y >= cb[b + 5] && z >= cb[b + 6] && x <= cb[b + 7] && y <= cb[b + 8] && z <= cb[b + 9])) bad('H_AABB', `cluster ${c} has a vertex outside its box`);
        }
        if (cutoff !== CONE_DISABLED) {
          const e1x = pos[i1] - pos[i0], e1y = pos[i1 + 1] - pos[i0 + 1], e1z = pos[i1 + 2] - pos[i0 + 2];
          const e2x = pos[i2] - pos[i0], e2y = pos[i2 + 1] - pos[i0 + 1], e2z = pos[i2 + 2] - pos[i0 + 2];
          const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
          const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
          if (!((nx * ax + ny * ay + nz * az) / nl >= minDot)) bad('H_CONE', `cluster ${c} has a triangle outside its normal cone`);
        }
      }
    }
  }

  // ---- H. crack rule, by replaying the build ------------------------------------------------------
  // use[v] = how many triangle corners of the current cut reference v. For each group, a vertex of its
  // input that is referenced more often by the whole cut than by the input alone is "locked".
  let lockedBoundaryEdges = 0;
  if (checkLocks) {
    const use = new Int32Array(V);
    for (let k = 0, e = off[L]; k < e; k++) use[ix[k]]++;
    const local = stamp.fill(-1); // global vertex -> local id for the group being checked
    let lUse = new Int32Array(1024), lOut = new Uint8Array(1024), lGlobal = new Int32Array(1024);
    const inE = new DirectedEdges(), outE = new DirectedEdges();
    for (let g = 0; g < G; g++) {
      let nV = 0, corners = 0;
      for (let k = gOff[g]; k < gOff[g + 1]; k++) corners += off[gCh[k] + 1] - off[gCh[k]];
      if (lUse.length < corners) { lUse = new Int32Array(corners * 2); lOut = new Uint8Array(corners * 2); lGlobal = new Int32Array(corners * 2); }
      inE.reset(corners);
      for (let k = gOff[g]; k < gOff[g + 1]; k++) {
        const c = gCh[k];
        for (let t = off[c]; t < off[c + 1]; t += 3) {
          for (let e = 0; e < 3; e++) {
            const a = ix[t + e], b = ix[t + (e + 1) % 3];
            let l = local[a];
            if (l < 0) { l = nV++; local[a] = l; lGlobal[l] = a; lUse[l] = 0; lOut[l] = 0; }
            lUse[l]++;
            if (inE.add(a, b) !== 0) bad('H_GROUP_IN_NON_MANIFOLD', `group ${g} input uses directed edge ${a}->${b} twice`);
          }
        }
      }
      const first = gFirst[g], last = first + gCount[g];
      outE.reset(off[last] - off[first]);
      for (let t = off[first]; t < off[last]; t += 3) {
        for (let e = 0; e < 3; e++) {
          const a = ix[t + e], b = ix[t + (e + 1) % 3];
          const la = local[a], lb = local[b];
          if (la < 0 || lb < 0) bad('H_NEW_VERTEX', `group ${g} output uses a vertex its input does not have`);
          lOut[la] = 1;
          if (outE.add(a, b) !== 0) bad('H_GROUP_OUT_NON_MANIFOLD', `group ${g} output uses directed edge ${a}->${b} twice`);
          if (use[a] > lUse[la] && use[b] > lUse[lb]) {
            // both ends are also used outside the group: the edge must be an input edge, and if it was
            // open on the input side (the outside shares it) it must stay open on the output side
            if (!inE.has(a, b)) bad('H_LOCKED_EDGE_CREATED', `group ${g} output creates edge ${a}->${b} between two locked vertices`);
          }
        }
      }
      for (let k = gOff[g]; k < gOff[g + 1]; k++) {
        const c = gCh[k];
        for (let t = off[c]; t < off[c + 1]; t += 3) {
          for (let e = 0; e < 3; e++) {
            const a = ix[t + e], b = ix[t + (e + 1) % 3];
            if (!(use[a] > lUse[local[a]] && use[b] > lUse[local[b]])) continue;
            if (inE.has(b, a)) continue; // interior to the input
            lockedBoundaryEdges++;
            // (It cannot have been closed either: b->a in the output would be an edge between two locked
            // vertices, which the rule above only lets through when the input already had b->a.)
            if (!outE.has(a, b)) bad('H_BOUNDARY_MOVED', `group ${g} output lost boundary edge ${a}->${b}, which is shared with the outside`);
          }
        }
      }
      for (let l = 0; l < nV; l++) {
        const v = lGlobal[l];
        if (use[v] > lUse[l] && !lOut[l]) bad('H_LOCKED_VERTEX_REMOVED', `group ${g} output dropped vertex ${v}, which is used outside the group`);
        use[v] -= lUse[l];
        local[v] = -1;
      }
      for (let k = off[first], e = off[last]; k < e; k++) use[ix[k]]++;
    }
  }

  return Object.freeze({
    clusters: C,
    groups: G,
    leafClusters: L,
    rootClusters: roots,
    levels: maxLevel + 1,
    lodTriangles,
    maxGroupError: maxError,
    geometryChecked: checkGeometry,
    locksChecked: checkLocks,
    lockedBoundaryEdges,
    leafSourceChecked,
  });
}

// Copies a hierarchy-shaped object, verifies the copy and returns it as a frozen, branded hierarchy that
// the selector accepts. The result shares no memory with `parts`, so it cannot be changed after the check.
export function adoptHierarchy(parts, options) {
  const src = readParts(parts);
  const p = Object.create(null);
  for (const k of COUNTS) p[k] = src[k];
  for (const [k] of FIELDS) p[k] = src[k].slice();
  p.leafSourceTriangle = src.leafSourceTriangle === null ? null : src.leafSourceTriangle.slice();
  p.maxClusterTriangles = src.maxClusterTriangles;
  p.formatVersion = FORMAT_VERSION;
  p.options = Object.freeze({ maxClusterTriangles: src.maxClusterTriangles });
  const stats = verifyHierarchyOrThrow(p, options);
  let aabb = null;
  {
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    const pos = p.positions;
    for (let k = 0; k < pos.length; k += 3) {
      if (pos[k] < minX) minX = pos[k]; if (pos[k] > maxX) maxX = pos[k];
      if (pos[k + 1] < minY) minY = pos[k + 1]; if (pos[k + 1] > maxY) maxY = pos[k + 1];
      if (pos[k + 2] < minZ) minZ = pos[k + 2]; if (pos[k + 2] > maxZ) maxZ = pos[k + 2];
    }
    aabb = Object.freeze([minX, minY, minZ, maxX, maxY, maxZ]);
  }
  const h = Object.freeze({
    formatVersion: FORMAT_VERSION,
    options: Object.freeze({ maxClusterTriangles: p.maxClusterTriangles }),
    vertexCount: p.vertexCount,
    positions: p.positions,
    sourceTriangleCount: p.sourceTriangleCount,
    leafSourceTriangle: p.leafSourceTriangle,
    clusterCount: p.clusterCount,
    groupCount: p.groupCount,
    leafClusterCount: p.leafClusterCount,
    levelCount: p.levelCount,
    indices: p.indices,
    clusterIndexOffset: p.clusterIndexOffset,
    clusterSelfGroup: p.clusterSelfGroup,
    clusterParentGroup: p.clusterParentGroup,
    clusterLevel: p.clusterLevel,
    clusterVertexCount: p.clusterVertexCount,
    clusterBounds: p.clusterBounds,
    groupError: p.groupError,
    groupStepError: p.groupStepError,
    groupSphere: p.groupSphere,
    groupChildOffset: p.groupChildOffset,
    groupChildren: p.groupChildren,
    groupOutFirst: p.groupOutFirst,
    groupOutCount: p.groupOutCount,
    rootClusters: p.rootClusters,
    aabb,
    stats: Object.freeze({ ...stats, adopted: true }),
  });
  return brandHierarchy(h);
}
