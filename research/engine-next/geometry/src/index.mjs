// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — public entry point.
// WORKING / NON-CANONICAL / Gate A research only. CPU reference implementation; no GPU, no browser, no assets.
export { LAB_VERSION, FORMAT_VERSION, LIMITS } from './limits.mjs';
export { ErrorCode, GeoError } from './errors.mjs';
export { createMesh, isMesh, validateMesh, validateMeshOrThrow } from './mesh.mjs';
export { makeRng, makeGrid, makeTerrain, makeSphere, makeBuilding } from './procedural.mjs';
export { buildHierarchy, isHierarchy, HIERARCHY_DEFAULTS, BOUNDS_STRIDE } from './hierarchy.mjs';
export { CONE_DISABLED } from './cluster.mjs';
export { verifyHierarchy, verifyHierarchyOrThrow, adoptHierarchy } from './verify.mjs';
export { createView, createTransform, IDENTITY_TRANSFORM } from './camera.mjs';
export { createSelector } from './select.mjs';
export { checkCut, checkCutOrThrow } from './cutcheck.mjs';
export { buildPageTable, isPageTable, pageClusterList, encodePage, decodePage, decodePageOrThrow, PAGE_MAGIC, PAGE_HEADER_BYTES } from './pages.mjs';
export { createStreamingCache, isStreamingCache, RequestStatus } from './cache.mjs';
export { createScene } from './scene.mjs';
