// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — minimal end-to-end example.
//   node examples/minimal.mjs
// Prints counts only (no timings), so two runs can be compared byte for byte.
import * as L from '../src/index.mjs';

// 1. a procedural mesh (no external asset), validated
const mesh = L.makeTerrain({ nx: 96, nz: 64, seed: 2678 });
const info = L.validateMesh(mesh);
if (!info.ok) throw new Error(`mesh rejected: ${info.error.reason}`);
console.log(`source: ${mesh.triangleCount} triangles, ${mesh.vertexCount} vertices, ${info.value.borderEdges} border edges`);

// 2. clusters (at most 128 triangles each) and the LOD hierarchy; then verified from the raw arrays
const h = L.buildHierarchy(mesh);
const verified = L.verifyHierarchy(h, { mesh });
if (!verified.ok) throw new Error(`hierarchy rejected: ${verified.error.reason}`);
console.log(`hierarchy: ${h.clusterCount} clusters (${h.leafClusterCount} leaves), ${h.groupCount} groups, ${h.levelCount} levels, ${h.stats.lodTriangles} triangles over all levels`);

// 3. selection for a view: screen-space error threshold in pixels, frustum and normal-cone culling
const view = L.createView({ position: [300, 260, 700], forward: [0.2, -0.45, -1], near: 1, far: 20000, viewportHeight: 1080 });
const selector = L.createSelector(h);
for (const errorThresholdPx of [1, 4, 16]) {
  const cut = selector.select(view, { errorThresholdPx, frustumCull: false });
  const check = L.checkCut(h, cut.clusters); // no overlap, no hole
  const drawn = selector.select(view, { errorThresholdPx, coneCull: true });
  console.log(`threshold ${errorThresholdPx} px: cut ${cut.triangles} triangles in ${cut.clusters.length} clusters (valid: ${check.ok && check.value.valid}); after culling ${drawn.triangles} triangles (frustum -${drawn.culledFrustum}, cone -${drawn.culledCone} clusters)`);
}

// 4. streaming with a byte budget: pages are loaded on demand; when the budget is short the parent level is used
const table = L.buildPageTable(h);
const cache = L.createStreamingCache(table, { budgetBytes: Math.floor(table.totalBytes * 0.3), loader: (page) => L.encodePage(table, page) });
const scene = L.createScene(h);
let frame;
for (let i = 0; i < 12; i++) frame = scene.select(view, { errorThresholdPx: 1, cache });
const full = scene.select(view, { errorThresholdPx: 1 });
const s = cache.stats();
console.log(`streaming: ${table.pageCount} pages, ${table.totalBytes} bytes in all, budget ${s.budgetBytes}`);
console.log(`  after 12 frames: resident ${s.residentBytes} bytes in ${s.residentPages} pages (${s.residentTriangles} triangles), peak held ${s.peakHeldBytes}`);
console.log(`  loads ${s.loads}, evictions ${s.evictions}, hits ${s.hits}, denied by budget ${s.deniedOverBudget}, failed loads ${s.loadFailures}`);
console.log(`  selected ${frame.triangles} triangles (with everything resident it would be ${full.triangles})`);

// 5. bad input is refused with a reason
const bad = L.createMesh(new Float32Array([0, 0, 0, 1, 0, 0, NaN, 0, 1]), new Uint32Array([0, 1, 2]));
console.log(`a mesh with NaN: ${L.validateMesh(bad).error.reason}`);
console.log(`a truncated page: ${L.decodePage(L.encodePage(table, 0).subarray(0, 40)).error.reason}`);
console.log(`a request for a page that does not exist: ${(cache.beginFrame(), cache.request(table.pageCount + 5, 1).reason)}`);
cache.endFrame();
