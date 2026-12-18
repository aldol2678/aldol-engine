// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — is a set of clusters a valid cut: no overlap, no hole?
//
// Two independent questions are answered:
//  structure: is the set exactly what the selection rule can produce? The refined groups are recovered
//             from the set (the consumers of its clusters, closed upwards) and the cut they imply must be
//             the set itself.
//  geometry:  drawn together, do the triangles form the same surface as the source mesh? No directed edge
//             twice (overlap or flipped triangle), no edge left open except along the source border
//             (crack or hole), same Euler characteristic and same number of border loops as the source.
// The set must be an unculled cut: select(view, { frustumCull: false, coneCull: false }).clusters.
import { ErrorCode, fail, ok, err, GeoError, cleanTypedArray } from './errors.mjs';
import { isHierarchy } from './hierarchy.mjs';
import { EdgeMap } from './edgemap.mjs';
import { EDGE_KEY_SHIFT } from './limits.mjs';

const references = new WeakMap();

function edgeReport(h, clusters, borderVertex) {
  const off = h.clusterIndexOffset, ix = h.indices, V = h.vertexCount;
  let triangles = 0;
  for (let i = 0; i < clusters.length; i++) triangles += (off[clusters[i] + 1] - off[clusters[i]]) / 3;
  // a surface has about 1.5 edges per triangle; the map grows by itself for a set that shares fewer edges
  const map = new EdgeMap(Math.ceil(triangles * 1.55) + 16);
  // per undirected edge: uses in the direction lo->hi (low 16 bits) and hi->lo (high 16 bits)
  let duplicateDirectedEdges = 0;
  const used = new Uint8Array(V);
  let vertices = 0;
  for (let i = 0; i < clusters.length; i++) {
    const c = clusters[i];
    for (let t = off[c]; t < off[c + 1]; t += 3) {
      for (let k = 0; k < 3; k++) {
        const a = ix[t + k], b = ix[t + (k + 1) % 3];
        if (!used[a]) { used[a] = 1; vertices++; }
        const forward = a < b, lo = forward ? a : b, hi = forward ? b : a;
        const slot = map.find(lo, hi);
        const add = forward ? 1 : 0x10000;
        if (slot < 0) map.insertAt(slot, lo, hi, add);
        else {
          const cur = map.vals[slot];
          if (((forward ? cur : cur >>> 16) & 0xffff) >= 1) duplicateDirectedEdges++;
          map.vals[slot] = cur + add;
        }
      }
    }
  }
  // open edges and their loops
  const parent = new Int32Array(V).fill(-1);
  const root = (v) => {
    let r = v;
    while (parent[r] >= 0 && parent[r] !== r) r = parent[r];
    while (parent[v] >= 0 && parent[v] !== v) { const n = parent[v]; parent[v] = r; v = n; }
    return r;
  };
  let openEdges = 0, openEdgesOffBorder = 0, loops = 0;
  const keys = map.keys, vals = map.vals;
  for (let s = 0; s < keys.length; s++) {
    const key = keys[s];
    if (key < 0) continue;
    const v = vals[s];
    if ((v & 0xffff) + (v >>> 16) !== 1) continue;
    openEdges++;
    const lo = Math.floor(key / EDGE_KEY_SHIFT), hi = key - lo * EDGE_KEY_SHIFT;
    if (borderVertex !== null && !(borderVertex[lo] && borderVertex[hi])) openEdgesOffBorder++;
    if (parent[lo] < 0) { parent[lo] = lo; loops++; }
    if (parent[hi] < 0) { parent[hi] = hi; loops++; }
    const ra = root(lo), rb = root(hi);
    if (ra !== rb) { parent[ra] = rb; loops--; }
  }
  return { triangles, vertices, edges: map.size, duplicateDirectedEdges, openEdges, openEdgesOffBorder, boundaryLoops: loops, euler: vertices - map.size + triangles, map };
}

// The source surface, measured once per hierarchy from its leaf clusters.
function reference(h) {
  let ref = references.get(h);
  if (ref !== undefined) return ref;
  const leaves = new Uint32Array(h.leafClusterCount);
  for (let i = 0; i < leaves.length; i++) leaves[i] = i;
  const r = edgeReport(h, leaves, null);
  const borderVertex = new Uint8Array(h.vertexCount);
  const keys = r.map.keys, vals = r.map.vals;
  for (let s = 0; s < keys.length; s++) {
    const key = keys[s];
    if (key < 0) continue;
    const v = vals[s];
    if ((v & 0xffff) + (v >>> 16) !== 1) continue;
    const lo = Math.floor(key / EDGE_KEY_SHIFT), hi = key - lo * EDGE_KEY_SHIFT;
    borderVertex[lo] = 1; borderVertex[hi] = 1;
  }
  ref = Object.freeze({ borderVertex, openEdges: r.openEdges, boundaryLoops: r.boundaryLoops, euler: r.euler, triangles: r.triangles });
  references.set(h, ref);
  return ref;
}

export function checkCutOrThrow(hierarchy, clusterIds) {
  if (!isHierarchy(hierarchy)) fail(ErrorCode.BAD_HIERARCHY, 'H_NOT_HIERARCHY', 'expected a hierarchy made by buildHierarchy() or adoptHierarchy()');
  const h = hierarchy, C = h.clusterCount, G = h.groupCount;
  const bad = (reason, message) => fail(ErrorCode.BAD_ARGUMENT, reason, message);
  const set = cleanTypedArray(clusterIds, Uint32Array, (why) => bad('K_TYPE', `cluster ids must be a plain Uint32Array (${why})`));
  for (let i = 0; i < set.length; i++) {
    if (set[i] >= C) bad('K_RANGE', 'cluster id out of range');
    if (i > 0 && set[i] <= set[i - 1]) bad('K_ORDER', 'cluster ids must be strictly ascending');
  }
  // ---- structure ----
  const refined = new Uint8Array(G);
  const self = h.clusterSelfGroup, par = h.clusterParentGroup;
  for (let i = 0; i < set.length; i++) if (par[set[i]] >= 0) refined[par[set[i]]] = 1;
  // consumers of a group's outputs were made later, so one ascending pass closes the set upwards
  for (let g = 0; g < G; g++) {
    if (!refined[g]) continue;
    for (let c = h.groupOutFirst[g], end = c + h.groupOutCount[g]; c < end; c++) if (par[c] >= 0) refined[par[c]] = 1;
  }
  let missing = 0, extra = 0, k = 0, refinedGroups = 0;
  for (let g = 0; g < G; g++) refinedGroups += refined[g];
  for (let c = 0; c < C; c++) {
    const expected = (self[c] < 0 || !refined[self[c]]) && (par[c] < 0 || refined[par[c]]);
    const present = k < set.length && set[k] === c;
    if (present) k++;
    if (expected && !present) missing++;
    if (!expected && present) extra++;
  }
  // ---- geometry ----
  const ref = reference(h);
  const r = edgeReport(h, set, ref.borderVertex);
  const structureOk = missing === 0 && extra === 0;
  const geometryOk = r.duplicateDirectedEdges === 0 && r.openEdgesOffBorder === 0 && r.boundaryLoops === ref.boundaryLoops && r.euler === ref.euler && (ref.openEdges !== 0 || r.openEdges === 0);
  return Object.freeze({
    valid: structureOk && geometryOk, structureOk, geometryOk,
    clusters: set.length, triangles: r.triangles, refinedGroups,
    missingClusters: missing, extraClusters: extra,
    duplicateDirectedEdges: r.duplicateDirectedEdges, openEdges: r.openEdges, openEdgesOffBorder: r.openEdgesOffBorder,
    boundaryLoops: r.boundaryLoops, euler: r.euler,
    source: Object.freeze({ triangles: ref.triangles, openEdges: ref.openEdges, boundaryLoops: ref.boundaryLoops, euler: ref.euler }),
  });
}

export function checkCut(hierarchy, clusterIds) {
  try {
    return ok(checkCutOrThrow(hierarchy, clusterIds));
  } catch (e) {
    if (e instanceof GeoError) return err(e.code, e.reason, e.message);
    throw e;
  }
}
