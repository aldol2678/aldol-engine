// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — view (camera + frustum) and instance transform.
// Trig-free on purpose: the field of view is given as cot(fovY / 2), a rotation as a 3x3 matrix.
// Validated data lives in module-private records; the frozen objects handed out are only handles.
import { ErrorCode, fail, readOptions, readList } from './errors.mjs';

const MAX_DISTANCE = 1e12;
const views = new WeakMap();
const transforms = new WeakMap();

const badCamera = (reason, message) => fail(ErrorCode.BAD_CAMERA, reason, message);

function vec3(value, def, what, limit) {
  if (value === undefined) return def;
  const list = readList(value, 3);
  if (list === null) badCamera('C_VECTOR', `${what} must be an array of 3 numbers`);
  const x = list[0], y = list[1], z = list[2];
  if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number' || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) badCamera('C_NONFINITE', `${what} must hold finite numbers`);
  if (Math.abs(x) > limit || Math.abs(y) > limit || Math.abs(z) > limit) badCamera('C_RANGE', `${what} is beyond ${limit}`);
  return [x, y, z];
}

const camNum = (o, key, def, min, max) => {
  const v = o[key] === undefined ? def : o[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) badCamera('C_NONFINITE', `${key} must be a finite number`);
  if (v < min || v > max) badCamera('C_RANGE', `${key} must be in [${min}, ${max}]`);
  return v;
};

// options: position, forward, up (default +Y), cotHalfFovY (default cot 30 deg), aspect (16/9),
//          near (0.1), far (1e6), viewportHeight in pixels (1080).
export function createView(options) {
  const o = readOptions(options, ['position', 'forward', 'up', 'cotHalfFovY', 'aspect', 'near', 'far', 'viewportHeight'], 'createView options');
  const p = vec3(o.position, [0, 0, 0], 'position', MAX_DISTANCE);
  const fw = vec3(o.forward, [0, 0, -1], 'forward', MAX_DISTANCE);
  const upIn = vec3(o.up, [0, 1, 0], 'up', MAX_DISTANCE);
  const cot = camNum(o, 'cotHalfFovY', 1.7320508075688772, 1e-3, 1e3);
  const aspect = camNum(o, 'aspect', 16 / 9, 1e-3, 1e3);
  const near = camNum(o, 'near', 0.1, 1e-6, 1e9);
  const far = camNum(o, 'far', 1e6, 1e-6, MAX_DISTANCE);
  const viewportHeight = camNum(o, 'viewportHeight', 1080, 1, 65536);
  if (!(far > near)) badCamera('C_RANGE', 'far must be greater than near');

  const fl = Math.sqrt(fw[0] * fw[0] + fw[1] * fw[1] + fw[2] * fw[2]);
  if (!(fl > 1e-12)) badCamera('C_FORWARD', 'forward must not be the zero vector');
  const f = [fw[0] / fl, fw[1] / fl, fw[2] / fl];
  const ul = Math.sqrt(upIn[0] * upIn[0] + upIn[1] * upIn[1] + upIn[2] * upIn[2]);
  if (!(ul > 1e-12)) badCamera('C_UP', 'up must not be the zero vector');
  let r = [f[1] * upIn[2] - f[2] * upIn[1], f[2] * upIn[0] - f[0] * upIn[2], f[0] * upIn[1] - f[1] * upIn[0]];
  const rl = Math.sqrt(r[0] * r[0] + r[1] * r[1] + r[2] * r[2]);
  if (!(rl > 1e-9 * ul)) badCamera('C_UP', 'up must not be parallel to forward');
  r = [r[0] / rl, r[1] / rl, r[2] / rl];
  const u = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];

  // six planes with inward unit normals: n . x + d >= 0 inside. Order: near, far, left, right, bottom, top.
  const planes = new Float64Array(24);
  const setPlane = (i, nx, ny, nz, through) => {
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
    nx /= l; ny /= l; nz /= l;
    planes[i * 4] = nx; planes[i * 4 + 1] = ny; planes[i * 4 + 2] = nz;
    planes[i * 4 + 3] = -(nx * through[0] + ny * through[1] + nz * through[2]);
  };
  const kx = cot / aspect, ky = cot;
  setPlane(0, f[0], f[1], f[2], [p[0] + f[0] * near, p[1] + f[1] * near, p[2] + f[2] * near]);
  setPlane(1, -f[0], -f[1], -f[2], [p[0] + f[0] * far, p[1] + f[1] * far, p[2] + f[2] * far]);
  setPlane(2, f[0] + kx * r[0], f[1] + kx * r[1], f[2] + kx * r[2], p);
  setPlane(3, f[0] - kx * r[0], f[1] - kx * r[1], f[2] - kx * r[2], p);
  setPlane(4, f[0] + ky * u[0], f[1] + ky * u[1], f[2] + ky * u[2], p);
  setPlane(5, f[0] - ky * u[0], f[1] - ky * u[1], f[2] - ky * u[2], p);

  const record = { px: p[0], py: p[1], pz: p[2], near, far, projScale: (viewportHeight * cot) / 2, planes };
  const handle = Object.freeze({
    position: Object.freeze(p), forward: Object.freeze(f), right: Object.freeze(r), up: Object.freeze(u),
    cotHalfFovY: cot, aspect, near, far, viewportHeight, projScale: record.projScale,
    planes: Object.freeze(Array.from(planes)),
  });
  views.set(handle, record);
  return handle;
}

// options: rotation (9 numbers, row-major, orthonormal with determinant +1), scale (> 0, uniform), translation.
// world = scale * rotation * local + translation.
export function createTransform(options) {
  const o = readOptions(options, ['rotation', 'scale', 'translation'], 'createTransform options');
  const t = vec3(o.translation, [0, 0, 0], 'translation', MAX_DISTANCE);
  const s = camNum(o, 'scale', 1, 1e-6, 1e6);
  let m = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  if (o.rotation !== undefined) {
    m = readList(o.rotation, 9);
    if (m === null) badCamera('C_ROTATION', 'rotation must be an array of 9 numbers');
    for (const v of m) if (typeof v !== 'number' || !Number.isFinite(v)) badCamera('C_NONFINITE', 'rotation must hold finite numbers');
    const dot = (a, b) => m[a] * m[b] + m[a + 1] * m[b + 1] + m[a + 2] * m[b + 2];
    const tol = 1e-6;
    if (Math.abs(dot(0, 0) - 1) > tol || Math.abs(dot(3, 3) - 1) > tol || Math.abs(dot(6, 6) - 1) > tol || Math.abs(dot(0, 3)) > tol || Math.abs(dot(0, 6)) > tol || Math.abs(dot(3, 6)) > tol) badCamera('C_ROTATION', 'rotation must be orthonormal');
    const det = m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
    if (!(det > 0)) badCamera('C_ROTATION', 'rotation must not mirror');
  }
  const record = { r: Float64Array.from(m), s, tx: t[0], ty: t[1], tz: t[2] };
  const handle = Object.freeze({ rotation: Object.freeze(m.slice()), scale: s, translation: Object.freeze(t) });
  transforms.set(handle, record);
  return handle;
}

export const IDENTITY_TRANSFORM = createTransform();

export function viewRecord(view) {
  const r = typeof view === 'object' && view !== null ? views.get(view) : undefined;
  if (r === undefined) badCamera('C_NOT_VIEW', 'expected a view made by createView()');
  return r;
}

export function transformRecord(transform) {
  const r = typeof transform === 'object' && transform !== null ? transforms.get(transform) : undefined;
  if (r === undefined) badCamera('C_NOT_TRANSFORM', 'expected a transform made by createTransform()');
  return r;
}

// Writes the view as seen from the local space of `tr` into `out`:
// { ex, ey, ez, near, projScale, planes: Float64Array(24) }. Distances scale by 1 / tr.s; angles do not change.
export function localizeView(view, tr, out) {
  const m = tr.r, s = tr.s;
  const dx = view.px - tr.tx, dy = view.py - tr.ty, dz = view.pz - tr.tz;
  out.ex = (m[0] * dx + m[3] * dy + m[6] * dz) / s;
  out.ey = (m[1] * dx + m[4] * dy + m[7] * dz) / s;
  out.ez = (m[2] * dx + m[5] * dy + m[8] * dz) / s;
  out.near = view.near / s;
  out.projScale = view.projScale;
  const src = view.planes, dst = out.planes;
  for (let i = 0; i < 24; i += 4) {
    const nx = src[i], ny = src[i + 1], nz = src[i + 2];
    dst[i] = m[0] * nx + m[3] * ny + m[6] * nz;
    dst[i + 1] = m[1] * nx + m[4] * ny + m[7] * nz;
    dst[i + 2] = m[2] * nx + m[5] * ny + m[8] * nz;
    dst[i + 3] = (nx * tr.tx + ny * tr.ty + nz * tr.tz + src[i + 3]) / s;
  }
  return out;
}
