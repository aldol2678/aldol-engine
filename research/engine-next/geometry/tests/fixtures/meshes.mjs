// Shared procedural test meshes (fixed seeds, no external assets) and memoised hierarchies.
import * as L from '../../src/index.mjs';

export const MESH_MAKERS = Object.freeze({
  grid: () => L.makeGrid({ nx: 32, nz: 32, sizeX: 320, sizeZ: 320 }),
  terrain: () => L.makeTerrain({ nx: 64, nz: 64, sizeX: 1000, sizeZ: 1000, amplitude: 120 }),
  sphere: () => L.makeSphere({ n: 24, radius: 100 }),
  roughSphere: () => L.makeSphere({ n: 40, radius: 100, roughness: 0.15 }),
  building: () => L.makeBuilding({ seed: 7 }),
  terrainLarge: () => L.makeTerrain({ nx: 256, nz: 256, sizeX: 4000, sizeZ: 4000, amplitude: 300 }),
});

export const SMALL = Object.freeze(['grid', 'terrain', 'sphere', 'roughSphere', 'building']);
export const CLOSED = Object.freeze(['sphere', 'roughSphere', 'building']);

const cache = new Map();
export function fixture(name) {
  let f = cache.get(name);
  if (f === undefined) {
    const mesh = MESH_MAKERS[name]();
    f = Object.freeze({ name, mesh, hierarchy: L.buildHierarchy(mesh) });
    cache.set(name, f);
  }
  return f;
}

// Camera positions around a hierarchy: `count` deterministic views at mixed distances and directions.
export function viewsAround(h, count, seed = 99) {
  const a = h.aabb, cx = (a[0] + a[3]) / 2, cy = (a[1] + a[4]) / 2, cz = (a[2] + a[5]) / 2;
  const size = Math.max(a[3] - a[0], a[4] - a[1], a[5] - a[2]);
  const rng = L.makeRng(seed);
  const out = [];
  for (let i = 0; i < count; i++) {
    const dist = size * (0.05 + 3 * rng.float());
    const d = [rng.float() * 2 - 1, rng.float() * 2 - 1, rng.float() * 2 - 1];
    const dl = Math.hypot(d[0], d[1], d[2]) || 1;
    const eye = [cx + (d[0] / dl) * dist, cy + Math.abs(d[1] / dl) * dist, cz + (d[2] / dl) * dist];
    const j = [(rng.float() - 0.5) * size * 0.5, (rng.float() - 0.5) * size * 0.2, (rng.float() - 0.5) * size * 0.5];
    const forward = [cx + j[0] - eye[0], cy + j[1] - eye[1], cz + j[2] - eye[2]];
    out.push({ eye, view: L.createView({ position: eye, forward, up: [0.01, 1, 0.02], near: size * 1e-3, far: size * 20 }), size });
  }
  return out;
}

// ---- special shapes built on the test side ------------------------------------------------------------
export function mergeMeshes(a, b, shift = [0, 0, 0]) {
  const positions = new Float32Array(a.positions.length + b.positions.length);
  positions.set(a.positions);
  for (let i = 0; i < b.positions.length; i++) positions[a.positions.length + i] = b.positions[i] + shift[i % 3];
  const indices = new Uint32Array(a.indices.length + b.indices.length);
  indices.set(a.indices);
  for (let i = 0; i < b.indices.length; i++) indices[a.indices.length + i] = b.indices[i] + a.vertexCount;
  return L.createMesh(positions, indices);
}

export const SPECIAL_MAKERS = Object.freeze({
  singleTriangle: () => L.createMesh(new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, -1]), new Uint32Array([0, 1, 2])),
  tetrahedron: () => L.createMesh(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]), new Uint32Array([0, 2, 1, 0, 1, 3, 1, 2, 3, 0, 3, 2])),
  twoSpheres: () => mergeMeshes(L.makeSphere({ n: 12, radius: 50 }), L.makeSphere({ n: 10, radius: 40, roughness: 0.1 }), [300, 20, -40]),
  // a terrain with a rectangular hole: two border loops; the removed block leaves unreferenced vertices
  terrainWithHole: () => {
    const g = L.makeTerrain({ nx: 48, nz: 48, sizeX: 480, sizeZ: 480, amplitude: 30 });
    const keep = [];
    for (let t = 0; t < g.triangleCount; t++) {
      const cell = t >> 1, cx = cell % 48, cz = Math.floor(cell / 48);
      if (cx >= 18 && cx < 30 && cz >= 20 && cz < 28) continue;
      keep.push(g.indices[t * 3], g.indices[t * 3 + 1], g.indices[t * 3 + 2]);
    }
    return L.createMesh(g.positions, Uint32Array.from(keep));
  },
  strip: () => L.makeGrid({ nx: 600, nz: 1, sizeX: 600, sizeZ: 1 }),
  coarseSphere: () => L.makeSphere({ n: 3, radius: 10 }),
});
