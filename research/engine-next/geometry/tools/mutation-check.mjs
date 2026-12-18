// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — mutation check of the self tests.
// Each mutant is the lab with ONE rule broken in the source. The self-test suite is run against it in a
// scratch copy; a mutant the suite still passes is a rule the tests do not really check ("SURVIVED").
// Survivors are reported as they are: this tool never hides them and exits 1 when there is one.
//
// A rule that is enforced in several places needs all of them removed to be broken, so `find` / `replace`
// may be arrays (several edits in one file). Removing only one of the places changes nothing: such
// single-layer mutants are kept in the list on purpose, marked { equivalent: reason }. They are expected
// to survive and are printed as SURVIVED_EQUIVALENT every run, never dropped; if one of them is killed the
// claimed reason is wrong and the tool fails (KILLED_UNEXPECTED). The reasons are the implementer's
// arguments, not something this tool can prove.
//
//   node tools/mutation-check.mjs [--work <dir>] [--jobs <n>] [--only <id,id,...>] [--json <file>] [--dry]
//
// Nothing outside the scratch directory is written (and the JSON report when --json is given).
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const jobs = Math.max(1, Number(arg('--jobs', '3')));
const only = arg('--only', '') === '' ? null : new Set(arg('--only', '').split(','));
const jsonOut = arg('--json', '');
const TIMEOUT_MS = 180000;

// [id, file, rule that is broken, text to find (each must occur exactly once), replacement, { equivalent }?]
const MUTANTS = [
  // ---- 1. mesh validation ------------------------------------------------------------------------------
  ['MESH-01', 'src/mesh.mjs', 'non-finite and out-of-range positions are rejected',
    'if (!(x >= -cap && x <= cap && y >= -cap && y <= cap && z >= -cap && z <= cap)) {', 'if (false) {'],
  ['MESH-02', 'src/mesh.mjs', 'an index equal to the vertex count is out of range',
    'if (a >= V || b >= V || c >= V) fail(', 'if (a > V || b > V || c > V) fail('],
  ['MESH-03', 'src/mesh.mjs', 'a triangle that repeats a vertex (a === c) is degenerate',
    "if (a === b || b === c || a === c) fail(ErrorCode.BAD_MESH, 'M_DEGENERATE_INDEX'", "if (a === b || b === c) fail(ErrorCode.BAD_MESH, 'M_DEGENERATE_INDEX'"],
  ['MESH-04', 'src/mesh.mjs', 'a zero-area triangle is degenerate',
    'if (!(nx * nx + ny * ny + nz * nz > relSq * lmax * lmax)) fail(', 'if (!(nx * nx + ny * ny + nz * nz >= 0)) fail('],
  ['MESH-05', 'src/mesh.mjs', 'the triangle cap is enforced',
    'if (T > maxTriangles) fail(', 'if (false) fail('],
  ['MESH-06', 'src/mesh.mjs', 'the vertex cap is enforced',
    'if (V > maxVertices) fail(', 'if (false) fail('],
  ['MESH-07', 'src/mesh.mjs', 'a directed edge used twice (non-manifold / flipped / duplicate) is rejected',
    'if (v & bit) {', 'if (false) {'],
  ['MESH-08', 'src/mesh.mjs', 'positions length must be a multiple of 3',
    "if (p.length % 3 !== 0) fail(", 'if (false) fail('],
  ['MESH-09', 'src/errors.mjs', 'a typed array on shared memory is rejected',
    "    bad('SHARED');\n", '    byteLength = Infinity;\n'],
  ['MESH-10', 'src/errors.mjs', 'an option given as a getter is refused without being called',
    "    if (!d || !hasOwn(d, 'value')) fail(ErrorCode.BAD_ARGUMENT, 'A_ACCESSOR', `${what}.${k} must be a data property`);\n    out[k] = d.value;",
    '    out[k] = value[k];'],
  ['MESH-11', 'src/errors.mjs', 'unknown option keys are rejected',
    "if (typeof k !== 'string' || !known.includes(k)) fail(", "if (typeof k !== 'string') fail("],
  ['MESH-12', 'src/errors.mjs', 'list elements are read without running getters',
    "      else if (hasOwn(d, 'value')) out[i] = d.value;\n      else return null;", '      else out[i] = value[i];'],
  ['MESH-13', 'src/errors.mjs', 'a detached buffer is rejected with a GeoError (both defences removed)',
    ["  if (abDetached && abDetached.call(buffer)) bad('DETACHED');\n",
      "  try {\n    view = new Ctor(buffer, byteOffset, length); // a detached buffer throws here on engines without `detached`\n  } catch {\n    bad('DETACHED');\n  }\n"],
    ['', '  view = new Ctor(buffer, byteOffset, length);\n']],
  ['MESH-13a', 'src/errors.mjs', 'a detached buffer: only the explicit `detached` test removed',
    "  if (abDetached && abDetached.call(buffer)) bad('DETACHED');\n", '',
    { equivalent: 'constructing a typed array on a detached buffer throws a TypeError (ECMAScript), which the try/catch right below turns into the same DETACHED rejection' }],
  // ---- 2. clusters ---------------------------------------------------------------------------------------
  ['CLUS-06', 'src/cluster.mjs', 'the bounding box contains every vertex of the cluster',
    'out[7] = maxX + pad; out[8] = maxY + pad; out[9] = maxZ + pad;', 'out[7] = (minX + maxX) / 2; out[8] = maxY + pad; out[9] = maxZ + pad;'],
  ['CLUS-01', 'src/cluster.mjs', 'the bounding sphere contains every vertex of the cluster',
    'out[3] = Math.sqrt(r2) * (1 + BOUND_EPS_REL) + pad;', 'out[3] = Math.sqrt(r2) * 0.9;'],
  ['CLUS-02', 'src/cluster.mjs', 'the normal cone contains every triangle normal',
    'if (m > 0.1) cutoff = Math.sqrt(1 - m * m);', 'if (m > 0.1) cutoff = 0.5 * Math.sqrt(1 - m * m);'],
  ['CLUS-03', 'src/hierarchy.mjs', 'leaf clusters hold at most maxClusterTriangles triangles',
    "kdSplit(order, 0, T, cx, cy, cz, maxTris, (lo, hi) => {", "kdSplit(order, 0, T, cx, cy, cz, maxTris * 2, (lo, hi) => {"],
  ['CLUS-04', 'src/hierarchy.mjs', 'simplified clusters hold at most maxClusterTriangles triangles',
    'kdSplit(lOrder, 0, nOut, lcx, lcy, lcz, maxTris, (lo, hi) => {', 'kdSplit(lOrder, 0, nOut, lcx, lcy, lcz, maxTris * 2, (lo, hi) => {'],
  ['CLUS-05', 'src/hierarchy.mjs', 'the output is deterministic: triangles inside a cluster keep source order',
    '      order.subarray(lo, hi).sort();\n', ''],
  // ---- 3. LOD hierarchy ----------------------------------------------------------------------------------
  ['LOD-01', 'src/hierarchy.mjs', 'parent error >= child error (the error accumulates)',
    'gError.push(childErr + stepError);', 'gError.push(stepError);'],
  ['LOD-02', 'src/hierarchy.mjs', 'vertices shared with another group are locked (no cracks)',
    'if (owner[v] === -2) { simp.vLock[l] = 2; locked++; } else simp.vLock[l] = 0;', 'simp.vLock[l] = 0;'],
  ['LOD-03', 'src/hierarchy.mjs', 'vertices of clusters that left the build (terminal) stay locked',
    'for (let t = 0; t < terminal.length; t++) mark(terminal[t], nSuper + t);', ''],
  ['LOD-04', 'src/simplify.mjs', 'no new edge between two locked vertices (rule A)',
    'if (vLocked && ((vLock[a] === 2 && a !== wing0 && a !== wing1) || (vLock[b] === 2 && b !== wing0 && b !== wing1))) return false;', ''],
  ['LOD-05', 'src/simplify.mjs', 'a locked vertex never moves (all three places removed)',
    ['for (let u = 0; u < nVert; u++) if (vLock[u] !== 2) this.#pushBest(u);', '    if (vLock[u] === 2) return;\n', 'if (vLock[u] === 2 || u === v) return false;'],
    ['for (let u = 0; u < nVert; u++) this.#pushBest(u);', '', 'if (u === v) return false;']],
  ['LOD-05a', 'src/simplify.mjs', 'a locked vertex: only the test inside the collapse check removed',
    'if (vLock[u] === 2 || u === v) return false;', 'if (u === v) return false;',
    { equivalent: 'every collapse candidate comes from #pushBest(u), which returns at once for a locked u, and locks never change after load: the collapse check is never reached with a locked u' }],
  ['LOD-06', 'src/simplify.mjs', 'a border vertex only slides along its border (both places removed)',
    ['      if (border && cntA[w] !== 1) continue;\n', 'if (vLock[u] === 1 && shared !== 1) return false; // a border vertex only slides along its border'],
    ['', '']],
  ['LOD-06a', 'src/simplify.mjs', 'a border vertex: only the test inside the collapse check removed',
    'if (vLock[u] === 1 && shared !== 1) return false; // a border vertex only slides along its border', '',
    { equivalent: '#pushBest only offers border neighbours to a border vertex, and a queued candidate is dropped when the version of u changed, which happens whenever the triangles around u change' }],
  ['LOD-07', 'src/simplify.mjs', 'a collapse may not flip a triangle',
    'if (!(nx * tn[f * 4] + ny * tn[f * 4 + 1] + nz * tn[f * 4 + 2] > limit)) return false;\n      if (!(nx * tr[f * 3] + ny * tr[f * 3 + 1] + nz * tr[f * 3 + 2] > limit)) return false;', ''],
  ['LOD-08', 'src/hierarchy.mjs', 'the group sphere encloses the spheres of the groups below it',
    '        if (gs >= 0) {\n          for (let e = 0; e < 4; e++) sph[sc * 4 + e] = gSphere.a[gs * 4 + e];\n          sc++;\n        }', ''],
  ['LOD-09', 'src/hierarchy.mjs', 'a group is only kept when it really reduces the triangle count',
    'if (tout > acceptRatio * tin) {', 'if (false) {'],
  ['LOD-10', 'src/hierarchy.mjs', 'the level of a cluster is one more than the deepest input',
    'addCluster(start, w, g, level + 1, vc);', 'addCluster(start, w, g, level, vc);'],
  ['LOD-11', 'src/hierarchy.mjs', 'the stored step error is the measured deviation',
    'const stepError = simp.measureError();', 'const stepError = simp.measureError() * 0.5;'],
  ['LOD-12', 'src/simplify.mjs', 'the flip limit is 60 degrees (FLIP_COS = 0.5)',
    'const FLIP_COS = 0.5;', 'const FLIP_COS = -0.9;'],
  // ---- 4. verifier -----------------------------------------------------------------------------------------
  ['VER-01', 'src/verify.mjs', 'the verifier rejects a parent error below its input error',
    "if (!(e >= childErr)) bad('H_ERROR_MONOTONE'", "if (false) bad('H_ERROR_MONOTONE'"],
  ['VER-02', 'src/verify.mjs', 'the verifier rejects error != input error + step',
    "if (e !== childErr + step) bad('H_ERROR_SUM'", "if (false) bad('H_ERROR_SUM'"],
  ['VER-03', 'src/verify.mjs', 'the verifier rejects a group sphere that does not contain an input cluster',
    "if (!(Math.sqrt(dx * dx + dy * dy + dz * dz) + cb[b + 3] <= sr + slack)) bad('H_SPHERE_NEST'", "if (false) bad('H_SPHERE_NEST'"],
  ['VER-04', 'src/verify.mjs', 'the verifier rejects a new edge between locked vertices',
    "if (!inE.has(a, b)) bad('H_LOCKED_EDGE_CREATED'", "if (false) bad('H_LOCKED_EDGE_CREATED'"],
  ['VER-05', 'src/verify.mjs', 'the verifier rejects a lost shared boundary edge',
    "if (!outE.has(a, b)) bad('H_BOUNDARY_MOVED'", "if (false) bad('H_BOUNDARY_MOVED'"],
  ['VER-06', 'src/verify.mjs', 'the verifier rejects a dropped vertex that is used outside the group',
    "if (use[v] > lUse[l] && !lOut[l]) bad('H_LOCKED_VERTEX_REMOVED'", "if (false) bad('H_LOCKED_VERTEX_REMOVED'"],
  ['VER-07', 'src/verify.mjs', 'the verifier rejects a vertex outside the cluster sphere',
    "if (!(Math.sqrt(dx * dx + dy * dy + dz * dz) <= lim)) bad('H_SPHERE'", "if (false) bad('H_SPHERE'"],
  ['VER-08', 'src/verify.mjs', 'the verifier rejects a triangle outside the normal cone',
    "if (!((nx * ax + ny * ay + nz * az) / nl >= minDot)) bad('H_CONE'", "if (false) bad('H_CONE'"],
  ['VER-09', 'src/verify.mjs', 'the verifier rejects an oversized cluster',
    "if (!(a1 > a0) || n % 3 !== 0 || n / 3 > maxTris) bad('H_CLUSTER_SIZE'", "if (!(a1 > a0) || n % 3 !== 0) bad('H_CLUSTER_SIZE'"],
  ['VER-10', 'src/verify.mjs', 'the verifier refuses accessor fields without calling them',
    "const get = (k) => ownData(h, k, accessor);", 'const get = (k) => h[k];'],
  ['VER-11', 'src/verify.mjs', 'the verifier rejects a group that does not reduce its triangles',
    "if (!(trisOut < trisIn)) bad('H_NOT_SIMPLIFIED'", "if (false) bad('H_NOT_SIMPLIFIED'"],
  // ---- 5. selection and culling --------------------------------------------------------------------------
  ['SEL-01', 'src/select.mjs', 'a group is refined only when every consumer of its output is refined (closure)',
    'if (p >= 0 && this.#refine(p, frame) === 0) { val = 0; break; }', ''],
  ['SEL-02', 'src/select.mjs', 'flat mode obeys the same closure rule',
    'if (p >= 0 && refine[p] === 0) { val = 0; break; }', ''],
  ['SEL-03', 'src/select.mjs', 'the projected error divides by the distance to the sphere surface',
    'let d = Math.sqrt(dx * dx + dy * dy + dz * dz) - s[i + 3];', 'let d = Math.sqrt(dx * dx + dy * dy + dz * dz);'],
  ['SEL-04', 'src/select.mjs', 'the distance is clamped to the near plane',
    'if (d < this.#near) d = this.#near;', ''],
  ['SEL-05', 'src/select.mjs', 'a group that is not resident is not refined (the parent level is drawn)',
    'if (val === 1 && this.#residency !== null && this.#residency[g] === 0) {\n        val = 0;', 'if (val === 1 && this.#residency !== null && this.#residency[g] === 0) {'],
  ['SEL-06', 'src/select.mjs', 'frustum culling never removes a cluster that reaches into the frustum (sphere test)',
    'if (nx * sx + ny * sy + nz * sz + d < nr) { this.#culledFrustum++; return; }', 'if (nx * sx + ny * sy + nz * sz + d < 0) { this.#culledFrustum++; return; }'],
  ['SEL-07', 'src/select.mjs', 'frustum culling uses the far corner of the box',
    'const x = nx >= 0 ? cb[b + 7] : cb[b + 4], y = ny >= 0 ? cb[b + 8] : cb[b + 5], z = nz >= 0 ? cb[b + 9] : cb[b + 6];',
    'const x = nx >= 0 ? cb[b + 4] : cb[b + 7], y = ny >= 0 ? cb[b + 5] : cb[b + 8], z = nz >= 0 ? cb[b + 6] : cb[b + 9];'],
  ['SEL-08', 'src/select.mjs', 'cone culling only removes clusters that face away entirely',
    '>= cutoff * Math.sqrt(vx * vx + vy * vy + vz * vz) + cb[b + 3]) { this.#culledCone++; return; }', '>= 0) { this.#culledCone++; return; }'],
  ['SEL-09', 'src/select.mjs', 'whole-group frustum skipping is conservative',
    'const limit = -(s[i + 3] + GROUP_CULL_MARGIN * (s[i + 3] + this.#coordScale));', 'const limit = 0;'],
  ['SEL-10', 'src/select.mjs', 'the threshold comparison is strict (zero-error groups are never refined)',
    'if (e > this.#tau) {', 'if (e >= this.#tau) {'],
  ['SEL-11', 'src/cutcheck.mjs', 'the cut check reports overlapping triangles',
    'if (((forward ? cur : cur >>> 16) & 0xffff) >= 1) duplicateDirectedEdges++;', ''],
  ['SEL-12', 'src/cutcheck.mjs', 'the cut check reports cracks away from the source border',
    'if (borderVertex !== null && !(borderVertex[lo] && borderVertex[hi])) openEdgesOffBorder++;', ''],
  ['SEL-13', 'src/cutcheck.mjs', 'the cut check compares the set with the selection rule',
    'if (expected && !present) missing++;', ''],
  ['SEL-14', 'src/scene.mjs', 'whole-instance culling is conservative',
    'const limit = -(r + INSTANCE_CULL_MARGIN * (r + Math.max(Math.abs(x), Math.abs(y), Math.abs(z)) + eyeScale));', 'const limit = r;'],
  // ---- 6. pages -------------------------------------------------------------------------------------------
  ['PAGE-01', 'src/pages.mjs', 'the page checksum is checked',
    "if (dv.getUint32(CRC_OFFSET, true) !== pageChecksum(bytes, n)) bad('P_CHECKSUM'", "if (false) bad('P_CHECKSUM'"],
  ['PAGE-02', 'src/pages.mjs', 'the checksum covers the header',
    'const pageChecksum = (bytes, n) => crc32(bytes, PAGE_HEADER_BYTES, n, crc32(bytes, 0, CRC_OFFSET));', 'const pageChecksum = (bytes, n) => crc32(bytes, PAGE_HEADER_BYTES, n);'],
  ['PAGE-03', 'src/pages.mjs', 'a cluster index beyond its vertex count is rejected',
    "if (a >= vc || b >= vc || c >= vc) bad('P_INDEX_RANGE'", "if (false) bad('P_INDEX_RANGE'"],
  ['PAGE-04', 'src/pages.mjs', 'non-finite positions in a page are rejected',
    "if (!(x >= -LIMITS.maxAbsCoordinate && x <= LIMITS.maxAbsCoordinate)) bad('P_POSITION'", "if (false) bad('P_POSITION'"],
  ['PAGE-05', 'src/pages.mjs', 'trailing bytes after the last cluster are rejected',
    "if (r !== n) bad('P_TRAILING'", "if (false) bad('P_TRAILING'"],
  ['PAGE-06', 'src/crc32.mjs', 'CRC-32 uses the IEEE polynomial',
    '0xedb88320', '0xedb88321'],
  // ---- 7. streaming cache -----------------------------------------------------------------------------------
  ['CACHE-01', 'src/cache.mjs', 'resident bytes never exceed the budget',
    'let need = this.#bytes + size - this.#budget;', 'let need = this.#bytes + size - this.#budget - 1;'],
  ['CACHE-02', 'src/cache.mjs', 'the least recently used page goes first',
    'for (let p = this.#tail; p !== -1; p = this.#prev[p]) {\n        if (p === this.#root', 'for (let p = this.#head; p !== -1; p = this.#next[p]) {\n        if (p === this.#root'],
  ['CACHE-03', 'src/cache.mjs', 'a page in use this frame is never evicted',
    'if (p === this.#root || this.#lastUsed[p] >= frame || mark[p] === stamp) continue;', 'if (p === this.#root || mark[p] === stamp) continue;'],
  ['CACHE-04', 'src/cache.mjs', 'the pinned root page: only the explicit root test in the eviction planner removed',
    'if (p === this.#root || this.#lastUsed[p] >= frame || mark[p] === stamp) continue;', 'if (this.#lastUsed[p] >= frame || mark[p] === stamp) continue;',
    { equivalent: 'beginFrame() marks the root as used in every frame, so the in-use test next to it already skips the root; the closure rule (CACHE-05) protects it as well, being an ancestor of every page' }],
  ['CACHE-05', 'src/cache.mjs', 'a page with resident dependants is never evicted (closure)',
    'if (this.#residentChildren[p] - (decMark[p] === stamp ? dec[p] : 0) !== 0) continue;', ''],
  ['CACHE-06', 'src/cache.mjs', 'a page is only requested after the pages it depends on',
    "if (this.#resident[t.parents[k]] === 0) return this.#reject('R_PARENT_NOT_RESIDENT');", ''],
  ['CACHE-07', 'src/cache.mjs', 'a page that can never fit is refused at once',
    "if (t.pageBytes[page] > this.#budget - t.pageBytes[this.#root]) return this.#reject('R_NEVER_FITS');", ''],
  ['CACHE-08', 'src/cache.mjs', 'out-of-range page ids are rejected',
    "if (!this.#validId(page)) return this.#reject('R_PAGE_RANGE');", "if (typeof page !== 'number') return this.#reject('R_PAGE_RANGE');"],
  ['CACHE-09', 'src/cache.mjs', 'the bytes a loader returns are checked before they are admitted',
    "      if (!r.ok) return `L_${r.error.reason}`;\n", ''],
  ['CACHE-10', 'src/cache.mjs', 'a loader answering for another page is refused',
    "if (r.value.pageId !== p || r.value.clusters.length !== t.pageClusters[p] || r.value.triangles !== t.pageTriangles[p]) return 'L_WRONG_PAGE';", ''],
  ['CACHE-11', 'src/cache.mjs', 'the cache keeps a private copy of loaded bytes',
    'const bytes = view.slice();', 'const bytes = view;'],
  ['CACHE-12', 'src/cache.mjs', 'a loader cannot drive the cache it is called from',
    "if (this.#loading) fail(ErrorCode.BAD_REQUEST, 'R_REENTRANT', 'the cache cannot be driven from inside its own loader');\n    if (!this.#inFrame)", 'if (!this.#inFrame)'],
  ['CACHE-13', 'src/cache.mjs', 'requests are served by priority',
    'const list = this.#reqList.slice().sort((a, b) => (pr[b] - pr[a]) || (a - b));', 'const list = this.#reqList.slice().sort((a, b) => a - b);'],
  ['CACHE-14', 'src/cache.mjs', 'hits are counted',
    'if (this.#resident[p] === 1) { this.#touch(p); hits++; }', 'if (this.#resident[p] === 1) { this.#touch(p); }'],
  ['CACHE-15', 'src/cache.mjs', 'evictions are counted',
    '    this.#c.evictions++;\n', ''],
  ['CACHE-16', 'src/cache.mjs', 'with evictBeforeLoad, room is made before the loader is asked',
    'if (this.#evictFirst) {\n        // make room first', 'if (false) {\n        // make room first'],
  ['CACHE-17', 'src/cache.mjs', 'a denied request has no side effects (plan, then commit)',
    'if (victim < 0) return -1;', 'if (victim < 0) return n;'],
  ['CACHE-18', 'src/cache.mjs', 'an answer of the wrong size is refused',
    "if (view.length !== t.pageBytes[p]) return 'L_SIZE'; // checked before copying: a huge answer is not copied", ''],
  ['CACHE-19', 'src/cache.mjs', 'residency() hands out a copy',
    'if (out === undefined) return this.#resident.slice();', 'if (out === undefined) return this.#resident;'],
  ['CACHE-20', 'src/scene.mjs', 'streaming only requests what selection wanted, with its error as priority',
    'cache.request(', 'void ('],
  ['PAGE-07', 'src/pages.mjs', 'a page triangle that repeats a vertex (a === c) is rejected',
    "if (a === b || b === c || a === c) bad('P_DEGENERATE'", "if (a === b || b === c) bad('P_DEGENERATE'"],
  ['VER-12', 'src/verify.mjs', 'the verifier rejects a triangle without area',
    "if (!(nx * nx + ny * ny + nz * nz > relSq * lm * lm)) bad('H_DEGENERATE'", "if (false) bad('H_DEGENERATE'"],
  ['VER-12a', 'src/verify.mjs', 'the verifier: only the repeated-vertex test removed',
    "if (a === b || b === d || a === d) bad('H_DEGENERATE'", "if (false) bad('H_DEGENERATE'",
    { equivalent: 'a triangle that repeats a vertex has exactly zero area, and the area test a few lines below rejects it with the same reason code H_DEGENERATE' }],
  ['VER-13', 'src/verify.mjs', 'the verifier rejects a vertex outside the cluster box',
    "if (!(x >= cb[b + 4] && y >= cb[b + 5] && z >= cb[b + 6] && x <= cb[b + 7] && y <= cb[b + 8] && z <= cb[b + 9])) bad('H_AABB'", "if (false) bad('H_AABB'"],
  ['SEL-15', 'src/camera.mjs', 'the scale of an instance is applied when the view is moved into its space',
    'out.ex = (m[0] * dx + m[3] * dy + m[6] * dz) / s;', 'out.ex = m[0] * dx + m[3] * dy + m[6] * dz;'],
  // ---- 8. source hygiene (caught by the static test) -------------------------------------------------------
  ['STAT-01', 'src/select.mjs', 'no platform-dependent math in src/',
    'let d = Math.sqrt(dx * dx + dy * dy + dz * dz) - s[i + 3];', 'let d = Math.hypot(dx, dy, dz) - s[i + 3];'],
  ['STAT-02', 'src/cache.mjs', 'no clock in src/',
    '    this.#frame++;\n', '    this.#frame++; void Date.now();\n'],
  ['STAT-03', 'src/procedural.mjs', 'no random source other than the seeded generator',
    'const inset = 0.12 + 0.18 * rng.float(); // window depth', 'const inset = 0.12 + 0.18 * Math.random();'],
];

const pick = (text, find) => {
  const first = text.indexOf(find);
  return first >= 0 && text.indexOf(find, first + 1) < 0 ? first : -1;
};
// Applies every edit of a mutant to the ORIGINAL text (all finds must be unique there and must not overlap).
// Returns the mutated text or null.
function mutate(text, find, replace) {
  const finds = Array.isArray(find) ? find : [find], reps = Array.isArray(replace) ? replace : [replace];
  if (finds.length !== reps.length || finds.length === 0) return null;
  const edits = [];
  for (let i = 0; i < finds.length; i++) {
    const at = pick(text, finds[i]);
    if (at < 0) return null;
    edits.push([at, finds[i].length, reps[i]]);
  }
  edits.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < edits.length; i++) if (edits[i - 1][0] + edits[i - 1][1] > edits[i][0]) return null;
  let out = '', pos = 0;
  for (const [at, len, rep] of edits) { out += text.slice(pos, at) + rep; pos = at + len; }
  out += text.slice(pos);
  return out === text ? null : out;
}
const testFiles = readdirSync(join(ROOT, 'tests', 'self')).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => join('tests', 'self', f));

function runSuite(dir) {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['--test', ...testFiles], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', timedOut = false;
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, TIMEOUT_MS);
    child.on('close', (code) => {
      clearTimeout(timer);
      const failed = [...out.matchAll(/^not ok \d+ - (.*)$/gm)].map((m) => m[1]);
      const files = new Set([...out.matchAll(/location: '.*?tests\/self\/([a-z-]+\.test\.mjs):/g)].map((m) => m[1]));
      done({ code, timedOut, failed, files: [...files].sort() });
    });
  });
}
function makeCopy(work, name) {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  for (const part of ['src', 'tests', 'tools', 'examples', 'package.json']) cpSync(join(ROOT, part), join(dir, part), { recursive: true });
  return dir;
}

const selected = MUTANTS.filter((m) => only === null || only.has(m[0]));
if (args.includes('--dry')) {
  // only checks that every mutant still applies to the current source; runs no test
  let broken = 0;
  for (const [id, file, , find, replace] of selected) {
    if (mutate(readFileSync(join(ROOT, file), 'utf8'), find, replace) === null) { broken++; console.log(`INVALID ${id} (${file})`); }
  }
  console.log(`dry check: ${selected.length} mutants, ${broken} do not apply`);
  process.exit(broken > 0 ? 1 : 0);
}

const work = arg('--work', '') === '' ? mkdtempSync(join(tmpdir(), 'm10-mutants-')) : (mkdirSync(resolve(arg('--work', '')), { recursive: true }), resolve(arg('--work', '')));
console.log(`mutation check: ${selected.length} mutants, ${jobs} at a time, scratch ${work}`);
console.log(`suite: node --test ${testFiles.length} files in tests/self`);

const base = await runSuite(makeCopy(work, 'baseline'));
if (base.code !== 0) {
  console.log(`BASELINE FAILED (exit ${base.code}${base.timedOut ? ', timeout' : ''}): ${base.failed.join(' | ')}`);
  console.log('The unmutated copy must pass before mutants mean anything.');
  process.exit(2);
}
console.log('baseline: unmutated copy passes (exit 0)');

const results = new Array(selected.length);
let next = 0;
async function worker() {
  for (;;) {
    const i = next++;
    if (i >= selected.length) return;
    const [id, file, rule, find, replace, extra] = selected[i];
    const equivalent = extra && typeof extra.equivalent === 'string' ? extra.equivalent : '';
    const edits = Array.isArray(find) ? find.length : 1;
    const dir = makeCopy(work, id);
    const path = join(dir, file);
    const mutated = mutate(readFileSync(path, 'utf8'), find, replace);
    if (mutated === null) {
      results[i] = { id, file, rule, edits, equivalent, status: 'INVALID', failedTests: 0, files: [], note: 'a text to mutate was not found exactly once' };
    } else {
      writeFileSync(path, mutated);
      const r = await runSuite(dir);
      let status = r.timedOut ? 'KILLED_TIMEOUT' : r.code === 0 ? 'SURVIVED' : 'KILLED';
      if (equivalent !== '') status = status === 'SURVIVED' ? 'SURVIVED_EQUIVALENT' : 'KILLED_UNEXPECTED';
      results[i] = { id, file, rule, edits, equivalent, status, failedTests: r.failed.length, files: r.files, note: '' };
    }
    rmSync(dir, { recursive: true, force: true });
    const r = results[i];
    console.log(`${r.status.padEnd(19)} ${r.id.padEnd(9)} ${r.file.padEnd(20)} ${r.rule}${r.status.startsWith('KILLED') ? `  [${r.failedTests} tests in ${r.files.join(', ') || 'n/a'}]` : ''}${r.note ? `  (${r.note})` : ''}`);
  }
}
await Promise.all(Array.from({ length: jobs }, worker));
rmSync(join(work, 'baseline'), { recursive: true, force: true });

const count = (s) => results.filter((r) => r.status === s).length;
const summary = {
  mutants: results.length, killed: count('KILLED'), killedByTimeout: count('KILLED_TIMEOUT'), survived: count('SURVIVED'),
  survivedMarkedEquivalent: count('SURVIVED_EQUIVALENT'), killedButMarkedEquivalent: count('KILLED_UNEXPECTED'), invalid: count('INVALID'),
};
console.log(`\nsummary: ${JSON.stringify(summary)}`);
for (const r of results) if (r.status === 'SURVIVED') console.log(`SURVIVOR ${r.id}: ${r.rule} (${r.file})`);
for (const r of results) if (r.status === 'SURVIVED_EQUIVALENT') console.log(`SURVIVOR MARKED EQUIVALENT ${r.id}: ${r.rule} (${r.file}) — claimed reason: ${r.equivalent}`);
for (const r of results) if (r.status === 'KILLED_UNEXPECTED') console.log(`WRONG CLAIM ${r.id}: marked equivalent but the suite fails on it (${r.file})`);
if (jsonOut !== '') writeFileSync(resolve(jsonOut), JSON.stringify({ summary, results }, null, 2) + '\n');
const bad = summary.survived > 0 || summary.invalid > 0 || summary.killedButMarkedEquivalent > 0;
console.log(bad ? 'verdict: FAIL (an unexplained survivor, an invalid mutant or a wrong equivalence claim)'
  : `verdict: PASS (self check: every rule-breaking mutant is detected; ${summary.survivedMarkedEquivalent} single-layer mutants survive as listed)`);
process.exit(bad ? 1 : 0);
