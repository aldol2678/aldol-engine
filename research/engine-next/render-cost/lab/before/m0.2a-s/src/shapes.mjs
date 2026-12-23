// M0.2A-S — unit primitive meshes for the WebGL2 adapter. Each shape is a non-indexed triangle
// list of interleaved [px, py, pz, nx, ny, nz] floats, centred on the origin, about one unit in size.
// Pure data generation: no GL, no clock, no randomness.

function pushTri(out, a, b, c, n) {
  out.push(a[0], a[1], a[2], n[0], n[1], n[2], b[0], b[1], b[2], n[0], n[1], n[2], c[0], c[1], c[2], n[0], n[1], n[2]);
}

function faceNormal(a, b, c) {
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
  const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  const l = Math.hypot(nx, ny, nz) || 1;
  return [nx / l, ny / l, nz / l];
}

function flatTri(out, a, b, c) {
  pushTri(out, a, b, c, faceNormal(a, b, c));
}

// Unit cube, -0.5..0.5 on every axis.
function box() {
  const out = [];
  const h = 0.5;
  const faces = [
    [[h, -h, -h], [h, h, -h], [h, h, h], [h, -h, h]],
    [[-h, -h, h], [-h, h, h], [-h, h, -h], [-h, -h, -h]],
    [[-h, h, -h], [-h, h, h], [h, h, h], [h, h, -h]],
    [[-h, -h, h], [-h, -h, -h], [h, -h, -h], [h, -h, h]],
    [[-h, -h, h], [h, -h, h], [h, h, h], [-h, h, h]],
    [[h, -h, -h], [-h, -h, -h], [-h, h, -h], [h, h, -h]],
  ];
  for (const [a, b, c, d] of faces) {
    flatTri(out, a, b, c);
    flatTri(out, a, c, d);
  }
  return out;
}

// Unit square in the XZ plane (y = 0), facing +Y.
function quad() {
  const out = [];
  const h = 0.5;
  const n = [0, 1, 0];
  pushTri(out, [-h, 0, -h], [-h, 0, h], [h, 0, h], n);
  pushTri(out, [-h, 0, -h], [h, 0, h], [h, 0, -h], n);
  return out;
}

// Unit-radius disc in the XZ plane, facing +Y.
function disc(segments) {
  const out = [];
  const n = [0, 1, 0];
  for (let i = 0; i < segments; i++) {
    const a0 = (i / segments) * Math.PI * 2;
    const a1 = ((i + 1) / segments) * Math.PI * 2;
    pushTri(out, [0, 0, 0], [Math.cos(a1), 0, -Math.sin(a1)], [Math.cos(a0), 0, -Math.sin(a0)], n);
  }
  return out;
}

// Cone: base radius 1 at y = -0.5, apex at y = +0.5 (like THREE.ConeGeometry(1, 1, n)).
function cone(segments) {
  const out = [];
  const apex = [0, 0.5, 0];
  for (let i = 0; i < segments; i++) {
    const a0 = (i / segments) * Math.PI * 2;
    const a1 = ((i + 1) / segments) * Math.PI * 2;
    const p0 = [Math.sin(a0), -0.5, Math.cos(a0)];
    const p1 = [Math.sin(a1), -0.5, Math.cos(a1)];
    flatTri(out, p0, p1, apex);
    flatTri(out, [0, -0.5, 0], p1, p0);
  }
  return out;
}

// Cylinder: radius 1, height 1, centred.
function cylinder(segments) {
  const out = [];
  for (let i = 0; i < segments; i++) {
    const a0 = (i / segments) * Math.PI * 2;
    const a1 = ((i + 1) / segments) * Math.PI * 2;
    const b0 = [Math.sin(a0), -0.5, Math.cos(a0)];
    const b1 = [Math.sin(a1), -0.5, Math.cos(a1)];
    const t0 = [Math.sin(a0), 0.5, Math.cos(a0)];
    const t1 = [Math.sin(a1), 0.5, Math.cos(a1)];
    const n0 = [Math.sin(a0), 0, Math.cos(a0)];
    const n1 = [Math.sin(a1), 0, Math.cos(a1)];
    out.push(...b0, ...n0, ...b1, ...n1, ...t1, ...n1);
    out.push(...b0, ...n0, ...t1, ...n1, ...t0, ...n0);
    pushTri(out, [0, 0.5, 0], t0, t1, [0, 1, 0]);
    pushTri(out, [0, -0.5, 0], b1, b0, [0, -1, 0]);
  }
  return out;
}

// UV sphere, radius 1, smooth normals.
function sphere(rings, segments) {
  const out = [];
  const pt = (r, s) => {
    const th = (r / rings) * Math.PI;
    const ph = (s / segments) * Math.PI * 2;
    return [Math.sin(th) * Math.sin(ph), Math.cos(th), Math.sin(th) * Math.cos(ph)];
  };
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < segments; s++) {
      const a = pt(r, s), b = pt(r + 1, s), c = pt(r + 1, s + 1), d = pt(r, s + 1);
      out.push(...a, ...a, ...b, ...b, ...c, ...c);
      out.push(...a, ...a, ...c, ...c, ...d, ...d);
    }
  }
  return out;
}

// Octahedron, radius 1.
function octahedron() {
  const out = [];
  const v = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  const f = [[0, 2, 4], [0, 4, 3], [0, 3, 5], [0, 5, 2], [1, 2, 5], [1, 5, 3], [1, 3, 4], [1, 4, 2]];
  for (const [a, b, c] of f) flatTri(out, v[a], v[b], v[c]);
  return out;
}

export const SHAPE_NAMES = Object.freeze(['box', 'quad', 'disc', 'cone4', 'cone8', 'cyl6', 'cyl8', 'sphere', 'octa']);

/** Returns { name: Float32Array } for every shape. */
export function buildShapes() {
  return Object.freeze({
    box: new Float32Array(box()),
    quad: new Float32Array(quad()),
    disc: new Float32Array(disc(16)),
    cone4: new Float32Array(cone(4)),
    cone8: new Float32Array(cone(8)),
    cyl6: new Float32Array(cylinder(6)),
    cyl8: new Float32Array(cylinder(8)),
    sphere: new Float32Array(sphere(8, 12)),
    octa: new Float32Array(octahedron()),
  });
}
