// M0.2A-S — WebGL2 driver for the Gate A RendererBackend contract (research/next-renderer 545e7e0).
//
// WORKING / NON-CANONICAL. Research candidate on research/m0.2a-s only. Software-renderer stage:
// validated with Chrome headless + SwiftShader, not on a real GPU (that is M0.2A-G).
//
// What it is: the driver SPI object that RendererBackend wraps ({ kind, baseFeatures, probe, open,
// resize, draw, close, isLost, deviceHooks }). It draws immutable RenderFrame v1 snapshots with raw
// WebGL2 (no three.js): every entity kind maps to a list of parts (composition-time data given by
// the game). A built-in shape is one instanced call. Meshes added while running share one buffer and
// go out together (see "How a frame is drawn").
//
// Contract mapping:
//   - isLost()            -> gl.isContextLost() (exact boolean)
//   - deviceHooks.alloc   -> creates the real GL object for the allocation in flight, exactly true /
//                            false (false when the context is lost or the GL call returned null)
//   - deviceHooks.free    -> deletes the GL object; synchronous undefined = confirmed. On a lost
//                            context the object is already gone with the context (confirmed too)
//   - deviceHooks.owns    -> exactly false on a lost context, else whether the object is held
//   - probe()             -> claims evidence "real" from the live context. The Gate A contract keeps
//                            VERIFIED_REAL_DRIVERS empty, so it reports evidence "none"
//                            (UNVERIFIED_REAL_EVIDENCE). That is deliberate and unchanged here:
//                            SwiftShader is not real-GPU evidence. baseFeatures is therefore empty.
// Camera: RenderFrame v1 has no camera field. The adapter passes the look-at target as the entity
// kind "camera" (x, y, z); the fixed rig (eye = target + (0, 9, 9), fov 50) lives here. See HOLD H-S03.
//
// How a frame is drawn (render-cost):
//   - All vertices live in one buffer behind one vertex array (mesh-arena.mjs). Nothing is re-bound or
//     re-pointed between calls.
//   - What a part is (offset, size, colours) sits in one float texture and is written only when the set
//     of drawn entities changes. Where an entity is (x, y, z, yaw) sits in a second one; only rows with
//     a changed entity are sent. An entity that is the same frozen object as in the last drawn frame is
//     known to be unchanged without looking inside (createRenderFrame hands those out again).
//   - Built-in shapes, and added meshes used by several entities, are drawn instanced. Added meshes used
//     once (cut fragments) that follow each other go out in one call: WEBGL_multi_draw over their exact
//     ranges or, without the extension, plain drawArrays across the gaps, in which nothing has any area.
//   - Order matters where two surfaces have the same depth: the one drawn first is seen. Built-in shapes
//     alone are drawn shape by shape in SHAPE_NAMES order. Once a mesh has been added, or poseKind/eyeKind
//     is set, shapes are drawn in the order the entity list first uses them. Both as before batching (G-RC02).
//   - `size`, `offset`, `scene.fog`, `scene.near` and `scene.far` belong to the caller and are looked at in
//     every draw(), so changing them in place shows in the next picture, as before batching (G-RC03).
//
// Outside the RendererBackend contract, and off unless asked for:
//   - `assets` (returned next to `driver`): meshes and kinds added or dropped while running. The contract
//     has no asset API yet (H-M01-08); this is a side door, not a proposal for that API.
//     Vertices are COPIED when defineMesh() is called. The caller's array is never read again: changing it
//     later shows nowhere, not in the next picture and not after a restored context. To change a mesh,
//     register the new vertices under a new name, point the kinds at it, then give the old one back:
//       defineMesh('rock#2', data); defineKind('rock', partsUsing('rock#2')); retireMesh('rock#1');
//     Refused data throws at the first step, with the old mesh still in place. To keep the name instead:
//     dropKind() for every kind that uses it, retireMesh(), defineMesh(), defineKind(); there the old mesh
//     is gone before the new data is checked. Either way, do all steps between two draws.
//   - `poseKind` / `eyeKind`: RenderFrame v1 has neither a full rotation nor a camera (H-S02). With these
//     names set, an entity of `poseKind` right after an entity carries its quaternion in (x, y, z, yaw),
//     and an entity of `eyeKind` carries the eye in (x, y, z) and the vertical field of view in yaw.
//
// The driver owns its context: nobody else may draw with it or change its state.
// No clock, no randomness, no storage, no network. Fault injection (`faults`) is test-only.

import { ContractError, ErrorCode } from '../../renderer/src/errors.mjs';
import { Evidence, Support } from '../../renderer/src/capabilities.mjs';
import { buildShapes, SHAPE_NAMES } from './shapes.mjs';
import { perspective, lookAt, multiply, project } from './mat4.mjs';
import { MeshArena, joinRanges, VERTEX_BYTES, VERTEX_FLOATS, SOURCE_FLOATS } from './mesh-arena.mjs';

export const DRIVER_KIND = 'webgl2-swiftshader-lab';
export const MAX_PARTS = 2048;
export const MAX_MESHES = 8192;
const TEX_WIDTH = 256; // texels per row of both data textures
const ROW_FLOATS = TEX_WIDTH * 4;
const PART_FLOATS = 16; // 4 texels: offset+yaw, size+pose index, colour, emissive
const PARTS_PER_ROW = ROW_FLOATS / PART_FLOATS;
const JOIN_GAP = 1024; // without multi-draw: vertices worth running across to save a call
export const CAMERA_RIG = Object.freeze({ fovY: 50, near: 0.1, far: 100, eyeOffset: Object.freeze([0, 9, 9]) });

// Both variants use the arithmetic of the per-instance-attribute shaders they replace, so the picture
// stays the same to the bit: yaw only (RenderFrame v1), or a quaternion (`poseKind`).
const vertexShader = (quat) => `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in uint aSlot;
uniform mat4 uViewProj;
uniform mat4 uView;
uniform sampler2D uPoses;
uniform sampler2D uParts;
uniform int uBase;
out vec3 vNormal;
out vec3 vColor;
out vec3 vEmissive;
out float vDepth;
vec3 rotY(vec3 p, float a) { float c = cos(a); float s = sin(a); return vec3(c * p.x + s * p.z, p.y, -s * p.x + c * p.z); }
${quat ? 'vec3 rotQ(vec3 p, vec4 q) { return p + 2.0 * cross(q.xyz, cross(q.xyz, p) + q.w * p); }' : ''}
void main() {
  int part = uBase + int(aSlot) + gl_InstanceID;
  ivec2 at = ivec2(part % ${PARTS_PER_ROW} * 4, part / ${PARTS_PER_ROW});
  vec4 iOffYaw = texelFetch(uParts, at, 0);
  vec4 sizePose = texelFetch(uParts, at + ivec2(1, 0), 0);
  vec3 iSize = sizePose.xyz;
  int pose = int(sizePose.w);
  vec3 p = rotY(aPos * iSize, iOffYaw.w) + iOffYaw.xyz;
  vec3 n = rotY(normalize(aNormal / iSize), iOffYaw.w);
${quat ? `  ivec2 poseAt = ivec2(pose % ${TEX_WIDTH / 2} * 2, pose / ${TEX_WIDTH / 2});
  vec3 iPos = texelFetch(uPoses, poseAt, 0).xyz;
  vec4 iQuat = texelFetch(uPoses, poseAt + ivec2(1, 0), 0);
  p = rotQ(p, iQuat) + iPos;
  n = rotQ(n, iQuat);` : `  vec4 iPosYaw = texelFetch(uPoses, ivec2(pose % ${TEX_WIDTH}, pose / ${TEX_WIDTH}), 0);
  p = rotY(p, iPosYaw.w) + iPosYaw.xyz;
  n = rotY(n, iPosYaw.w);`}
  vec4 world = vec4(p, 1.0);
  gl_Position = uViewProj * world;
  vDepth = -(uView * world).z;
  vNormal = n;
  vColor = texelFetch(uParts, at + ivec2(2, 0), 0).rgb;
  vEmissive = texelFetch(uParts, at + ivec2(3, 0), 0).rgb;
}`;

const FS = `#version 300 es
precision highp float;
in vec3 vNormal;
in vec3 vColor;
in vec3 vEmissive;
in float vDepth;
uniform vec3 uFogColor;
uniform vec2 uFog;
uniform vec3 uSunDir;
out vec4 outColor;
vec3 toLin(vec3 c) { return pow(c, vec3(2.2)); }
void main() {
  vec3 n = normalize(vNormal);
  float hemi = 0.5 + 0.5 * n.y;
  vec3 ambient = mix(toLin(vec3(0.227, 0.373, 0.227)), vec3(1.0), hemi) * 0.55;
  vec3 sun = toLin(vec3(1.0, 0.949, 0.8)) * 0.85 * max(dot(n, uSunDir), 0.0);
  vec3 lin = toLin(vColor) * (ambient + sun) + toLin(vEmissive);
  vec3 col = pow(lin, vec3(1.0 / 2.2));
  float f = clamp((vDepth - uFog.x) / (uFog.y - uFog.x), 0.0, 1.0);
  outColor = vec4(mix(col, uFogColor, f), 1.0);
}`;

const hexRgb = (hex) => [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255];

/**
 * @param {object} o
 * @param {HTMLCanvasElement} o.canvas
 * @param {WebGL2RenderingContext} o.gl must be a WebGL2 context (checked; no WebGL1 fallback)
 * @param {Record<string, Array<{shape:string,size:number[],offset?:number[],yaw?:number,color:number,emissive?:number}>>} o.kinds
 * @param {{background?:number, fogColor?:number, fog?:[number,number], near?:number, far?:number}} [o.scene]
 * @param {string|null} [o.poseKind] see the header; null = yaw only, as RenderFrame v1 has it
 * @param {string|null} [o.eyeKind] see the header; null = the fixed CAMERA_RIG
 * @param {{failOpenAfter?:number, noMultiDraw?:boolean}} [o.faults] test-only: open() throws once it has
 *   run failOpenAfter times; noMultiDraw behaves as if the browser had no WEBGL_multi_draw
 * @returns {{ driver: object, debug: object, assets: object }}
 */
export function createWebGL2Driver({ canvas, gl, kinds, scene = {}, poseKind = null, eyeKind = null, faults = {} }) {
  if (typeof WebGL2RenderingContext === 'undefined' || !(gl instanceof WebGL2RenderingContext)) {
    throw new TypeError('M0.2A-S: a WebGL2RenderingContext is required (no WebGL1 fallback)');
  }
  // Meshes by name. Built-ins come first and keep slots 0..n-1; the arena mirror outlives a lost context.
  const arena = new MeshArena();
  const meshes = new Map(); // name -> { name, slot, first, count, builtin, kinds: number of parts using it }
  const addMesh = (name, data, builtin) => meshes.set(name, { name, ...arena.add(data), builtin, kinds: 0 });
  const shapes = buildShapes();
  for (const name of SHAPE_NAMES) addMesh(name, shapes[name], true);
  const kindTable = new Map();
  let kindsVersion = 0;
  function dropKind(kind) {
    const parts = kindTable.get(kind);
    if (parts === undefined) return;
    for (const p of parts) p.mesh.kinds--;
    kindTable.delete(kind);
    kindsVersion++;
  }
  function defineKind(kind, parts) {
    for (const p of parts) {
      if (!meshes.has(p.shape)) throw new TypeError(`unknown shape ${p.shape} in kind ${kind}`);
    }
    const list = parts.map((p) => {
      const offset = p.offset ?? [0, 0, 0];
      return Object.freeze({
        mesh: meshes.get(p.shape),
        size: p.size, // the caller's own arrays; `drawn` is what the part table was last written from
        offset,
        drawn: [p.size[0], p.size[1], p.size[2], offset[0], offset[1], offset[2]],
        yaw: p.yaw ?? 0,
        color: hexRgb(p.color),
        emissive: hexRgb(p.emissive ?? 0),
      });
    });
    dropKind(kind);
    for (const p of list) p.mesh.kinds++;
    kindTable.set(kind, list);
    kindsVersion++;
  }
  for (const [kind, parts] of Object.entries(kinds)) defineKind(kind, parts);
  const background = hexRgb(scene.background ?? 0x9fc5e8);
  const fogColor = hexRgb(scene.fogColor ?? scene.background ?? 0x9fc5e8);
  const fog = scene.fog ?? [30, 70]; // may be the caller's own array
  const sunLen = Math.hypot(8, 14, 6);
  const sunDir = [8 / sunLen, 14 / sunLen, 6 / sunLen];

  // ---- what is on the GPU, mirrored here so that only differences are sent ----
  const quat = poseKind !== null;
  const POSE_FLOATS = quat ? 8 : 4;
  // One pose per drawn entity (at most one per part). Parts: instanced ones first, then one entry per mesh
  // slot for meshes drawn once (its vertices carry the slot, so the entry has to sit at that index).
  const poses = { data: new Float32Array(Math.ceil(MAX_PARTS * POSE_FLOATS / ROW_FLOATS) * ROW_FLOATS), lo: 0, hi: 0 };
  const parts = { data: new Float32Array(0), lo: 0, hi: 0, part: [], pose: [], scale: [] };
  const touch = (t, row) => {
    if (t.lo === t.hi) { t.lo = row; t.hi = row + 1; } else if (row < t.lo) t.lo = row; else if (row >= t.hi) t.hi = row + 1;
  };
  function roomForParts(count) {
    const floats = Math.ceil(count / PARTS_PER_ROW) * ROW_FLOATS;
    if (parts.data.length >= floats) return;
    const data = new Float32Array(floats * (parts.data.length === 0 ? 1 : 2));
    data.set(parts.data);
    parts.data = data;
  }
  /** Takes over what the caller changed in the size and offset of a part. @returns {boolean} changed */
  function refreshPart(p) {
    const { size, offset, drawn } = p;
    if (Object.is(size[0], drawn[0]) && Object.is(size[1], drawn[1]) && Object.is(size[2], drawn[2])
      && Object.is(offset[0], drawn[3]) && Object.is(offset[1], drawn[4]) && Object.is(offset[2], drawn[5])) return false;
    for (let k = 0; k < 3; k++) { drawn[k] = size[k]; drawn[k + 3] = offset[k]; }
    return true;
  }
  function writePart(index, p, pose, scale) {
    if (parts.part[index] === p && parts.pose[index] === pose && parts.scale[index] === scale) return;
    parts.part[index] = p;
    parts.pose[index] = pose;
    parts.scale[index] = scale;
    fillPart(index);
  }
  function fillPart(index) {
    const p = parts.part[index];
    const scale = parts.scale[index];
    const o = index * PART_FLOATS;
    const d = parts.data;
    if (p === null) d.fill(0, o, o + PART_FLOATS);
    else {
      const v = p.drawn;
      d[o] = v[3] * scale; d[o + 1] = v[4] * scale; d[o + 2] = v[5] * scale; d[o + 3] = p.yaw;
      d[o + 4] = v[0] * scale; d[o + 5] = v[1] * scale; d[o + 6] = v[2] * scale; d[o + 7] = parts.pose[index];
      d[o + 8] = p.color[0]; d[o + 9] = p.color[1]; d[o + 10] = p.color[2];
      d[o + 12] = p.emissive[0]; d[o + 13] = p.emissive[1]; d[o + 14] = p.emissive[2];
    }
    touch(parts, Math.floor(index / PARTS_PER_ROW));
  }

  // The plan for the last drawn entity list. It holds as long as the kinds and scales stay the same.
  const plan = {
    entities: null, // frame.entities of the last drawn frame; null = plan again
    kindsVersion: -1,
    poseAt: [], // entity index -> float offset in poses.data, or -1 (camera, unknown kind, nothing to draw)
    turn: [], // entity index -> true: no quaternion entity follows, make one from yaw
    cameraAt: -1,
    eyeAt: -1,
    calls: [], // in drawing order: { base, first, count, instances } or { base, ranges } (meshes used once)
    ranges: 0,
    inUse: new Map(), // part -> the indices it is written at
    parts: 0,
    unknown: 0,
  };
  function writePose(i, e) {
    const o = plan.poseAt[i];
    if (o < 0) return;
    const d = poses.data;
    d[o] = e.x; d[o + 1] = e.y; d[o + 2] = e.z; d[o + 3] = e.yaw;
    if (plan.turn[i]) { d[o + 4] = 0; d[o + 5] = Math.sin(e.yaw / 2); d[o + 6] = 0; d[o + 7] = Math.cos(e.yaw / 2); touch(poses, Math.floor((o + 4) / ROW_FLOATS)); }
    touch(poses, Math.floor(o / ROW_FLOATS));
  }
  function makePlan(list, multiDraw) {
    plan.poseAt.length = plan.turn.length = list.length;
    plan.cameraAt = plan.eyeAt = -1;
    plan.calls = [];
    plan.ranges = plan.parts = plan.unknown = 0;
    plan.inUse.clear();
    const users = new Map(); // mesh -> [part, pose index, scale, ...], in the order of first use
    let poseCount = 0;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      plan.poseAt[i] = -1;
      plan.turn[i] = false;
      if (e.kind === 'camera') { plan.cameraAt = i; continue; }
      if (quat && e.kind === poseKind) {
        // belongs to the entity right before it, if that one is drawn
        if (i > 0 && plan.poseAt[i - 1] >= 0 && list[i - 1].kind !== poseKind) { plan.poseAt[i] = plan.poseAt[i - 1] + 4; plan.turn[i - 1] = false; }
        continue;
      }
      if (eyeKind !== null && e.kind === eyeKind) { plan.eyeAt = i; continue; }
      const list0 = kindTable.get(e.kind);
      if (list0 === undefined) { plan.unknown++; continue; }
      if (list0.length === 0) continue;
      plan.parts += list0.length;
      if (plan.parts > MAX_PARTS) continue; // refused below, with the full count
      plan.poseAt[i] = poseCount * POSE_FLOATS;
      plan.turn[i] = quat;
      for (const p of list0) {
        if (!plan.inUse.has(p)) plan.inUse.set(p, []);
        const u = users.get(p.mesh);
        if (u === undefined) users.set(p.mesh, [p, poseCount, e.scale]);
        else u.push(p, poseCount, e.scale);
      }
      poseCount++;
    }
    if (plan.parts > MAX_PARTS) throw new ContractError(ErrorCode.BUDGET_EXCEEDED, 'DRIVER_MAX_PARTS', `frame needs ${plan.parts} parts, driver holds ${MAX_PARTS}`);
    roomForParts(MAX_PARTS + arena.slotCount);
    for (const p of plan.inUse.keys()) if (refreshPart(p)) parts.part.fill(undefined); // write the table again
    const put = (index, p, pose, scale) => { writePart(index, p, pose, scale); plan.inUse.get(p).push(index); };
    let next = 0;
    const isOnce = (m, u) => !m.builtin && u.length === 3;
    const once = [];
    for (const [m, u] of users) if (isOnce(m, u)) once.push(m);
    const byFirstUse = quat || eyeKind !== null || meshes.size > SHAPE_NAMES.length; // see the header
    let run = []; // meshes used once, one after the other
    const endRun = () => {
      if (run.length === 0) return;
      const ranges = joinRanges(run, multiDraw ? 0 : JOIN_GAP, once);
      plan.calls.push({ base: MAX_PARTS, ranges });
      plan.ranges += ranges.length;
      run = [];
    };
    for (const m of byFirstUse ? users.keys() : meshes.values()) {
      const u = users.get(m);
      if (u === undefined) continue;
      if (isOnce(m, u)) {
        put(MAX_PARTS + m.slot, u[0], u[1], u[2]);
        run.push(m);
        continue;
      }
      endRun();
      plan.calls.push({ base: next - m.slot, first: m.first, count: m.count, instances: u.length / 3, ranges: null });
      for (let k = 0; k < u.length; k += 3) put(next++, u[k], u[k + 1], u[k + 2]);
    }
    endRun();
    const onceSlots = new Set(once.map((m) => m.slot));
    for (let slot = 0; slot < arena.slotCount; slot++) if (!onceSlots.has(slot)) writePart(MAX_PARTS + slot, null, 0, 0);
    plan.kindsVersion = kindsVersion;
    for (let i = 0; i < list.length; i++) writePose(i, list[i]);
  }
  /** Brings plan and mirrors in line with the entity list; sends nothing yet. */
  function follow(list, multiDraw) {
    const before = plan.entities;
    plan.entities = null; // stays null if anything below throws
    let steady = before !== null && before.length === list.length && plan.kindsVersion === kindsVersion;
    for (let i = 0; steady && i < list.length; i++) {
      const e = list[i];
      const b = before[i];
      if (e === b) continue;
      if (e.kind === b.kind && e.scale === b.scale) writePose(i, e);
      else steady = false;
    }
    if (!steady) makePlan(list, multiDraw);
    else for (const [p, at] of plan.inUse) if (refreshPart(p)) for (const index of at) fillPart(index);
    plan.entities = list;
  }

  // Device-side object registry, keyed by the ledger's device id.
  const objects = new Map(); // id -> { kind, obj, type }
  let creating = null; // () => { obj, type } for the allocation in flight
  let lastId = null;

  // Per-open GL state (handles are ledger handles; gl objects are looked up through ids).
  let res = null;
  const counters = { opens: 0, closes: 0, draws: 0, glCreates: 0, glDeletes: 0, allocRefused: 0, unknownKinds: 0 };
  const last = { camera: null, viewProj: null, surface: null, stats: null };
  const seen = { camera: null, eye: null, surface: null, near: 0, far: 0, fog0: 0, fog1: 0 }; // what the uniforms were made from

  const deleteGl = (rec) => {
    if (rec.obj === null) return;
    if (rec.type === 'buffer') gl.deleteBuffer(rec.obj);
    else if (rec.type === 'vao') gl.deleteVertexArray(rec.obj);
    else if (rec.type === 'texture') gl.deleteTexture(rec.obj);
    else if (rec.type === 'program') gl.deleteProgram(rec.obj);
    else if (rec.type === 'shader') gl.deleteShader(rec.obj);
    counters.glDeletes++;
  };

  const deviceHooks = Object.freeze({
    alloc(id, _kind, _bytes) {
      if (gl.isContextLost() || creating === null) {
        counters.allocRefused++;
        return false;
      }
      const made = creating();
      if (made === null || (made.type !== 'surface' && made.obj === null)) {
        counters.allocRefused++;
        return false;
      }
      if (made.type !== 'surface') counters.glCreates++;
      objects.set(id, made);
      lastId = id;
      return true;
    },
    free(id) {
      const rec = objects.get(id);
      if (rec === undefined) return undefined; // nothing held under this id: nothing to release
      objects.delete(id);
      if (!gl.isContextLost()) deleteGl(rec); // on a lost context the object went with the context
      return undefined;
    },
    owns(id) {
      if (gl.isContextLost()) return false;
      return objects.has(id);
    },
  });

  // Runs one ledger allocation and creates the GL object inside the device hook.
  function allocGl(ctx, kind, bytes, create, transient = false) {
    creating = create;
    lastId = null;
    let handle;
    try {
      handle = transient ? ctx.transient(kind, bytes) : ctx.alloc(kind, bytes);
    } finally {
      creating = null;
    }
    const rec = objects.get(lastId);
    return { handle, obj: rec === undefined ? null : rec.obj };
  }

  function replaceGl(ctx, handle, bytes, create) {
    creating = create;
    lastId = null;
    try {
      return ctx.replace(handle, bytes);
    } finally {
      creating = null;
    }
  }

  const lostError = (reason) => new ContractError(ErrorCode.DEVICE_LOST, reason, 'WebGL2 context is lost');

  function compile(ctx, type, src) {
    const { obj } = allocGl(ctx, 'shader', src.length, () => ({ type: 'shader', obj: gl.createShader(type) }), true);
    gl.shaderSource(obj, src);
    gl.compileShader(obj);
    if (!gl.getShaderParameter(obj, gl.COMPILE_STATUS) && !gl.isContextLost()) {
      throw new ContractError(ErrorCode.INTERNAL, 'SHADER_COMPILE', String(gl.getShaderInfoLog(obj)).slice(0, 200));
    }
    return obj;
  }

  function makeTexture(ctx, kind, unit, height) {
    const t = allocGl(ctx, kind, height * ROW_FLOATS * 4, () => ({ type: 'texture', obj: gl.createTexture() }));
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, t.obj);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, TEX_WIDTH, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    return { ...t, unit, height };
  }

  // Objects made during the current call. If that call fails the ledger takes them back, so the driver has
  // to forget them too (draw() then makes them again from the mirrors).
  const made = [];

  // Sends the changed rows of a mirror. A texture that has become too small is replaced and sent whole.
  function sendTexture(ctx, name, unit, mirror) {
    const height = mirror.data.length / ROW_FLOATS;
    let t = res[name];
    if (t === null || t.height !== height) {
      if (t !== null) { res[name] = null; ctx.free(t.handle); }
      t = res[name] = makeTexture(ctx, name, unit, height);
      made.push(name);
      mirror.lo = 0;
      mirror.hi = height;
    } else {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, t.obj);
    }
    const rows = mirror.hi - mirror.lo;
    if (rows === 0) return 0;
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, mirror.lo, TEX_WIDTH, rows, gl.RGBA, gl.FLOAT, mirror.data, mirror.lo * ROW_FLOATS);
    mirror.lo = mirror.hi = 0;
    return rows * ROW_FLOATS * 4;
  }

  // Same for the vertices. Leaves the vertex array bound.
  function sendVertices(ctx) {
    gl.bindVertexArray(res.vao.obj);
    const dirty = arena.takeDirty();
    if (res.vertices === null || res.vertices.capacity !== arena.capacity) {
      if (res.vertices !== null) { const old = res.vertices; res.vertices = null; ctx.free(old.handle); }
      res.vertices = { ...allocGl(ctx, 'vertices', arena.f32.byteLength, () => ({ type: 'buffer', obj: gl.createBuffer() })), capacity: arena.capacity };
      gl.bindBuffer(gl.ARRAY_BUFFER, res.vertices.obj);
      gl.bufferData(gl.ARRAY_BUFFER, arena.f32, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, VERTEX_BYTES, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, VERTEX_BYTES, 12);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribIPointer(2, 1, gl.UNSIGNED_INT, VERTEX_BYTES, 24);
      made.push('vertices');
      return arena.f32.byteLength;
    }
    if (dirty === null) return 0;
    gl.bindBuffer(gl.ARRAY_BUFFER, res.vertices.obj);
    gl.bufferSubData(gl.ARRAY_BUFFER, dirty.first * VERTEX_BYTES, arena.f32, dirty.first * VERTEX_FLOATS, dirty.count * VERTEX_FLOATS);
    return dirty.count * VERTEX_BYTES;
  }

  function setSurface(surface) {
    canvas.width = surface.pixelWidth;
    canvas.height = surface.pixelHeight;
    gl.viewport(0, 0, surface.pixelWidth, surface.pixelHeight);
    last.surface = { width: surface.width, height: surface.height, dpr: surface.dpr, pixelWidth: surface.pixelWidth, pixelHeight: surface.pixelHeight };
  }

  // Camera from the reserved "camera" entity (look-at target) and, if there is one, the eye entity.
  function setCamera(camera, eyeEntity) {
    const surface = last.surface;
    const near = scene.near ?? CAMERA_RIG.near;
    const far = scene.far ?? CAMERA_RIG.far;
    if (seen.surface !== surface || !Object.is(seen.fog0, fog[0]) || !Object.is(seen.fog1, fog[1])) {
      gl.uniform2fv(res.uniforms.fog, fog);
      seen.fog0 = fog[0];
      seen.fog1 = fog[1];
    }
    if (seen.surface !== surface || seen.camera !== camera || seen.eye !== eyeEntity || !Object.is(seen.near, near) || !Object.is(seen.far, far)) {
      const target = camera === null ? [0, 0, 0] : [camera.x, camera.y, camera.z];
      const eye = eyeEntity !== null ? [eyeEntity.x, eyeEntity.y, eyeEntity.z]
        : [target[0] + CAMERA_RIG.eyeOffset[0], target[1] + CAMERA_RIG.eyeOffset[1], target[2] + CAMERA_RIG.eyeOffset[2]];
      const fovY = eyeEntity !== null ? eyeEntity.yaw : CAMERA_RIG.fovY;
      const aspect = surface.width / surface.height;
      const view = lookAt(eye, target);
      last.camera = { eye, target, fovY, aspect };
      last.viewProj = multiply(perspective(fovY, aspect, near, far), view);
      gl.uniformMatrix4fv(res.uniforms.viewProj, false, last.viewProj);
      gl.uniformMatrix4fv(res.uniforms.view, false, view);
      seen.surface = surface;
      seen.camera = camera;
      seen.eye = eyeEntity;
      seen.near = near;
      seen.far = far;
    }
  }

  const driver = Object.freeze({
    kind: DRIVER_KIND,
    baseFeatures: Object.freeze([]),
    deviceHooks,
    probe() {
      const S = Support.SUPPORTED;
      const U = Support.UNSUPPORTED;
      const Q = Support.UNKNOWN;
      if (gl.isContextLost()) {
        return { evidence: Evidence.REAL, features: { surface: Q, instancing: Q, 'depth-buffer': Q, 'float-targets': Q, webgl2: Q, webgpu: Q } };
      }
      const attrs = gl.getContextAttributes();
      return {
        evidence: Evidence.REAL,
        features: {
          surface: S,
          instancing: S, // core in WebGL2
          'depth-buffer': attrs && attrs.depth ? S : U,
          'float-targets': gl.getExtension('EXT_color_buffer_float') ? S : U,
          webgl2: S,
          webgpu: U,
        },
      };
    },
    isLost() {
      return gl.isContextLost() === true;
    },
    open(ctx, surface) {
      if (gl.isContextLost()) throw lostError('DEVICE_UNAVAILABLE');
      counters.opens++;
      if (Number.isInteger(faults.failOpenAfter) && counters.opens > faults.failOpenAfter) {
        throw new Error('M0.2A-S injected fault: open() refused (test-only failOpenAfter)');
      }
      objects.clear(); // objects of an earlier (lost) context are gone with it
      plan.entities = null;
      seen.surface = null;
      res = { backbuffer: null, program: null, vao: null, vertices: null, poses: null, parts: null, uniforms: null, multiDraw: null };
      res.backbuffer = allocGl(ctx, 'backbuffer', surface.pixelWidth * surface.pixelHeight * 4, () => ({ type: 'surface', obj: null })).handle;
      setSurface(surface);
      const vs = compile(ctx, gl.VERTEX_SHADER, vertexShader(quat));
      const fs = compile(ctx, gl.FRAGMENT_SHADER, FS);
      const prog = allocGl(ctx, 'program', 4096, () => ({ type: 'program', obj: gl.createProgram() }));
      gl.attachShader(prog.obj, vs);
      gl.attachShader(prog.obj, fs);
      gl.linkProgram(prog.obj);
      if (!gl.getProgramParameter(prog.obj, gl.LINK_STATUS) && !gl.isContextLost()) {
        throw new ContractError(ErrorCode.INTERNAL, 'PROGRAM_LINK', String(gl.getProgramInfoLog(prog.obj)).slice(0, 200));
      }
      res.program = prog;
      res.uniforms = {
        viewProj: gl.getUniformLocation(prog.obj, 'uViewProj'),
        view: gl.getUniformLocation(prog.obj, 'uView'),
        base: gl.getUniformLocation(prog.obj, 'uBase'),
        fog: gl.getUniformLocation(prog.obj, 'uFog'),
      };
      gl.useProgram(prog.obj);
      gl.uniform1i(gl.getUniformLocation(prog.obj, 'uPoses'), 0);
      gl.uniform1i(gl.getUniformLocation(prog.obj, 'uParts'), 1);
      gl.uniform3fv(gl.getUniformLocation(prog.obj, 'uFogColor'), fogColor);
      gl.uniform3fv(gl.getUniformLocation(prog.obj, 'uSunDir'), sunDir);
      roomForParts(MAX_PARTS + arena.slotCount);
      sendTexture(ctx, 'poses', 0, poses);
      sendTexture(ctx, 'parts', 1, parts);
      res.vao = allocGl(ctx, 'vao', 64, () => ({ type: 'vao', obj: gl.createVertexArray() }));
      sendVertices(ctx);
      gl.bindVertexArray(null);
      gl.clearColor(background[0], background[1], background[2], 1);
      res.multiDraw = faults.noMultiDraw === true ? null : gl.getExtension('WEBGL_multi_draw');
      gl.enable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      if (gl.isContextLost()) throw lostError('LOST_DURING_OPEN');
    },
    resize(ctx, surface) {
      if (gl.isContextLost()) throw lostError('DEVICE_REPORTED_LOSS');
      res.backbuffer = replaceGl(ctx, res.backbuffer, surface.pixelWidth * surface.pixelHeight * 4, () => ({ type: 'surface', obj: null }));
      setSurface(surface);
    },
    draw(ctx, frame) {
      if (gl.isContextLost()) throw lostError('DEVICE_REPORTED_LOSS');
      const list = frame.entities;
      const multiDraw = res.multiDraw;
      follow(list, multiDraw !== null);
      counters.unknownKinds += plan.unknown;
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.useProgram(res.program.obj);
      made.length = 0;
      let sent = 0;
      try {
        sent = sendTexture(ctx, 'poses', 0, poses) + sendTexture(ctx, 'parts', 1, parts) + sendVertices(ctx);
      } catch (e) {
        for (const name of made) res[name] = null;
        throw e;
      }
      setCamera(plan.cameraAt < 0 ? null : list[plan.cameraAt], plan.eyeAt < 0 ? null : list[plan.eyeAt]);
      let drawCalls = 0;
      for (const c of plan.calls) {
        gl.uniform1i(res.uniforms.base, c.base);
        const once = c.ranges;
        if (once === null) {
          gl.drawArraysInstanced(gl.TRIANGLES, c.first, c.count, c.instances);
          drawCalls++;
        } else if (once.length > 1 && multiDraw !== null) {
          multiDraw.multiDrawArraysWEBGL(gl.TRIANGLES, once.firsts, 0, once.counts, 0, once.length);
          drawCalls++;
        } else {
          for (let i = 0; i < once.length; i++) gl.drawArrays(gl.TRIANGLES, once.firsts[i], once.counts[i]);
          drawCalls += once.length;
        }
      }
      gl.bindVertexArray(null);
      if (gl.isContextLost()) throw lostError('LOST_DURING_DRAW');
      counters.draws++;
      const stats = { drawCalls, entities: list.length, parts: plan.parts, events: frame.events.length, unknownKinds: plan.unknown };
      last.stats = { ...stats, sentBytes: sent, ranges: plan.ranges };
      return stats;
    },
    close(ctx, info) {
      // Release everything even if one release fails, then report the first failure. On a lost
      // device the context is revoked and every object went with the GL context.
      let firstError = null;
      if (!info.deviceLost && res !== null) {
        const owned = [];
        for (const r of [res.vao, res.vertices, res.poses, res.parts, res.program]) if (r !== null) owned.push(r.handle);
        if (res.backbuffer !== null) owned.push(res.backbuffer);
        for (const h of owned) {
          try {
            ctx.free(h);
          } catch (e) {
            firstError = firstError ?? e;
          }
        }
      }
      res = null;
      plan.entities = null;
      counters.closes++;
      if (firstError !== null) throw firstError;
    },
  });

  // Non-contract read-only view for QA hooks and tests (never used by the contract).
  const debug = Object.freeze({
    counters: () => ({ ...counters, deviceObjects: objects.size }),
    camera: () => (last.camera === null ? null : JSON.parse(JSON.stringify(last.camera))),
    surface: () => (last.surface === null ? null : { ...last.surface }),
    lastStats: () => (last.stats === null ? null : { ...last.stats }),
    /** NDC of a world point through the last drawn view-projection (null before the first draw). */
    project: (p) => (last.viewProj === null ? null : project(last.viewProj, p)),
    deviceObjectIds: () => [...objects.keys()].sort(),
  });
  // Meshes and kinds while running (see the header). Only bookkeeping happens here: the GL work, and the
  // charge to the ledger, comes with the next draw().
  const assets = Object.freeze({
    /**
     * Copies `data`; later changes to it are not seen (how to change a mesh: see the header).
     * @param {string} name not in use @param {Float32Array} data triangle list, [px, py, pz, nx, ny, nz] per vertex
     */
    defineMesh(name, data) {
      if (typeof name !== 'string' || name === '') throw new TypeError('mesh name must be a non-empty string');
      if (meshes.has(name)) throw new TypeError(`mesh ${name} exists already`);
      if (!(data instanceof Float32Array) || data.length === 0 || data.length % (SOURCE_FLOATS * 3) !== 0) throw new TypeError(`mesh ${name}: need a Float32Array holding whole triangles`);
      for (let i = 0; i < data.length; i++) if (!Number.isFinite(data[i])) throw new TypeError(`mesh ${name}: value ${i} is not finite`);
      if (meshes.size >= MAX_MESHES) throw new RangeError(`driver holds at most ${MAX_MESHES} meshes`);
      addMesh(name, data, false);
      kindsVersion++;
    },
    defineKind,
    dropKind,
    retireMesh(name) {
      const m = meshes.get(name);
      if (m === undefined || m.builtin) throw new TypeError(`no added mesh ${name}`);
      if (m.kinds > 0) throw new TypeError(`mesh ${name} is still used by a kind`);
      meshes.delete(name);
      arena.remove(m.slot);
      kindsVersion++;
    },
  });
  return { driver, debug, assets };
}
