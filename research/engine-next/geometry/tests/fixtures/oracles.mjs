// Reference implementations for the self tests. Written separately from src/ on purpose: plain arrays,
// Maps with string keys and brute force instead of the library's typed, incremental code. They are still
// by the same author, so agreement here is a self check, not independent verification.

export const sameArray = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

export function clusterTriangles(h, clusterIds) {
  const out = [];
  for (const c of clusterIds) for (let i = h.clusterIndexOffset[c]; i < h.clusterIndexOffset[c + 1]; i += 3) out.push([h.indices[i], h.indices[i + 1], h.indices[i + 2]]);
  return out;
}

export function meshTriangles(mesh) {
  const out = [];
  for (let i = 0; i < mesh.indices.length; i += 3) out.push([mesh.indices[i], mesh.indices[i + 1], mesh.indices[i + 2]]);
  return out;
}

// Edge topology of a triangle list.
export function topology(tris) {
  const directed = new Map();
  const vertices = new Set();
  let duplicateDirected = 0;
  for (const [a, b, c] of tris) {
    vertices.add(a); vertices.add(b); vertices.add(c);
    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      const k = `${u}>${v}`;
      const n = (directed.get(k) || 0) + 1;
      directed.set(k, n);
      if (n > 1) duplicateDirected++;
    }
  }
  const open = [];
  const undirected = new Set();
  for (const k of directed.keys()) {
    const [u, v] = k.split('>').map(Number);
    undirected.add(u < v ? `${u}-${v}` : `${v}-${u}`);
    if (!directed.has(`${v}>${u}`)) open.push([u, v]);
  }
  // loops of open edges (connected components of the open-edge graph)
  const adj = new Map();
  for (const [u, v] of open) {
    if (!adj.has(u)) adj.set(u, []);
    if (!adj.has(v)) adj.set(v, []);
    adj.get(u).push(v); adj.get(v).push(u);
  }
  const seen = new Set();
  let loops = 0;
  for (const start of adj.keys()) {
    if (seen.has(start)) continue;
    loops++;
    const stack = [start];
    seen.add(start);
    while (stack.length) for (const n of adj.get(stack.pop())) if (!seen.has(n)) { seen.add(n); stack.push(n); }
  }
  return { triangles: tris.length, vertices: vertices.size, edges: undirected.size, duplicateDirected, open, loops, euler: vertices.size - undirected.size + tris.length };
}

export function borderVertexSet(tris) {
  const s = new Set();
  for (const [u, v] of topology(tris).open) { s.add(u); s.add(v); }
  return s;
}

// A random valid cut: groups are visited coarsest first and may be refined only when every group that
// consumes one of their output clusters is refined. Returns { refined: Set, clusters: number[] }.
export function randomCut(h, rng, probability) {
  const refined = new Set();
  for (let g = h.groupCount - 1; g >= 0; g--) {
    let allowed = true;
    for (let c = h.groupOutFirst[g]; c < h.groupOutFirst[g] + h.groupOutCount[g]; c++) {
      const p = h.clusterParentGroup[c];
      if (p >= 0 && !refined.has(p)) allowed = false;
    }
    if (allowed && rng.float() < probability) refined.add(g);
  }
  return { refined, clusters: cutOf(h, refined) };
}

export function cutOf(h, refined) {
  const clusters = [];
  for (let c = 0; c < h.clusterCount; c++) {
    const s = h.clusterSelfGroup[c], p = h.clusterParentGroup[c];
    if ((s < 0 || !refined.has(s)) && (p < 0 || refined.has(p))) clusters.push(c);
  }
  return clusters;
}

// Selection from its definition, as a fixpoint over sets (no traversal, no memo).
// view: the public view handle (position, near, projScale). residency: array-like of flags or null.
export function referenceSelect(h, view, tau, residency) {
  const [ex, ey, ez] = view.position;
  const raw = [];
  const projected = [];
  for (let g = 0; g < h.groupCount; g++) {
    const dx = h.groupSphere[g * 4] - ex, dy = h.groupSphere[g * 4 + 1] - ey, dz = h.groupSphere[g * 4 + 2] - ez;
    let d = Math.sqrt(dx * dx + dy * dy + dz * dz) - h.groupSphere[g * 4 + 3];
    if (d < view.near) d = view.near;
    projected.push((h.groupError[g] * view.projScale) / d);
    raw.push(projected[g] > tau);
  }
  const consumers = (g) => {
    const s = new Set();
    for (let c = h.groupOutFirst[g]; c < h.groupOutFirst[g] + h.groupOutCount[g]; c++) if (h.clusterParentGroup[c] >= 0) s.add(h.clusterParentGroup[c]);
    return [...s];
  };
  const resident = (g) => residency === null || residency === undefined || residency[g] !== 0;
  const refined = new Set();
  for (let g = 0; g < h.groupCount; g++) if (raw[g] && resident(g)) refined.add(g);
  for (let changed = true; changed; ) {
    changed = false;
    for (const g of [...refined]) if (!consumers(g).every((q) => refined.has(q))) { refined.delete(g); changed = true; }
  }
  const wanted = [];
  for (let g = 0; g < h.groupCount; g++) if (raw[g] && !resident(g) && consumers(g).every((q) => refined.has(q))) wanted.push(g);
  return { refined: [...refined].sort((a, b) => a - b), clusters: cutOf(h, refined), wanted, projected, raw };
}

// The purely local rule (no closure): draw a cluster when its own group is not "raw" and its consumer is.
// Equal to the closure rule whenever the projected error is monotone along the DAG and everything is resident.
export function localRuleCut(h, raw) {
  const clusters = [];
  for (let c = 0; c < h.clusterCount; c++) {
    const s = h.clusterSelfGroup[c], p = h.clusterParentGroup[c];
    if ((s < 0 || !raw[s]) && (p < 0 || raw[p])) clusters.push(c);
  }
  return clusters;
}

// Distance from a point to a triangle: the foot of the perpendicular when it falls inside the triangle,
// otherwise the nearest of the three edges. Written as "plane, then three segments" on purpose, so that it
// shares no case analysis with the region classification in src/simplify.mjs.
function segmentDistanceSq(px, py, pz, ax, ay, az, bx, by, bz) {
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  const l2 = dx * dx + dy * dy + dz * dz;
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy + (pz - az) * dz) / l2 : 0;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const qx = px - (ax + dx * t), qy = py - (ay + dy * t), qz = pz - (az + dz * t);
  return qx * qx + qy * qy + qz * qz;
}
export function pointTriangleDistanceSqRef(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz) {
  let best = Math.min(segmentDistanceSq(px, py, pz, ax, ay, az, bx, by, bz), segmentDistanceSq(px, py, pz, bx, by, bz, cx, cy, cz), segmentDistanceSq(px, py, pz, cx, cy, cz, ax, ay, az));
  const ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az;
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  const n2 = nx * nx + ny * ny + nz * nz;
  if (n2 > 0) {
    const t = ((px - ax) * nx + (py - ay) * ny + (pz - az) * nz) / n2;
    const qx = px - nx * t, qy = py - ny * t, qz = pz - nz * t; // foot of the perpendicular on the plane
    // q is inside when it lies on the inner side of all three edges: ((b-a) x (q-a)) . n >= 0, and so on
    const side = (x0, y0, z0, x1, y1, z1) => {
      const ex = x1 - x0, ey = y1 - y0, ez = z1 - z0, wx = qx - x0, wy = qy - y0, wz = qz - z0;
      return (ey * wz - ez * wy) * nx + (ez * wx - ex * wz) * ny + (ex * wy - ey * wx) * nz;
    };
    if (side(ax, ay, az, bx, by, bz) >= 0 && side(bx, by, bz, cx, cy, cz) >= 0 && side(cx, cy, cz, ax, ay, az) >= 0) best = Math.min(best, t * t * n2);
  }
  return best;
}
export function pointTriangleDistance(p, a, b, c) {
  return Math.sqrt(pointTriangleDistanceSqRef(p[0], p[1], p[2], a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]));
}

export const vertexOf = (positions, v) => [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]];

// Brute-force distance from a point to a triangle soup.
export function pointSurfaceDistance(p, positions, tris) {
  let best = Infinity;
  for (const [a, b, c] of tris) {
    const d = pointTriangleDistance(p, vertexOf(positions, a), vertexOf(positions, b), vertexOf(positions, c));
    if (d < best) best = d;
  }
  return best;
}

// Triangles whose XZ projection strictly contains the point (x, z): `covering` counts them all,
// `signed` counts upward-facing ones as +1 and downward-facing ones as -1 (the degree of the projection).
// A surface that covers the ground exactly once has signed === 1; covering > 1 with signed === 1 is a fold.
export function coverageXZ(positions, tris, x, z) {
  let covering = 0, signed = 0;
  for (const [a, b, c] of tris) {
    const ax = positions[a * 3] - x, az = positions[a * 3 + 2] - z;
    const bx = positions[b * 3] - x, bz = positions[b * 3 + 2] - z;
    const cx = positions[c * 3] - x, cz = positions[c * 3 + 2] - z;
    const e0 = az * bx - ax * bz, e1 = bz * cx - bx * cz, e2 = cz * ax - cx * az;
    if (e0 > 0 && e1 > 0 && e2 > 0) { covering++; signed++; } else if (e0 < 0 && e1 < 0 && e2 < 0) { covering++; signed--; }
  }
  return { covering, signed };
}

// How many triangles the ray from the origin along d passes through (strictly inside).
export function originRayCrossings(positions, tris, d) {
  const det = (u, v, w) => u[0] * (v[1] * w[2] - v[2] * w[1]) - u[1] * (v[0] * w[2] - v[2] * w[0]) + u[2] * (v[0] * w[1] - v[1] * w[0]);
  let count = 0;
  for (const [ia, ib, ic] of tris) {
    const a = vertexOf(positions, ia), b = vertexOf(positions, ib), c = vertexOf(positions, ic);
    const s0 = det(d, b, c), s1 = det(a, d, c), s2 = det(a, b, d);
    if ((s0 > 0 && s1 > 0 && s2 > 0) || (s0 < 0 && s1 < 0 && s2 < 0)) {
      // the plane of the triangle must be in front of the origin along d
      const n = [(b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]), (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]), (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])];
      const t = (n[0] * a[0] + n[1] * a[1] + n[2] * a[2]) / (n[0] * d[0] + n[1] * d[1] + n[2] * d[2]);
      if (t > 0) count++;
    }
  }
  return count;
}

// A deliberately simple model of the streaming cache: arrays and linear scans.
export class ModelCache {
  constructor(table, budget) {
    this.t = table; this.budget = budget; this.root = table.rootPage;
    this.order = [this.root]; // most recently used first
    this.lastUsed = new Map([[this.root, 0]]);
    this.frame = 0; this.requests = new Map();
    this.counters = { hits: 0, misses: 0, loads: 1, evictions: 0, deniedOverBudget: 0, rejectedRequests: 0 };
  }
  parents(p) { return Array.from(this.t.parents.subarray(this.t.parentOffset[p], this.t.parentOffset[p + 1])); }
  isResident(p) { return this.order.includes(p); }
  bytes() { return this.order.reduce((s, p) => s + this.t.pageBytes[p], 0); }
  touch(p) { this.order.splice(this.order.indexOf(p), 1); this.order.unshift(p); this.lastUsed.set(p, this.frame); }
  beginFrame() { this.frame++; this.requests = new Map(); this.touch(this.root); }
  reportUse(pages) {
    for (const p of pages) {
      if (!Number.isInteger(p) || p < 0 || p >= this.t.pageCount) { this.counters.rejectedRequests++; continue; }
      if (this.isResident(p)) { this.touch(p); this.counters.hits++; }
    }
  }
  request(p, priority) {
    if (!Number.isInteger(p) || p < 0 || p >= this.t.pageCount) { this.counters.rejectedRequests++; return 'REJECTED'; }
    if (typeof priority !== 'number' || !Number.isFinite(priority) || priority < 0) { this.counters.rejectedRequests++; return 'REJECTED'; }
    if (this.isResident(p)) return 'RESIDENT';
    if (!this.parents(p).every((q) => this.isResident(q))) { this.counters.rejectedRequests++; return 'REJECTED'; }
    if (this.t.pageBytes[p] > this.budget - this.t.pageBytes[this.root]) { this.counters.rejectedRequests++; return 'REJECTED'; }
    if (this.requests.has(p)) { this.requests.set(p, Math.max(this.requests.get(p), priority)); return 'QUEUED'; }
    this.requests.set(p, priority);
    this.counters.misses++;
    return 'QUEUED';
  }
  endFrame() {
    const list = [...this.requests.entries()].sort((a, b) => (b[1] - a[1]) || (a[0] - b[0])).map((e) => e[0]);
    for (const p of list) {
      if (this.isResident(p)) continue;
      if (!this.parents(p).every((q) => this.isResident(q))) { this.counters.deniedOverBudget++; continue; }
      // plan on a copy, commit only when the page fits
      const order = this.order.slice();
      let bytes = this.bytes();
      const victims = [];
      let possible = true;
      while (bytes + this.t.pageBytes[p] > this.budget) {
        let victim = -1;
        for (let i = order.length - 1; i >= 0; i--) {
          const q = order[i];
          if (q === this.root || this.lastUsed.get(q) >= this.frame) continue;
          if (order.some((r) => r !== q && this.parents(r).includes(q))) continue;
          if (this.parents(p).includes(q)) continue;
          victim = q;
          break;
        }
        if (victim < 0) { possible = false; break; }
        order.splice(order.indexOf(victim), 1);
        victims.push(victim);
        bytes -= this.t.pageBytes[victim];
      }
      if (!possible) { this.counters.deniedOverBudget++; continue; }
      this.order = order;
      this.counters.evictions += victims.length;
      this.order.unshift(p);
      this.lastUsed.set(p, this.frame);
      this.counters.loads++;
    }
  }
  residentSet() { return [...this.order].sort((a, b) => a - b); }
}
