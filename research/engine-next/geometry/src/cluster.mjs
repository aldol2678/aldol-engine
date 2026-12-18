// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — cluster building blocks:
// balanced spatial split into clusters of at most N triangles, bounding sphere / box, normal cone,
// and the boundary edges of a cluster. Everything is deterministic: ties are broken by item id.
import { ErrorCode, fail } from './errors.mjs';
import { BOUND_EPS_REL, EDGE_KEY_SHIFT } from './limits.mjs';

// ---- balanced k-d split ----------------------------------------------------------------------------
// Permutes order[lo, hi) and calls emit(lo, hi) for consecutive leaves of at most maxLeaf items,
// left to right. keys are the item centroids (cx, cy, cz indexed by item id). A range of n items is cut
// into ceil(n / maxLeaf) leaves of nearly equal size: the smallest possible number of leaves.
export function kdSplit(order, lo, hi, cx, cy, cz, maxLeaf, emit) {
  const n = hi - lo;
  if (n <= maxLeaf) {
    if (n > 0) emit(lo, hi);
    return;
  }
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = lo; i < hi; i++) {
    const id = order[i];
    const x = cx[id], y = cy[id], z = cz[id];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const ex = maxX - minX, ey = maxY - minY, ez = maxZ - minZ;
  const c = ex >= ey && ex >= ez ? cx : ey >= ez ? cy : cz;
  const leaves = Math.ceil(n / maxLeaf);
  const leftLeaves = leaves >> 1;
  const mid = lo + Math.round((n * leftLeaves) / leaves);
  selectNth(order, lo, hi, mid, c);
  kdSplit(order, lo, mid, cx, cy, cz, maxLeaf, emit);
  kdSplit(order, mid, hi, cx, cy, cz, maxLeaf, emit);
}

// Rearranges order[lo, hi) so that every item in [lo, k) sorts before every item in [k, hi)
// under the total order (key, id). Deterministic median-of-three quickselect.
function selectNth(order, lo, hi, k, c) {
  let l = lo, r = hi - 1;
  while (l < r) {
    if (r - l === 1) {
      // two items: the median-of-three below needs three distinct slots
      const a = order[l], d = order[r];
      if (c[d] < c[a] || (c[d] === c[a] && d < a)) { order[l] = d; order[r] = a; }
      return;
    }
    const m = (l + r) >>> 1;
    // median of three (by key then id) moved to position m
    let a = order[l], b = order[m], d = order[r];
    if (c[b] < c[a] || (c[b] === c[a] && b < a)) { const t = a; a = b; b = t; }
    if (c[d] < c[b] || (c[d] === c[b] && d < b)) { const t = b; b = d; d = t; if (c[b] < c[a] || (c[b] === c[a] && b < a)) { const t2 = a; a = b; b = t2; } }
    order[l] = a; order[m] = b; order[r] = d;
    const pk = c[b], pid = b;
    let i = l, j = r;
    while (i <= j) {
      for (;;) { const id = order[i]; const v = c[id]; if (v < pk || (v === pk && id < pid)) i++; else break; }
      for (;;) { const id = order[j]; const v = c[id]; if (v > pk || (v === pk && id > pid)) j--; else break; }
      if (i <= j) { const t = order[i]; order[i] = order[j]; order[j] = t; i++; j--; }
    }
    if (k <= j) r = j;
    else if (k >= i) l = i;
    else return;
  }
}

// ---- bounds ----------------------------------------------------------------------------------------
// out[0..3] sphere (cx, cy, cz, r), out[4..9] aabb (min xyz, max xyz), out[10..13] normal cone (axis xyz, cutoff).
// The sphere contains every corner vertex; cutoff = sin of the cone half angle (2 = cone not usable).
// A triangle set is entirely back-facing for an eye at E when
//   dot(center - E, axis) >= cutoff * |center - E| + radius            (see docs/DESIGN.md §5)
export const CONE_DISABLED = 2;
export function computeClusterBounds(positions, indices, start, end, out) {
  if (end <= start) fail(ErrorCode.INTERNAL, 'BOUNDS_EMPTY', 'cannot bound an empty cluster');
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = start; i < end; i++) {
    const v = indices[i] * 3;
    const x = positions[v], y = positions[v + 1], z = positions[v + 2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  // candidate A: box centre
  let cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
  let r2 = 0;
  for (let i = start; i < end; i++) {
    const v = indices[i] * 3;
    const dx = positions[v] - cx, dy = positions[v + 1] - cy, dz = positions[v + 2] - cz;
    const d = dx * dx + dy * dy + dz * dz;
    if (d > r2) r2 = d;
  }
  // candidate B: Ritter's sphere from two far-apart points, grown over every point
  {
    const v0 = indices[start] * 3;
    let ax = positions[v0], ay = positions[v0 + 1], az = positions[v0 + 2];
    let far = farthest(positions, indices, start, end, ax, ay, az);
    ax = positions[far]; ay = positions[far + 1]; az = positions[far + 2];
    far = farthest(positions, indices, start, end, ax, ay, az);
    const bx = positions[far], by = positions[far + 1], bz = positions[far + 2];
    let sx = (ax + bx) / 2, sy = (ay + by) / 2, sz = (az + bz) / 2;
    let sr = Math.sqrt((ax - bx) * (ax - bx) + (ay - by) * (ay - by) + (az - bz) * (az - bz)) / 2;
    for (let i = start; i < end; i++) {
      const v = indices[i] * 3;
      const dx = positions[v] - sx, dy = positions[v + 1] - sy, dz = positions[v + 2] - sz;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d > sr) {
        const nr = (sr + d) / 2;
        const k = (nr - sr) / d;
        sx += dx * k; sy += dy * k; sz += dz * k;
        sr = nr;
      }
    }
    // exact radius for the chosen centre
    let s2 = 0;
    for (let i = start; i < end; i++) {
      const v = indices[i] * 3;
      const dx = positions[v] - sx, dy = positions[v + 1] - sy, dz = positions[v + 2] - sz;
      const d = dx * dx + dy * dy + dz * dz;
      if (d > s2) s2 = d;
    }
    if (s2 < r2) { cx = sx; cy = sy; cz = sz; r2 = s2; }
  }
  const scale = Math.max(Math.abs(minX), Math.abs(maxX), Math.abs(minY), Math.abs(maxY), Math.abs(minZ), Math.abs(maxZ), 1);
  const pad = scale * BOUND_EPS_REL;
  out[0] = cx; out[1] = cy; out[2] = cz;
  out[3] = Math.sqrt(r2) * (1 + BOUND_EPS_REL) + pad;
  out[4] = minX - pad; out[5] = minY - pad; out[6] = minZ - pad;
  out[7] = maxX + pad; out[8] = maxY + pad; out[9] = maxZ + pad;

  // normal cone
  let sx = 0, sy = 0, sz = 0;
  for (let i = start; i < end; i += 3) {
    const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
    const e1x = positions[b] - positions[a], e1y = positions[b + 1] - positions[a + 1], e1z = positions[b + 2] - positions[a + 2];
    const e2x = positions[c] - positions[a], e2y = positions[c + 1] - positions[a + 1], e2z = positions[c + 2] - positions[a + 2];
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (l > 0) { sx += nx / l; sy += ny / l; sz += nz / l; }
  }
  const sl = Math.sqrt(sx * sx + sy * sy + sz * sz);
  let cutoff = CONE_DISABLED;
  let axx = 0, axy = 0, axz = 1;
  if (sl > 1e-12) {
    axx = sx / sl; axy = sy / sl; axz = sz / sl;
    let mindp = 1;
    for (let i = start; i < end; i += 3) {
      const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
      const e1x = positions[b] - positions[a], e1y = positions[b + 1] - positions[a + 1], e1z = positions[b + 2] - positions[a + 2];
      const e2x = positions[c] - positions[a], e2y = positions[c + 1] - positions[a + 1], e2z = positions[c + 2] - positions[a + 2];
      const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
      const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
      const dp = l > 0 ? (nx * axx + ny * axy + nz * axz) / l : -1;
      if (dp < mindp) mindp = dp;
    }
    // Keep a margin so that rounding can never make the stored cone narrower than the true one.
    const m = mindp - 1e-6;
    if (m > 0.1) cutoff = Math.sqrt(1 - m * m);
  }
  out[10] = axx; out[11] = axy; out[12] = axz; out[13] = cutoff;
}

function farthest(positions, indices, start, end, x, y, z) {
  let best = -1, bestV = indices[start] * 3;
  for (let i = start; i < end; i++) {
    const v = indices[i] * 3;
    const dx = positions[v] - x, dy = positions[v + 1] - y, dz = positions[v + 2] - z;
    const d = dx * dx + dy * dy + dz * dz;
    if (d > best) { best = d; bestV = v; }
  }
  return bestV;
}

// Smallest-effort sphere that contains a set of spheres. spheres: Float64Array, ids index it by 4.
// Centre = centre of the box around all spheres; radius = max(|c - ci| + ri), padded outward.
export function encloseSpheres(count, getSphere, out, outOffset) {
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const s = [0, 0, 0, 0];
  for (let i = 0; i < count; i++) {
    getSphere(i, s);
    if (s[0] - s[3] < minX) minX = s[0] - s[3]; if (s[0] + s[3] > maxX) maxX = s[0] + s[3];
    if (s[1] - s[3] < minY) minY = s[1] - s[3]; if (s[1] + s[3] > maxY) maxY = s[1] + s[3];
    if (s[2] - s[3] < minZ) minZ = s[2] - s[3]; if (s[2] + s[3] > maxZ) maxZ = s[2] + s[3];
  }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
  let r = 0;
  for (let i = 0; i < count; i++) {
    getSphere(i, s);
    const dx = s[0] - cx, dy = s[1] - cy, dz = s[2] - cz;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz) + s[3];
    if (d > r) r = d;
  }
  const scale = Math.max(Math.abs(minX), Math.abs(maxX), Math.abs(minY), Math.abs(maxY), Math.abs(minZ), Math.abs(maxZ), 1);
  out[outOffset] = cx; out[outOffset + 1] = cy; out[outOffset + 2] = cz;
  out[outOffset + 3] = r * (1 + BOUND_EPS_REL) + scale * BOUND_EPS_REL;
}

// ---- boundary edges of one cluster --------------------------------------------------------------------
// An edge used by exactly one triangle of the cluster is a boundary edge of that cluster.
// Edges are reported in order of first appearance. An edge used more than twice is an internal error
// (the input mesh validation guarantees it cannot happen).
export class ClusterEdgeScratch {
  constructor(maxTriangles) {
    let cap = 64;
    while (cap < maxTriangles * 3 * 2) cap *= 2;
    this.cap = cap;
    this.mask = cap - 1;
    this.keys = new Float64Array(cap).fill(-1);
    this.count = new Uint8Array(cap);
    this.slots = new Int32Array(maxTriangles * 3);
    this.lo = new Uint32Array(maxTriangles * 3);
    this.hi = new Uint32Array(maxTriangles * 3);
  }

  // Fills this.lo / this.hi with the boundary edges of indices[start, end) and returns how many there are.
  boundaryEdges(indices, start, end) {
    const { keys, count, slots, mask } = this;
    let used = 0;
    for (let i = start; i < end; i += 3) {
      for (let e = 0; e < 3; e++) {
        const a = indices[i + e], b = indices[i + (e + 1) % 3];
        const l = a < b ? a : b, h = a < b ? b : a;
        const key = l * EDGE_KEY_SHIFT + h;
        let s = (Math.imul(l, 0x9e3779b1) ^ Math.imul(h, 0x85ebca6b)) & mask;
        for (;;) {
          const k = keys[s];
          if (k === key) { count[s]++; break; }
          if (k === -1) { keys[s] = key; count[s] = 1; slots[used++] = s; break; }
          s = (s + 1) & mask;
        }
      }
    }
    let n = 0;
    for (let i = 0; i < used; i++) {
      const s = slots[i];
      const c = count[s];
      const key = keys[s];
      keys[s] = -1;
      if (c === 1) {
        const l = Math.floor(key / EDGE_KEY_SHIFT);
        this.lo[n] = l;
        this.hi[n] = key - l * EDGE_KEY_SHIFT;
        n++;
      } else if (c !== 2) {
        for (let j = i + 1; j < used; j++) keys[slots[j]] = -1;
        fail(ErrorCode.INTERNAL, 'CLUSTER_NON_MANIFOLD', 'an edge is used more than twice inside one cluster');
      }
    }
    return n;
  }
}
