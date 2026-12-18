// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — simplification of one cluster group.
// Half-edge collapses only (u -> v moves u onto the existing vertex v): no new vertex is ever created,
// so every LOD indexes the original vertex buffer and boundaries can be compared by vertex id.
//
// Vertex classes:  0 free      may collapse onto any neighbour
//                  1 border    lies on a true mesh border; may only slide along a border edge
//                  2 locked    is also used by a triangle outside the group; never moves
// A collapse u -> v is performed only if
//   - u is not locked (so every triangle that changes lies inside the group),
//   - it keeps the surface a manifold (link condition, no duplicate face),
//   - it leaves at least one triangle of u alive (no component or ear disappears),
//   - it creates no edge between two locked vertices (such an edge could already exist outside the group),
//   - it creates no flipped or degenerate triangle.
// Locked vertices and the group-boundary edges between them therefore survive unchanged, which is the
// crack-prevention rule of the hierarchy (docs/DESIGN.md §4).
import { ErrorCode, fail } from './errors.mjs';

const BORDER_WEIGHT = 10; // weight of the border-preserving constraint planes
const SHAPE_WEIGHT = 1e-4; // tiny edge-length term: orders collapses on flat regions, keeps triangles compact
const FLIP_COS = 0.5; // a collapse may not turn a triangle's normal more than 60 degrees from its current or loaded normal
const MIN_AREA_REL_SQ = 1e-8; // area^2 > this * (longest edge)^4 for every triangle a collapse creates

export class GroupSimplifier {
  constructor(maxTriangles) {
    const mc = maxTriangles * 3;
    this.maxTriangles = maxTriangles;
    this.tv = new Uint32Array(mc); // local vertex id of each corner
    this.tAlive = new Uint8Array(maxTriangles);
    this.tn = new Float64Array(maxTriangles * 4); // current unit normal and plane offset of each triangle
    this.tr = new Float64Array(maxTriangles * 3); // reference unit normal: the triangle as it was loaded
    this.cNext = new Int32Array(mc); // next corner around the same vertex
    this.vHead = new Int32Array(mc);
    this.px = new Float64Array(mc);
    this.py = new Float64Array(mc);
    this.pz = new Float64Array(mc);
    this.vLock = new Uint8Array(mc);
    this.vAlive = new Uint8Array(mc);
    this.vVer = new Uint32Array(mc);
    this.vTo = new Int32Array(mc); // the vertex a removed vertex was moved onto
    this.Q = new Float64Array(mc * 10);
    this.markA = new Uint32Array(mc);
    this.markB = new Uint32Array(mc);
    this.cntA = new Uint8Array(mc);
    this.stampA = 0;
    this.stampB = 0;
    this.nb = new Int32Array(mc);
    this.nbCount = 0;
    this.affectedBuf = new Int32Array(64);
    this.candCost = new Float64Array(1024);
    this.candV = new Int32Array(1024);
    this.hCap = 4096;
    this.hCost = new Float64Array(this.hCap);
    this.hU = new Int32Array(this.hCap);
    this.hV = new Int32Array(this.hCap);
    this.hVer = new Uint32Array(this.hCap);
    this.hSize = 0;
    this.nVert = 0;
    this.nTri = 0;
    this.aliveTriangles = 0;
    this.stepError = 0;
    this.collapses = 0;
  }

  // The caller has filled tv[0 .. 3*nTri), px/py/pz[0 .. nVert) and vLock[0 .. nVert) with 0 or 2.
  load(nVert, nTri) {
    if (nTri > this.maxTriangles) fail(ErrorCode.INTERNAL, 'SIMPLIFY_CAPACITY', 'group is larger than the simplifier capacity');
    this.nVert = nVert;
    this.nTri = nTri;
    this.aliveTriangles = nTri;
    this.stepError = 0;
    this.collapses = 0;
    this.hSize = 0;
    if (this.stampA > 0xfffffff0 || this.stampB > 0xfffffff0) {
      this.markA.fill(0); this.markB.fill(0); this.stampA = 0; this.stampB = 0;
    }
    const { tv, tAlive, cNext, vHead, vAlive, vVer, Q, px, py, pz, tn, tr } = this;
    for (let v = 0; v < nVert; v++) { vHead[v] = -1; vAlive[v] = 1; vVer[v] = 0; }
    Q.fill(0, 0, nVert * 10);
    for (let f = 0; f < nTri; f++) tAlive[f] = 1;
    for (let c = nTri * 3 - 1; c >= 0; c--) { const v = tv[c]; cNext[c] = vHead[v]; vHead[v] = c; }
    // planes and area-weighted quadrics
    for (let f = 0; f < nTri; f++) {
      const a = tv[f * 3], b = tv[f * 3 + 1], c = tv[f * 3 + 2];
      const e1x = px[b] - px[a], e1y = py[b] - py[a], e1z = pz[b] - pz[a];
      const e2x = px[c] - px[a], e2y = py[c] - py[a], e2z = pz[c] - pz[a];
      let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
      const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (!(l > 0)) fail(ErrorCode.INTERNAL, 'SIMPLIFY_DEGENERATE_INPUT', 'group contains a zero-area triangle');
      nx /= l; ny /= l; nz /= l;
      const d = -(nx * px[a] + ny * py[a] + nz * pz[a]);
      tn[f * 4] = nx; tn[f * 4 + 1] = ny; tn[f * 4 + 2] = nz; tn[f * 4 + 3] = d;
      tr[f * 3] = nx; tr[f * 3 + 1] = ny; tr[f * 3 + 2] = nz;
      const w = l * 0.5;
      this.#addPlane(a, nx, ny, nz, d, w);
      this.#addPlane(b, nx, ny, nz, d, w);
      this.#addPlane(c, nx, ny, nz, d, w);
    }
    // true border edges: used once inside the group with at least one endpoint not locked.
    // (An edge shared with an outside cluster has both endpoints locked by the caller.)
    const { vLock, nb, cntA } = this;
    for (let u = 0; u < nVert; u++) {
      this.#neighbors(u);
      for (let i = 0; i < this.nbCount; i++) {
        const w = nb[i];
        if (cntA[w] > 2) fail(ErrorCode.INTERNAL, 'SIMPLIFY_NON_MANIFOLD', 'an edge is used more than twice inside one group');
        if (cntA[w] !== 1) continue;
        if (vLock[u] === 2 && vLock[w] === 2) continue;
        if (vLock[u] === 0) vLock[u] = 1;
        // constraint plane through the border edge, perpendicular to its only triangle
        const f = this.#triangleWith(u, w);
        const ex = px[w] - px[u], ey = py[w] - py[u], ez = pz[w] - pz[u];
        const fx = tn[f * 4], fy = tn[f * 4 + 1], fz = tn[f * 4 + 2];
        let cx = ey * fz - ez * fy, cy = ez * fx - ex * fz, cz = ex * fy - ey * fx;
        const cl = Math.sqrt(cx * cx + cy * cy + cz * cz);
        if (cl > 0) {
          cx /= cl; cy /= cl; cz /= cl;
          this.#addPlane(u, cx, cy, cz, -(cx * px[u] + cy * py[u] + cz * pz[u]), BORDER_WEIGHT * (ex * ex + ey * ey + ez * ez));
        }
      }
    }
    for (let u = 0; u < nVert; u++) if (vLock[u] !== 2) this.#pushBest(u);
  }

  // Collapses until at most `target` triangles remain or nothing valid is left. Returns the triangle count.
  run(target) {
    const { vAlive, vVer } = this;
    while (this.aliveTriangles > target && this.hSize > 0) {
      const u = this.hU[0], v = this.hV[0], ver = this.hVer[0];
      this.#heapPop();
      if (!vAlive[u] || vVer[u] !== ver) continue; // stale entry
      if (!vAlive[v] || !this.#canCollapse(u, v)) { this.#pushBest(u); continue; }
      this.#collapse(u, v);
    }
    return this.aliveTriangles;
  }

  // Writes the surviving triangles (local vertex ids) to out and returns the triangle count.
  extract(out) {
    const { tv, tAlive, nTri } = this;
    let n = 0;
    for (let f = 0; f < nTri; f++) {
      if (!tAlive[f]) continue;
      out[n * 3] = tv[f * 3]; out[n * 3 + 1] = tv[f * 3 + 1]; out[n * 3 + 2] = tv[f * 3 + 2];
      n++;
    }
    return n;
  }

  // Error of this simplification step, measured after run(): the largest distance from a removed input
  // vertex to the simplified surface. The surface is searched by walking outward from the vertex that the
  // removed one was merged into, so the result can only be too large, never smaller than the true distance.
  // Sets and returns stepError. (An estimate of the surface deviation, not a proven bound: DESIGN.md §4.3.)
  measureError() {
    const { vAlive, vTo, nVert } = this;
    let worst = 0;
    for (let u = 0; u < nVert; u++) {
      if (vAlive[u]) continue;
      let r = vTo[u];
      while (!vAlive[r]) r = vTo[r];
      for (let x = u; !vAlive[x];) { const t = vTo[x]; vTo[x] = r; x = t; }
      const d2 = this.#distanceNear(u, r);
      if (d2 > worst) worst = d2;
    }
    this.stepError = Math.sqrt(worst);
    return this.stepError;
  }

  // Squared distance from vertex u to the surface, by greedy descent over triangle stars starting at r.
  #distanceNear(u, r) {
    const { tv, tAlive, cNext, vHead, markA, px, py, pz } = this;
    const stamp = ++this.stampA;
    const x = px[u], y = py[u], z = pz[u];
    let best = Infinity, b0 = r, b1 = -1, b2 = -1;
    for (;;) {
      const before = best;
      const s0 = b0, s1 = b1, s2 = b2;
      for (let k = 0; k < 3; k++) {
        const w = k === 0 ? s0 : k === 1 ? s1 : s2;
        if (w < 0 || markA[w] === stamp) continue;
        markA[w] = stamp;
        for (let c = vHead[w]; c !== -1; c = cNext[c]) {
          const f = (c / 3) | 0;
          if (!tAlive[f]) continue;
          const a = tv[f * 3], b = tv[f * 3 + 1], d = tv[f * 3 + 2];
          const q = pointTriangleDistanceSq(x, y, z, px[a], py[a], pz[a], px[b], py[b], pz[b], px[d], py[d], pz[d]);
          if (q < best) { best = q; b0 = a; b1 = b; b2 = d; }
        }
      }
      if (!(best < before)) break;
    }
    return best;
  }

  #addPlane(v, nx, ny, nz, d, w) {
    const Q = this.Q, o = v * 10;
    Q[o] += w * nx * nx; Q[o + 1] += w * nx * ny; Q[o + 2] += w * nx * nz; Q[o + 3] += w * nx * d;
    Q[o + 4] += w * ny * ny; Q[o + 5] += w * ny * nz; Q[o + 6] += w * ny * d;
    Q[o + 7] += w * nz * nz; Q[o + 8] += w * nz * d; Q[o + 9] += w * d * d;
  }

  // Distinct neighbours of u into nb[0 .. nbCount); cntA[w] = number of triangles containing u and w.
  // Dead triangles are unlinked from u's corner list on the way.
  #neighbors(u) {
    const { tv, tAlive, cNext, vHead, markA, cntA, nb } = this;
    const stamp = ++this.stampA;
    let n = 0, prev = -1, c = vHead[u];
    while (c !== -1) {
      const f = (c / 3) | 0, next = cNext[c];
      if (!tAlive[f]) { if (prev === -1) vHead[u] = next; else cNext[prev] = next; c = next; continue; }
      const base = f * 3, k = c - base;
      const a = tv[base + (k + 1) % 3], b = tv[base + (k + 2) % 3];
      if (markA[a] !== stamp) { markA[a] = stamp; cntA[a] = 1; nb[n++] = a; } else cntA[a]++;
      if (markA[b] !== stamp) { markA[b] = stamp; cntA[b] = 1; nb[n++] = b; } else cntA[b]++;
      prev = c; c = next;
    }
    this.nbCount = n;
  }

  #triangleWith(u, w) {
    const { tv, tAlive, cNext, vHead } = this;
    for (let c = vHead[u]; c !== -1; c = cNext[c]) {
      const f = (c / 3) | 0;
      if (!tAlive[f]) continue;
      const base = f * 3;
      if (tv[base] === w || tv[base + 1] === w || tv[base + 2] === w) return f;
    }
    return fail(ErrorCode.INTERNAL, 'SIMPLIFY_NO_TRIANGLE', 'expected a triangle on an edge');
  }

  #cost(u, v) {
    const Q = this.Q, a = u * 10, b = v * 10;
    const x = this.px[v], y = this.py[v], z = this.pz[v];
    const q0 = Q[a] + Q[b], q1 = Q[a + 1] + Q[b + 1], q2 = Q[a + 2] + Q[b + 2], q3 = Q[a + 3] + Q[b + 3];
    const q4 = Q[a + 4] + Q[b + 4], q5 = Q[a + 5] + Q[b + 5], q6 = Q[a + 6] + Q[b + 6];
    const q7 = Q[a + 7] + Q[b + 7], q8 = Q[a + 8] + Q[b + 8], q9 = Q[a + 9] + Q[b + 9];
    const e = x * (q0 * x + 2 * (q1 * y + q2 * z + q3)) + y * (q4 * y + 2 * (q5 * z + q6)) + z * (q7 * z + 2 * q8) + q9;
    const dx = x - this.px[u], dy = y - this.py[u], dz = z - this.pz[u];
    const l2 = dx * dx + dy * dy + dz * dz;
    return (e > 0 ? e : 0) + SHAPE_WEIGHT * l2 * l2;
  }

  // Pushes the cheapest currently valid collapse of u, if there is one.
  #pushBest(u) {
    const { vLock, nb, cntA, candCost, candV } = this;
    if (vLock[u] === 2) return;
    this.#neighbors(u);
    const border = vLock[u] === 1;
    let n = 0;
    for (let i = 0; i < this.nbCount && n < candCost.length; i++) {
      const w = nb[i];
      if (border && cntA[w] !== 1) continue;
      candCost[n] = this.#cost(u, w);
      candV[n] = w;
      n++;
    }
    // ascending (cost, vertex id); the first valid one wins
    while (n > 0) {
      let best = 0;
      for (let i = 1; i < n; i++) {
        if (candCost[i] < candCost[best] || (candCost[i] === candCost[best] && candV[i] < candV[best])) best = i;
      }
      const w = candV[best], cost = candCost[best];
      if (this.#canCollapse(u, w)) { this.#heapPush(cost, u, w, this.vVer[u]); return; }
      n--;
      candCost[best] = candCost[n];
      candV[best] = candV[n];
    }
  }

  // Link condition, duplicate-face check, flip / degeneracy check for moving u onto v.
  #canCollapse(u, v) {
    const { tv, tAlive, cNext, vHead, vLock, px, py, pz, tn, tr, markA, markB } = this;
    if (vLock[u] === 2 || u === v) return false;
    // pass 1 over star(u): wings (third vertex of triangles holding u and v) and the neighbour marks
    const stamp = ++this.stampA;
    let wing0 = -1, wing1 = -1, shared = 0;
    for (let c = vHead[u]; c !== -1; c = cNext[c]) {
      const f = (c / 3) | 0;
      if (!tAlive[f]) continue;
      const base = f * 3, k = c - base;
      const a = tv[base + (k + 1) % 3], b = tv[base + (k + 2) % 3];
      markA[a] = stamp; markA[b] = stamp;
      if (a === v || b === v) {
        const w = a === v ? b : a;
        if (shared === 0) wing0 = w; else if (shared === 1) wing1 = w;
        shared++;
      }
    }
    if (shared < 1 || shared > 2) return false;
    if (vLock[u] === 1 && shared !== 1) return false; // a border vertex only slides along its border
    // flip / degeneracy, the (u, wing0, wing1) face, and no new edge between two locked vertices
    const vx = px[v], vy = py[v], vz = pz[v];
    const vLocked = vLock[v] === 2;
    let faceU = false, survivors = 0;
    for (let c = vHead[u]; c !== -1; c = cNext[c]) {
      const f = (c / 3) | 0;
      if (!tAlive[f]) continue;
      const base = f * 3, k = c - base;
      const a = tv[base + (k + 1) % 3], b = tv[base + (k + 2) % 3];
      if (a === v || b === v) continue;
      survivors++;
      if (vLocked && ((vLock[a] === 2 && a !== wing0 && a !== wing1) || (vLock[b] === 2 && b !== wing0 && b !== wing1))) return false;
      if (shared === 2 && ((a === wing0 && b === wing1) || (a === wing1 && b === wing0))) faceU = true;
      const e1x = px[a] - vx, e1y = py[a] - vy, e1z = pz[a] - vz;
      const e2x = px[b] - vx, e2y = py[b] - vy, e2z = pz[b] - vz;
      const e3x = e2x - e1x, e3y = e2y - e1y, e3z = e2z - e1z;
      const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
      const n2 = nx * nx + ny * ny + nz * nz;
      const l1 = e1x * e1x + e1y * e1y + e1z * e1z, l2 = e2x * e2x + e2y * e2y + e2z * e2z, l3 = e3x * e3x + e3y * e3y + e3z * e3z;
      const lm = l1 > l2 ? (l1 > l3 ? l1 : l3) : l2 > l3 ? l2 : l3;
      if (!(n2 > MIN_AREA_REL_SQ * lm * lm)) return false;
      // the new normal must stay close to the current one and to the one the triangle was loaded with,
      // so small turns cannot add up to a fold within one group
      const limit = FLIP_COS * Math.sqrt(n2);
      if (!(nx * tn[f * 4] + ny * tn[f * 4 + 1] + nz * tn[f * 4 + 2] > limit)) return false;
      if (!(nx * tr[f * 3] + ny * tr[f * 3 + 1] + nz * tr[f * 3 + 2] > limit)) return false;
    }
    if (survivors === 0) return false;
    // pass 2 over star(v): common neighbours must be exactly the wings; no duplicate face
    const stamp2 = ++this.stampB;
    let common = 0, faceV = false;
    for (let c = vHead[v]; c !== -1; c = cNext[c]) {
      const f = (c / 3) | 0;
      if (!tAlive[f]) continue;
      const base = f * 3, k = c - base;
      const a = tv[base + (k + 1) % 3], b = tv[base + (k + 2) % 3];
      if (a !== u && markB[a] !== stamp2) { markB[a] = stamp2; if (markA[a] === stamp) common++; }
      if (b !== u && markB[b] !== stamp2) { markB[b] = stamp2; if (markA[b] === stamp) common++; }
      if (shared === 2 && a !== u && b !== u && ((a === wing0 && b === wing1) || (a === wing1 && b === wing0))) faceV = true;
    }
    if (common !== shared) return false;
    if (faceU && faceV) return false;
    return true;
  }

  #collapse(u, v) {
    const { tv, tAlive, cNext, vHead, vAlive, vVer, vTo, px, py, pz, tn, Q } = this;
    // rewire u's corners onto v
    let c = vHead[u];
    while (c !== -1) {
      const next = cNext[c];
      const f = (c / 3) | 0, base = f * 3;
      if (!tAlive[f]) { c = next; continue; }
      if (tv[base] === v || tv[base + 1] === v || tv[base + 2] === v) {
        tAlive[f] = 0;
        this.aliveTriangles--;
      } else {
        tv[c] = v;
        cNext[c] = vHead[v];
        vHead[v] = c;
        const a = tv[base], b = tv[base + 1], d2 = tv[base + 2];
        const e1x = px[b] - px[a], e1y = py[b] - py[a], e1z = pz[b] - pz[a];
        const e2x = px[d2] - px[a], e2y = py[d2] - py[a], e2z = pz[d2] - pz[a];
        let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
        const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
        nx /= l; ny /= l; nz /= l;
        tn[f * 4] = nx; tn[f * 4 + 1] = ny; tn[f * 4 + 2] = nz; tn[f * 4 + 3] = -(nx * px[a] + ny * py[a] + nz * pz[a]);
      }
      c = next;
    }
    vTo[u] = v;
    vHead[u] = -1;
    vAlive[u] = 0;
    const qa = u * 10, qb = v * 10;
    for (let i = 0; i < 10; i++) Q[qb + i] += Q[qa + i];
    this.collapses++;
    // refresh v and everything around it
    this.#neighbors(v);
    const n = this.nbCount;
    const list = this.#affected(n);
    vVer[v]++;
    for (let i = 0; i < n; i++) vVer[list[i]]++;
    this.#pushBest(v);
    for (let i = 0; i < n; i++) this.#pushBest(list[i]);
  }

  #affected(n) {
    if (this.affectedBuf.length < n) this.affectedBuf = new Int32Array(n * 2);
    const buf = this.affectedBuf;
    for (let i = 0; i < n; i++) buf[i] = this.nb[i];
    return buf;
  }

  // ---- binary min-heap ordered by (cost, u, v) ----------------------------------------------------
  #less(i, j) {
    const a = this.hCost[i], b = this.hCost[j];
    if (a !== b) return a < b;
    if (this.hU[i] !== this.hU[j]) return this.hU[i] < this.hU[j];
    return this.hV[i] < this.hV[j];
  }

  #swap(i, j) {
    const { hCost, hU, hV, hVer } = this;
    let t = hCost[i]; hCost[i] = hCost[j]; hCost[j] = t;
    t = hU[i]; hU[i] = hU[j]; hU[j] = t;
    t = hV[i]; hV[i] = hV[j]; hV[j] = t;
    t = hVer[i]; hVer[i] = hVer[j]; hVer[j] = t;
  }

  #heapPush(cost, u, v, ver) {
    if (this.hSize === this.hCap) {
      const cap = this.hCap * 2;
      const grow = (old, Ctor) => { const a = new Ctor(cap); a.set(old); return a; };
      this.hCost = grow(this.hCost, Float64Array); this.hU = grow(this.hU, Int32Array);
      this.hV = grow(this.hV, Int32Array); this.hVer = grow(this.hVer, Uint32Array);
      this.hCap = cap;
    }
    let i = this.hSize++;
    this.hCost[i] = cost; this.hU[i] = u; this.hV[i] = v; this.hVer[i] = ver;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.#less(i, p)) break;
      this.#swap(i, p);
      i = p;
    }
  }

  #heapPop() {
    const last = --this.hSize;
    if (last === 0) return;
    this.hCost[0] = this.hCost[last]; this.hU[0] = this.hU[last]; this.hV[0] = this.hV[last]; this.hVer[0] = this.hVer[last];
    let i = 0;
    for (;;) {
      const l = i * 2 + 1, r = l + 1;
      let m = i;
      if (l < last && this.#less(l, m)) m = l;
      if (r < last && this.#less(r, m)) m = r;
      if (m === i) break;
      this.#swap(i, m);
      i = m;
    }
  }
}

// Squared distance from point p to triangle (a, b, c). Each Voronoi region uses a direct formula
// (vertex, line or plane distance) so exactly coplanar / collinear inputs give exactly zero.
export function pointTriangleDistanceSq(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz) {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return apx * apx + apy * apy + apz * apz;
  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return bpx * bpx + bpy * bpy + bpz * bpz;
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return lineDistanceSq(apx, apy, apz, abx, aby, abz);
  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return cpx * cpx + cpy * cpy + cpz * cpz;
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return lineDistanceSq(apx, apy, apz, acx, acy, acz);
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) return lineDistanceSq(bpx, bpy, bpz, cx - bx, cy - by, cz - bz);
  const nx = aby * acz - abz * acy, ny = abz * acx - abx * acz, nz = abx * acy - aby * acx;
  const n2 = nx * nx + ny * ny + nz * nz;
  // A triangle without area has no plane, and rounding can send it past the edge tests above: its distance
  // is the distance to its edges. (The builder never makes such a triangle; this is for direct callers.)
  if (!(n2 > NO_AREA_SIN_SQ * (abx * abx + aby * aby + abz * abz) * (acx * acx + acy * acy + acz * acz))) {
    return Math.min(segmentDistanceSq(apx, apy, apz, abx, aby, abz), segmentDistanceSq(apx, apy, apz, acx, acy, acz), segmentDistanceSq(bpx, bpy, bpz, cx - bx, cy - by, cz - bz));
  }
  const h = nx * apx + ny * apy + nz * apz;
  return (h * h) / n2;
}
const NO_AREA_SIN_SQ = 1e-24;

// Squared distance from the point at offset (px, py, pz) from a segment's start to the segment with extent d.
function segmentDistanceSq(px, py, pz, dx, dy, dz) {
  const l2 = dx * dx + dy * dy + dz * dz;
  let t = l2 > 0 ? (px * dx + py * dy + pz * dz) / l2 : 0;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const qx = px - dx * t, qy = py - dy * t, qz = pz - dz * t;
  return qx * qx + qy * qy + qz * qz;
}

// Squared distance from the point at offset (px, py, pz) from a line's origin to the line with direction d.
function lineDistanceSq(px, py, pz, dx, dy, dz) {
  const cx = py * dz - pz * dy, cy = pz * dx - px * dz, cz = px * dy - py * dx;
  const l2 = dx * dx + dy * dy + dz * dz;
  return l2 > 0 ? (cx * cx + cy * cy + cz * cz) / l2 : px * px + py * py + pz * pz;
}
