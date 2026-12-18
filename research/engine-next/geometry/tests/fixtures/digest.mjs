// Test-side helper (not part of the library): SHA-256 over typed arrays and scalars.
// Bytes are hashed as they sit in memory, so the digests assume a little-endian host.
import { createHash } from 'node:crypto';

export function digestParts(parts) {
  const h = createHash('sha256');
  for (const [name, value] of parts) {
    h.update(`${name}:`);
    if (ArrayBuffer.isView(value)) {
      h.update(`${value.constructor.name}:${value.length}:`);
      h.update(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    } else h.update(`${typeof value}:${String(value)}`);
    h.update(';');
  }
  return h.digest('hex');
}

export const HIERARCHY_ARRAYS = [
  'positions', 'leafSourceTriangle', 'indices', 'clusterIndexOffset', 'clusterSelfGroup', 'clusterParentGroup',
  'clusterLevel', 'clusterVertexCount', 'clusterBounds', 'groupError', 'groupStepError', 'groupSphere',
  'groupChildOffset', 'groupChildren', 'groupOutFirst', 'groupOutCount', 'rootClusters',
];
export const HIERARCHY_COUNTS = ['formatVersion', 'vertexCount', 'sourceTriangleCount', 'clusterCount', 'groupCount', 'leafClusterCount', 'levelCount'];

export function hierarchyDigest(h) {
  const parts = [];
  for (const k of HIERARCHY_COUNTS) parts.push([k, h[k]]);
  for (const k of HIERARCHY_ARRAYS) parts.push([k, h[k]]);
  return digestParts(parts);
}

export const meshDigest = (mesh) => digestParts([['positions', mesh.positions], ['indices', mesh.indices]]);
