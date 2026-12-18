// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — streaming pages.
// Page g (one per group) holds the input clusters of group g: loading it is what allows group g to be
// refined. The last page holds the root clusters and is always resident. Every cluster is in exactly one
// page. A page is self-contained: per cluster its own vertex list (global ids and positions) and 16-bit
// local indices, so the bytes a renderer would have to keep resident are what is counted.
import { ErrorCode, GeoError, fail, ok, err, cleanTypedArray } from './errors.mjs';
import { LIMITS, FORMAT_VERSION } from './limits.mjs';
import { isHierarchy } from './hierarchy.mjs';
import { crc32 } from './crc32.mjs';

// Header (24 bytes, little-endian): magic u32, version u16, reserved u16 (0), pageId u32, clusterCount u32,
// totalBytes u32, crc32 u32. The checksum covers everything except its own field.
export const PAGE_MAGIC = 0x31504c41; // "ALP1"
export const PAGE_HEADER_BYTES = 24;
const CRC_OFFSET = 20;
const pageChecksum = (bytes, n) => crc32(bytes, PAGE_HEADER_BYTES, n, crc32(bytes, 0, CRC_OFFSET));
const CLUSTER_HEADER_BYTES = 8;
const MAX_PAGE_CLUSTERS = 65536;

const clusterBytes = (vertexCount, triangleCount) => CLUSTER_HEADER_BYTES + vertexCount * 16 + ((triangleCount * 6 + 3) & ~3);

const tables = new WeakSet();
export const isPageTable = (value) => typeof value === 'object' && value !== null && tables.has(value);

export function buildPageTable(hierarchy) {
  if (!isHierarchy(hierarchy)) fail(ErrorCode.BAD_HIERARCHY, 'H_NOT_HIERARCHY', 'expected a hierarchy made by buildHierarchy() or adoptHierarchy()');
  const h = hierarchy, G = h.groupCount, P = G + 1;
  if (P > LIMITS.maxPages) fail(ErrorCode.LIMIT_EXCEEDED, 'P_TOO_MANY_PAGES', `more than ${LIMITS.maxPages} pages`);
  const off = h.clusterIndexOffset, vcount = h.clusterVertexCount;
  const pageBytes = new Uint32Array(P), pageTriangles = new Uint32Array(P), pageClusters = new Uint32Array(P);
  let totalBytes = 0;
  for (let p = 0; p < P; p++) {
    const list = p < G ? h.groupChildren.subarray(h.groupChildOffset[p], h.groupChildOffset[p + 1]) : h.rootClusters;
    if (list.length > MAX_PAGE_CLUSTERS) fail(ErrorCode.LIMIT_EXCEEDED, 'P_PAGE_TOO_LARGE', `page ${p} would hold more than ${MAX_PAGE_CLUSTERS} clusters`);
    let bytes = PAGE_HEADER_BYTES, tris = 0;
    for (let k = 0; k < list.length; k++) {
      const c = list[k], t = (off[c + 1] - off[c]) / 3;
      bytes += clusterBytes(vcount[c], t);
      tris += t;
    }
    if (bytes > LIMITS.maxPageBytes) fail(ErrorCode.LIMIT_EXCEEDED, 'P_PAGE_TOO_LARGE', `page ${p} would be larger than ${LIMITS.maxPageBytes} bytes`);
    pageBytes[p] = bytes;
    pageTriangles[p] = tris;
    pageClusters[p] = list.length;
    totalBytes += bytes;
  }
  // page g can only be used while the pages holding the output clusters of g are resident: its parents
  const parentOffset = new Uint32Array(P + 1);
  const parentList = [];
  const seen = new Int32Array(P).fill(-1);
  for (let g = 0; g < G; g++) {
    const start = parentList.length;
    for (let c = h.groupOutFirst[g], end = c + h.groupOutCount[g]; c < end; c++) {
      const q = h.clusterParentGroup[c] >= 0 ? h.clusterParentGroup[c] : G;
      if (seen[q] !== g) { seen[q] = g; parentList.push(q); }
    }
    const part = parentList.slice(start).sort((a, b) => a - b);
    for (let i = 0; i < part.length; i++) parentList[start + i] = part[i];
    parentOffset[g + 1] = parentList.length;
  }
  parentOffset[P] = parentList.length;
  const parents = Uint32Array.from(parentList);
  const childOffset = new Uint32Array(P + 1);
  for (let k = 0; k < parents.length; k++) childOffset[parents[k] + 1]++;
  for (let p = 0; p < P; p++) childOffset[p + 1] += childOffset[p];
  const children = new Uint32Array(parents.length);
  {
    const cursor = childOffset.slice(0, P);
    for (let g = 0; g < P; g++) for (let k = parentOffset[g]; k < parentOffset[g + 1]; k++) children[cursor[parents[k]]++] = g;
  }
  const table = Object.freeze({
    hierarchy: h, pageCount: P, rootPage: G, pageBytes, pageTriangles, pageClusters,
    parentOffset, parents, childOffset, children, totalBytes, totalTriangles: h.indices.length / 3,
  });
  tables.add(table);
  return table;
}

const checkPage = (table, page) => {
  if (!isPageTable(table)) fail(ErrorCode.BAD_ARGUMENT, 'A_TYPE', 'expected a page table made by buildPageTable()');
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 0 || page >= table.pageCount) fail(ErrorCode.BAD_PAGE, 'P_PAGE_RANGE', 'page id out of range');
};

export function pageClusterList(table, page) {
  checkPage(table, page);
  const h = table.hierarchy;
  return page < h.groupCount ? h.groupChildren.subarray(h.groupChildOffset[page], h.groupChildOffset[page + 1]) : h.rootClusters;
}

// Serialises one page. Little-endian by construction (DataView), independent of the host byte order.
export function encodePage(table, page) {
  const list = pageClusterList(table, page);
  const h = table.hierarchy, off = h.clusterIndexOffset, ix = h.indices, pos = h.positions;
  const total = table.pageBytes[page];
  const bytes = new Uint8Array(total);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, PAGE_MAGIC, true);
  dv.setUint16(4, FORMAT_VERSION, true);
  dv.setUint16(6, 0, true);
  dv.setUint32(8, page, true);
  dv.setUint32(12, list.length, true);
  dv.setUint32(16, total, true);
  let w = PAGE_HEADER_BYTES;
  const local = new Map();
  for (let k = 0; k < list.length; k++) {
    const c = list[k], a0 = off[c], a1 = off[c + 1], tc = (a1 - a0) / 3;
    local.clear();
    for (let i = a0; i < a1; i++) if (!local.has(ix[i])) local.set(ix[i], local.size);
    const vc = local.size;
    if (vc !== h.clusterVertexCount[c]) fail(ErrorCode.INTERNAL, 'PAGE_VERTEX_COUNT', 'cluster vertex count changed since the hierarchy was built');
    dv.setUint32(w, c, true);
    dv.setUint16(w + 4, vc, true);
    dv.setUint16(w + 6, tc, true);
    w += CLUSTER_HEADER_BYTES;
    for (const v of local.keys()) { dv.setUint32(w, v, true); w += 4; }
    for (const v of local.keys()) {
      dv.setFloat32(w, pos[v * 3], true); dv.setFloat32(w + 4, pos[v * 3 + 1], true); dv.setFloat32(w + 8, pos[v * 3 + 2], true);
      w += 12;
    }
    for (let i = a0; i < a1; i++) { dv.setUint16(w, local.get(ix[i]), true); w += 2; }
    w = (w + 3) & ~3;
  }
  if (w !== total) fail(ErrorCode.INTERNAL, 'PAGE_SIZE', 'encoded page size differs from the page table');
  dv.setUint32(CRC_OFFSET, pageChecksum(bytes, total), true);
  return bytes;
}

// Parses and fully validates page bytes. Never throws for bad input: returns a frozen Result.
export function decodePage(bytes) {
  try {
    return ok(decodePageOrThrow(bytes));
  } catch (e) {
    if (e instanceof GeoError) return err(e.code, e.reason, e.message);
    throw e;
  }
}

export function decodePageOrThrow(input) {
  const bad = (reason, message) => fail(ErrorCode.BAD_PAGE, reason, message);
  const bytes = cleanTypedArray(input, Uint8Array, (r) => bad('P_TYPE', `page bytes must be a plain Uint8Array (${r})`));
  const n = bytes.length;
  if (n < PAGE_HEADER_BYTES + CLUSTER_HEADER_BYTES) bad('P_TRUNCATED', 'page is shorter than a header');
  if (n > LIMITS.maxPageBytes) bad('P_TOO_LARGE', 'page is larger than the page size limit');
  if (n % 4 !== 0) bad('P_LENGTH', 'page length must be a multiple of 4');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, n);
  if (dv.getUint32(0, true) !== PAGE_MAGIC) bad('P_MAGIC', 'not a page');
  if (dv.getUint16(4, true) !== FORMAT_VERSION) bad('P_VERSION', 'unsupported page version');
  if (dv.getUint16(6, true) !== 0) bad('P_RESERVED', 'reserved header field must be zero');
  const pageId = dv.getUint32(8, true);
  const clusterCount = dv.getUint32(12, true);
  if (dv.getUint32(16, true) !== n) bad('P_LENGTH', 'page length does not match its header');
  if (dv.getUint32(CRC_OFFSET, true) !== pageChecksum(bytes, n)) bad('P_CHECKSUM', 'page checksum mismatch');
  if (clusterCount < 1 || clusterCount > MAX_PAGE_CLUSTERS) bad('P_CLUSTER_COUNT', 'page cluster count out of range');
  const clusters = [];
  let r = PAGE_HEADER_BYTES, triangles = 0, prevId = -1;
  for (let k = 0; k < clusterCount; k++) {
    if (r + CLUSTER_HEADER_BYTES > n) bad('P_TRUNCATED', 'page ends inside a cluster header');
    const clusterId = dv.getUint32(r, true), vc = dv.getUint16(r + 4, true), tc = dv.getUint16(r + 6, true);
    r += CLUSTER_HEADER_BYTES;
    if (clusterId <= prevId) bad('P_CLUSTER_ORDER', 'cluster ids must be strictly ascending');
    prevId = clusterId;
    if (tc < 1 || tc > LIMITS.maxClusterTrianglesCap) bad('P_CLUSTER_SIZE', 'cluster triangle count out of range');
    if (vc < 3 || vc > tc * 3) bad('P_CLUSTER_SIZE', 'cluster vertex count out of range');
    const size = vc * 16 + ((tc * 6 + 3) & ~3);
    if (r + size > n) bad('P_TRUNCATED', 'page ends inside a cluster');
    const vertexIds = new Uint32Array(vc), positions = new Float32Array(vc * 3), indices = new Uint16Array(tc * 3);
    const seen = new Set();
    for (let i = 0; i < vc; i++) {
      const v = dv.getUint32(r + i * 4, true);
      if (v >= LIMITS.maxVertices || seen.has(v)) bad('P_VERTEX_ID', 'cluster vertex ids must be unique and below the vertex cap');
      seen.add(v);
      vertexIds[i] = v;
    }
    r += vc * 4;
    for (let i = 0; i < vc * 3; i++) {
      const x = dv.getFloat32(r + i * 4, true);
      if (!(x >= -LIMITS.maxAbsCoordinate && x <= LIMITS.maxAbsCoordinate)) bad('P_POSITION', 'cluster position is not finite or beyond the cap');
      positions[i] = x;
    }
    r += vc * 12;
    const used = new Uint8Array(vc);
    for (let i = 0; i < tc * 3; i += 3) {
      const a = dv.getUint16(r + i * 2, true), b = dv.getUint16(r + i * 2 + 2, true), c = dv.getUint16(r + i * 2 + 4, true);
      if (a >= vc || b >= vc || c >= vc) bad('P_INDEX_RANGE', 'cluster index beyond its vertex count');
      if (a === b || b === c || a === c) bad('P_DEGENERATE', 'cluster triangle repeats a vertex');
      indices[i] = a; indices[i + 1] = b; indices[i + 2] = c;
      used[a] = 1; used[b] = 1; used[c] = 1;
    }
    for (let i = 0; i < vc; i++) if (!used[i]) bad('P_UNUSED_VERTEX', 'cluster lists a vertex no triangle uses');
    const end = r + tc * 6, padded = (end + 3) & ~3;
    for (let i = end; i < padded; i++) if (bytes[i] !== 0) bad('P_PADDING', 'padding bytes must be zero');
    r = padded;
    triangles += tc;
    clusters.push(Object.freeze({ clusterId, vertexIds, positions, indices }));
  }
  if (r !== n) bad('P_TRAILING', 'page has bytes after its last cluster');
  return Object.freeze({ pageId, clusters: Object.freeze(clusters), triangles, byteLength: n });
}
