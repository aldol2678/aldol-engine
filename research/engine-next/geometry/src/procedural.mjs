// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — fixed-seed procedural test meshes. No external assets.
// Only + - * / and Math.sqrt on doubles plus 32-bit integer mixing: no trigonometry, no Math.random,
// so the output does not depend on a platform math library. This PRNG is local to the lab and is
// unrelated to the engine's simulation RNG stream (src/core/rng.js in the product), which is never touched.
import { ErrorCode, fail, readOptions, intOption, numOption } from './errors.mjs';
import { createMesh } from './mesh.mjs';
import { LIMITS } from './limits.mjs';

const mix32 = (h) => {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
};

// sfc32 seeded through an integer mixer. u32() -> uint32, float() -> [0, 1) with 24 random bits.
export function makeRng(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) fail(ErrorCode.BAD_ARGUMENT, 'A_SEED', 'seed must be a uint32');
  let a = mix32(seed ^ 0x9e3779b9);
  let b = mix32(a ^ 0x243f6a88);
  let c = mix32(b ^ 0xb7e15162);
  let d = 1;
  const u32 = () => {
    a |= 0; b |= 0; c |= 0; d |= 0;
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    return t >>> 0;
  };
  for (let i = 0; i < 12; i++) u32();
  const int = (n) => {
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 4294967296) fail(ErrorCode.BAD_ARGUMENT, 'A_RANGE', 'int(n) needs an integer n in [1, 2^32]');
    return u32() % n;
  };
  return Object.freeze({ u32, float: () => (u32() >>> 8) / 16777216, int });
}

const lattice2 = (ix, iz, seed) => mix32(Math.imul(ix | 0, 0x27d4eb2d) ^ Math.imul(iz | 0, 0x165667b1) ^ seed) / 4294967296;
const lattice3 = (ix, iy, iz, seed) =>
  mix32(Math.imul(ix | 0, 0x27d4eb2d) ^ Math.imul(iy | 0, 0x165667b1) ^ Math.imul(iz | 0, 0x9e3779b1) ^ seed) / 4294967296;
const smooth = (t) => t * t * (3 - 2 * t);

function valueNoise2(x, z, seed) {
  const x0 = Math.floor(x), z0 = Math.floor(z);
  const tx = smooth(x - x0), tz = smooth(z - z0);
  const a = lattice2(x0, z0, seed), b = lattice2(x0 + 1, z0, seed);
  const c = lattice2(x0, z0 + 1, seed), d = lattice2(x0 + 1, z0 + 1, seed);
  const ab = a + (b - a) * tx, cd = c + (d - c) * tx;
  return ab + (cd - ab) * tz;
}

function valueNoise3(x, y, z, seed) {
  const x0 = Math.floor(x), y0 = Math.floor(y), z0 = Math.floor(z);
  const tx = smooth(x - x0), ty = smooth(y - y0), tz = smooth(z - z0);
  const l = (i, j, k) => lattice3(x0 + i, y0 + j, z0 + k, seed);
  const x00 = l(0, 0, 0) + (l(1, 0, 0) - l(0, 0, 0)) * tx, x10 = l(0, 1, 0) + (l(1, 1, 0) - l(0, 1, 0)) * tx;
  const x01 = l(0, 0, 1) + (l(1, 0, 1) - l(0, 0, 1)) * tx, x11 = l(0, 1, 1) + (l(1, 1, 1) - l(0, 1, 1)) * tx;
  const y0v = x00 + (x10 - x00) * ty, y1v = x01 + (x11 - x01) * ty;
  return y0v + (y1v - y0v) * tz;
}

function checkTriangleBudget(triangles, vertices) {
  if (triangles > LIMITS.maxTriangles) fail(ErrorCode.LIMIT_EXCEEDED, 'M_TOO_MANY_TRIANGLES', 'procedural mesh would exceed the triangle cap');
  if (vertices > LIMITS.maxVertices) fail(ErrorCode.LIMIT_EXCEEDED, 'M_TOO_MANY_VERTICES', 'procedural mesh would exceed the vertex cap');
}

// ---- grid / terrain -----------------------------------------------------------------------------
// (nx+1) x (nz+1) vertices, 2*nx*nz triangles, +Y normals, alternating quad diagonals.
function heightfield(nx, nz, sizeX, sizeZ, heightAt) {
  const V = (nx + 1) * (nz + 1);
  const T = 2 * nx * nz;
  checkTriangleBudget(T, V);
  const positions = new Float32Array(V * 3);
  const indices = new Uint32Array(T * 3);
  let p = 0;
  for (let j = 0; j <= nz; j++) {
    const z = -sizeZ / 2 + (sizeZ * j) / nz;
    for (let i = 0; i <= nx; i++) {
      const x = -sizeX / 2 + (sizeX * i) / nx;
      positions[p++] = x;
      positions[p++] = heightAt(x, z, i, j);
      positions[p++] = z;
    }
  }
  let q = 0;
  const row = nx + 1;
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const v00 = j * row + i, v10 = v00 + 1, v01 = v00 + row, v11 = v01 + 1;
      if (((i + j) & 1) === 0) {
        indices[q++] = v00; indices[q++] = v01; indices[q++] = v10;
        indices[q++] = v10; indices[q++] = v01; indices[q++] = v11;
      } else {
        indices[q++] = v00; indices[q++] = v01; indices[q++] = v11;
        indices[q++] = v00; indices[q++] = v11; indices[q++] = v10;
      }
    }
  }
  return createMesh(positions, indices);
}

export function makeGrid(options) {
  const o = readOptions(options, ['nx', 'nz', 'sizeX', 'sizeZ'], 'makeGrid options');
  const nx = intOption(o, 'nx', 16, 1, 16384), nz = intOption(o, 'nz', 16, 1, 16384);
  const sizeX = numOption(o, 'sizeX', nx, 1e-3, 1e6), sizeZ = numOption(o, 'sizeZ', nz, 1e-3, 1e6);
  return heightfield(nx, nz, sizeX, sizeZ, () => 0);
}

// Fractal value-noise terrain. featureCells = number of base noise cells across the X extent.
export function makeTerrain(options) {
  const o = readOptions(options, ['nx', 'nz', 'sizeX', 'sizeZ', 'seed', 'amplitude', 'octaves', 'featureCells'], 'makeTerrain options');
  const nx = intOption(o, 'nx', 64, 1, 16384), nz = intOption(o, 'nz', 64, 1, 16384);
  const sizeX = numOption(o, 'sizeX', 1000, 1e-3, 1e6), sizeZ = numOption(o, 'sizeZ', (1000 * nz) / nx, 1e-3, 1e6);
  const seed = intOption(o, 'seed', 2678, 0, 0xffffffff);
  const amplitude = numOption(o, 'amplitude', sizeX * 0.06, 0, 1e6);
  const octaves = intOption(o, 'octaves', 6, 1, 12);
  const featureCells = numOption(o, 'featureCells', 6, 0.25, 4096);
  const f0 = featureCells / sizeX;
  return heightfield(nx, nz, sizeX, sizeZ, (x, z) => {
    let h = 0, amp = amplitude, f = f0;
    for (let k = 0; k < octaves; k++) {
      h += amp * (2 * valueNoise2(x * f + 1024.5, z * f + 1024.5, (seed + k * 0x9e3779b1) >>> 0) - 1);
      amp *= 0.5;
      f *= 2;
    }
    return h;
  });
}

// ---- closed box lattice (shared by sphere and building) --------------------------------------------
// Surface lattice points of an (nx, ny, nz) box, each mapped through place(i, j, k, out). Shared edge and
// corner points get one vertex id, so the result is a closed 2-manifold with 4*(nx*ny + ny*nz + nz*nx) triangles.
function boxLattice(nx, ny, nz, place) {
  const T = 4 * (nx * ny + ny * nz + nz * nx);
  const V = 2 * (nx * ny + ny * nz + nz * nx) + 2;
  checkTriangleBudget(T, V);
  const positions = new Float32Array(V * 3);
  const indices = new Uint32Array(T * 3);
  const ids = new Map();
  const sy = ny + 1, sz = nz + 1;
  const tmp = [0, 0, 0];
  let vcount = 0;
  const vid = (i, j, k) => {
    const key = (i * sy + j) * sz + k;
    let id = ids.get(key);
    if (id === undefined) {
      id = vcount++;
      ids.set(key, id);
      place(i, j, k, tmp);
      positions[id * 3] = tmp[0]; positions[id * 3 + 1] = tmp[1]; positions[id * 3 + 2] = tmp[2];
    }
    return id;
  };
  const n = [nx, ny, nz];
  let q = 0;
  for (let axis = 0; axis < 3; axis++) {
    const ua = (axis + 1) % 3, va = (axis + 2) % 3; // e_u x e_v = +e_axis
    for (let side = 0; side < 2; side++) {
      const c = [0, 0, 0];
      c[axis] = side === 1 ? n[axis] : 0;
      const at = (u, v) => { c[ua] = u; c[va] = v; return vid(c[0], c[1], c[2]); };
      for (let v = 0; v < n[va]; v++) {
        for (let u = 0; u < n[ua]; u++) {
          const a = at(u, v), b = at(u + 1, v), cc = at(u, v + 1), d = at(u + 1, v + 1);
          if (side === 1) {
            indices[q++] = a; indices[q++] = b; indices[q++] = cc;
            indices[q++] = b; indices[q++] = d; indices[q++] = cc;
          } else {
            indices[q++] = a; indices[q++] = cc; indices[q++] = b;
            indices[q++] = b; indices[q++] = cc; indices[q++] = d;
          }
        }
      }
    }
  }
  if (vcount !== V || q !== T * 3) fail(ErrorCode.INTERNAL, 'BOX_LATTICE_COUNT', 'box lattice bookkeeping is inconsistent');
  return createMesh(positions, indices);
}

// Cube-sphere: 12*n*n triangles. roughness > 0 displaces the radius with 3D value noise (still closed).
export function makeSphere(options) {
  const o = readOptions(options, ['n', 'radius', 'seed', 'roughness', 'featureCells'], 'makeSphere options');
  const n = intOption(o, 'n', 16, 1, 4096);
  const radius = numOption(o, 'radius', 100, 1e-3, 1e6);
  const seed = intOption(o, 'seed', 2678, 0, 0xffffffff);
  const roughness = numOption(o, 'roughness', 0, 0, 0.45);
  const featureCells = numOption(o, 'featureCells', 3, 0.25, 256);
  return boxLattice(n, n, n, (i, j, k, out) => {
    const x = (2 * i) / n - 1, y = (2 * j) / n - 1, z = (2 * k) / n - 1;
    const inv = 1 / Math.sqrt(x * x + y * y + z * z);
    const dx = x * inv, dy = y * inv, dz = z * inv;
    let r = radius;
    if (roughness > 0) {
      let h = 0, amp = 1, f = featureCells;
      for (let oc = 0; oc < 4; oc++) {
        h += amp * (2 * valueNoise3(dx * f + 64.5, dy * f + 64.5, dz * f + 64.5, (seed + oc * 0x9e3779b1) >>> 0) - 1);
        amp *= 0.5;
        f *= 2;
      }
      r = radius * (1 + roughness * 0.5 * h);
    }
    out[0] = dx * r; out[1] = dy * r; out[2] = dz * r;
  });
}

// A closed building shell: a (width, height, depth) box whose four facades carry inset windows per bay/floor
// and whose roof carries raised blocks. Only points strictly inside a face are displaced, along that face's
// normal, so shared edges stay put and the mesh stays a closed 2-manifold. `seed` selects the variant.
export function makeBuilding(options) {
  const o = readOptions(options, ['seed', 'bays', 'floors', 'segmentsPerBay', 'segmentsPerFloor', 'width', 'height', 'depth'], 'makeBuilding options');
  const seed = intOption(o, 'seed', 1, 0, 0xffffffff);
  const bays = intOption(o, 'bays', 6, 1, 256);
  const floors = intOption(o, 'floors', 10, 1, 512);
  const spb = intOption(o, 'segmentsPerBay', 8, 4, 64);
  const spf = intOption(o, 'segmentsPerFloor', 8, 4, 64);
  const width = numOption(o, 'width', bays * 4, 1e-3, 1e5);
  const depth = numOption(o, 'depth', bays * 4, 1e-3, 1e5);
  const height = numOption(o, 'height', floors * 3.5, 1e-3, 1e5);
  const nx = bays * spb, nz = bays * spb, ny = floors * spf;
  const rng = makeRng(seed);
  const inset = 0.12 + 0.18 * rng.float(); // window depth
  const wLo = 1 + rng.int(Math.max(1, (spb >> 1) - 1)), wHi = spb - wLo; // window columns inside a bay
  const hLo = 1 + rng.int(Math.max(1, (spf >> 1) - 1)), hHi = spf - hLo; // window rows inside a floor
  const sill = 0.04 + 0.08 * rng.float(); // every floor line protrudes a little
  const roofSeed = rng.u32();
  const roofCell = Math.max(2, spb >> 1);
  const roofHeight = 0.6 + 1.4 * rng.float();
  const facade = (a, b) => {
    // a: lattice index along the facade (bay direction), b: lattice index up the facade
    const ca = a % spb, cb = b % spf;
    if (ca > wLo && ca < wHi && cb > hLo && cb < hHi) return -inset;
    if (cb === 0) return sill;
    return 0;
  };
  return boxLattice(nx, ny, nz, (i, j, k, out) => {
    let x = (width * i) / nx - width / 2, y = (height * j) / ny, z = (depth * k) / nz - depth / 2;
    const onX = i === 0 || i === nx, onY = j === 0 || j === ny, onZ = k === 0 || k === nz;
    const faces = (onX ? 1 : 0) + (onY ? 1 : 0) + (onZ ? 1 : 0);
    if (faces === 1) {
      if (onX) x += (i === 0 ? -1 : 1) * facade(k, j);
      else if (onZ) z += (k === 0 ? -1 : 1) * facade(i, j);
      else if (j === ny) {
        const cx = Math.floor(i / roofCell), cz = Math.floor(k / roofCell);
        const inside = i % roofCell !== 0 && k % roofCell !== 0;
        if (inside && lattice2(cx, cz, roofSeed) < 0.3) y += roofHeight * (0.5 + lattice2(cz, cx, roofSeed ^ 0x5bd1e995));
      }
    }
    out[0] = x; out[1] = y; out[2] = z;
  });
}
