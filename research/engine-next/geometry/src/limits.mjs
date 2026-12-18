// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — numeric limits. Proposed lab values, not adopted engine limits.

export const FORMAT_VERSION = 1;
export const LAB_VERSION = '1.0.0-lab';

export const LIMITS = Object.freeze({
  // An undirected edge (lo, hi) is keyed as lo * 2^26 + hi, which is exact in a double only below these caps.
  maxVertices: 67108864, // 2^26
  maxTriangles: 134217728, // 2^27
  maxAbsCoordinate: 1e9,
  // A triangle is degenerate when area^2 <= degenerateRel^2 * (longest edge)^4, i.e. sin(angle) is below float32 noise.
  degenerateRel: 1e-9,
  minClusterTriangles: 8,
  maxClusterTrianglesCap: 256,
  maxGroupClustersCap: 64,
  maxInstances: 1048576,
  maxPages: 16777216,
  maxPageBytes: 16777216,
});

export const EDGE_KEY_SHIFT = 67108864; // 2^26

// Conservative padding applied to every stored bound so float rounding can never make it too small.
export const BOUND_EPS_REL = 1e-9;
