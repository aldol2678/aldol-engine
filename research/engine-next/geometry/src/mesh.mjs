// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — indexed triangle mesh and its validation.
// A mesh is { positions: Float32Array(3V), indices: Uint32Array(3T) }. Front faces are counter-clockwise.
// The lab requires an edge-manifold, consistently oriented mesh: every directed edge is used at most once,
// so every undirected edge has at most two triangles and they traverse it in opposite directions.
import { ErrorCode, GeoError, fail, ok, err, readOptions, boolOption, intOption, cleanTypedArray } from './errors.mjs';
import { LIMITS } from './limits.mjs';
import { EdgeMap } from './edgemap.mjs';

const meshBrand = new WeakSet();

// Wraps caller memory in a frozen mesh record. Does not copy unless { copy: true }.
// Only the cheap shape checks happen here; validateMesh() does the content checks.
export function createMesh(positions, indices, options) {
  const o = readOptions(options, ['copy'], 'createMesh options');
  const copy = boolOption(o, 'copy', false);
  let p = cleanTypedArray(positions, Float32Array, (r) => fail(ErrorCode.BAD_MESH, `M_POSITIONS_${r}`, 'positions must be a plain Float32Array'));
  let i = cleanTypedArray(indices, Uint32Array, (r) => fail(ErrorCode.BAD_MESH, `M_INDICES_${r}`, 'indices must be a plain Uint32Array'));
  if (p.length % 3 !== 0) fail(ErrorCode.BAD_MESH, 'M_POSITIONS_LENGTH', 'positions length must be a multiple of 3');
  if (i.length % 3 !== 0) fail(ErrorCode.BAD_MESH, 'M_INDICES_LENGTH', 'indices length must be a multiple of 3');
  const vertexCount = p.length / 3;
  const triangleCount = i.length / 3;
  if (vertexCount < 3) fail(ErrorCode.BAD_MESH, 'M_EMPTY', 'a mesh needs at least 3 vertices');
  if (triangleCount < 1) fail(ErrorCode.BAD_MESH, 'M_EMPTY', 'a mesh needs at least 1 triangle');
  if (vertexCount > LIMITS.maxVertices) fail(ErrorCode.LIMIT_EXCEEDED, 'M_TOO_MANY_VERTICES', `more than ${LIMITS.maxVertices} vertices`);
  if (triangleCount > LIMITS.maxTriangles) fail(ErrorCode.LIMIT_EXCEEDED, 'M_TOO_MANY_TRIANGLES', `more than ${LIMITS.maxTriangles} triangles`);
  if (copy) {
    p = new Float32Array(p);
    i = new Uint32Array(i);
  }
  const mesh = Object.freeze({ positions: p, indices: i, vertexCount, triangleCount });
  meshBrand.add(mesh);
  return mesh;
}

export const isMesh = (value) => typeof value === 'object' && value !== null && meshBrand.has(value);

// Full content validation. Never throws for bad input: returns a frozen Result.
// options: { manifold (default true), maxVertices, maxTriangles } — the caps can only be lowered.
export function validateMesh(mesh, options) {
  try {
    return ok(validateMeshOrThrow(mesh, options));
  } catch (e) {
    if (e instanceof GeoError) return err(e.code, e.reason, e.message);
    throw e;
  }
}

export function validateMeshOrThrow(mesh, options) {
  if (!isMesh(mesh)) fail(ErrorCode.BAD_MESH, 'M_NOT_MESH', 'expected a mesh made by createMesh()');
  const o = readOptions(options, ['manifold', 'maxVertices', 'maxTriangles'], 'validateMesh options');
  const manifold = boolOption(o, 'manifold', true);
  const maxVertices = intOption(o, 'maxVertices', LIMITS.maxVertices, 3, LIMITS.maxVertices);
  const maxTriangles = intOption(o, 'maxTriangles', LIMITS.maxTriangles, 1, LIMITS.maxTriangles);
  const { positions: p, indices: ix, vertexCount: V, triangleCount: T } = mesh;
  if (p.length !== V * 3 || ix.length !== T * 3) fail(ErrorCode.BAD_MESH, 'M_DETACHED', 'mesh memory changed size after createMesh()');
  if (V > maxVertices) fail(ErrorCode.LIMIT_EXCEEDED, 'M_TOO_MANY_VERTICES', `more than ${maxVertices} vertices`);
  if (T > maxTriangles) fail(ErrorCode.LIMIT_EXCEEDED, 'M_TOO_MANY_TRIANGLES', `more than ${maxTriangles} triangles`);

  // 1. positions: finite and inside the coordinate cap (NaN fails the comparison too).
  const cap = LIMITS.maxAbsCoordinate;
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let k = 0; k < p.length; k += 3) {
    const x = p[k], y = p[k + 1], z = p[k + 2];
    if (!(x >= -cap && x <= cap && y >= -cap && y <= cap && z >= -cap && z <= cap)) {
      const finite = Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z);
      fail(ErrorCode.BAD_MESH, finite ? 'M_COORD_RANGE' : 'M_NONFINITE', `vertex ${k / 3} has a ${finite ? 'coordinate beyond the cap' : 'non-finite coordinate'}`);
    }
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }

  // 2. indices: in range, no repeated vertex inside a triangle, no zero-area triangle.
  const relSq = LIMITS.degenerateRel * LIMITS.degenerateRel;
  let referenced = new Uint8Array(V);
  for (let t = 0; t < ix.length; t += 3) {
    const a = ix[t], b = ix[t + 1], c = ix[t + 2];
    if (a >= V || b >= V || c >= V) fail(ErrorCode.BAD_MESH, 'M_INDEX_RANGE', `triangle ${t / 3} references a vertex beyond ${V - 1}`);
    if (a === b || b === c || a === c) fail(ErrorCode.BAD_MESH, 'M_DEGENERATE_INDEX', `triangle ${t / 3} repeats a vertex`);
    const ax = p[a * 3], ay = p[a * 3 + 1], az = p[a * 3 + 2];
    const e1x = p[b * 3] - ax, e1y = p[b * 3 + 1] - ay, e1z = p[b * 3 + 2] - az;
    const e2x = p[c * 3] - ax, e2y = p[c * 3 + 1] - ay, e2z = p[c * 3 + 2] - az;
    const e3x = e2x - e1x, e3y = e2y - e1y, e3z = e2z - e1z;
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const l1 = e1x * e1x + e1y * e1y + e1z * e1z;
    const l2 = e2x * e2x + e2y * e2y + e2z * e2z;
    const l3 = e3x * e3x + e3y * e3y + e3z * e3z;
    const lmax = l1 > l2 ? (l1 > l3 ? l1 : l3) : l2 > l3 ? l2 : l3;
    if (!(nx * nx + ny * ny + nz * nz > relSq * lmax * lmax)) fail(ErrorCode.BAD_MESH, 'M_DEGENERATE_AREA', `triangle ${t / 3} has no area`);
    referenced[a] = 1; referenced[b] = 1; referenced[c] = 1;
  }
  let unreferencedVertices = 0;
  for (let v = 0; v < V; v++) if (referenced[v] === 0) unreferencedVertices++;
  referenced = null;

  // 3. edge-manifold and consistent orientation: each directed edge at most once.
  //    value bit 1 = used lo->hi, bit 2 = used hi->lo.
  let borderEdges = -1;
  let edges = -1;
  if (manifold) {
    const map = new EdgeMap(Math.ceil(T * 1.55) + 16);
    for (let t = 0; t < ix.length; t += 3) {
      for (let e = 0; e < 3; e++) {
        const a = ix[t + e], b = ix[t + (e + 1) % 3];
        const bit = a < b ? 1 : 2;
        const s = map.find(a, b);
        if (s < 0) map.insertAt(s, a, b, bit);
        else {
          const v = map.vals[s];
          if (v & bit) {
            fail(ErrorCode.BAD_MESH, 'M_NON_MANIFOLD', `directed edge ${a}->${b} is used more than once (triangle ${t / 3}): non-manifold edge, flipped or duplicate triangle`);
          }
          map.vals[s] = v | bit;
        }
      }
    }
    edges = map.size;
    borderEdges = 0;
    const keys = map.keys, vals = map.vals;
    for (let s = 0; s < keys.length; s++) if (keys[s] !== -1 && vals[s] !== 3) borderEdges++;
  }

  return Object.freeze({
    vertexCount: V,
    triangleCount: T,
    unreferencedVertices,
    manifoldChecked: manifold,
    edges,
    borderEdges,
    closed: manifold ? borderEdges === 0 : null,
    aabb: Object.freeze([minX, minY, minZ, maxX, maxY, maxZ]),
  });
}
