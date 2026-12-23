// M0.2A-S — WebGL2 driver for the Gate A RendererBackend contract (research/next-renderer 545e7e0).
//
// WORKING / NON-CANONICAL. Research candidate on research/m0.2a-s only. Software-renderer stage:
// validated with Chrome headless + SwiftShader, not on a real GPU (that is M0.2A-G).
//
// What it is: the driver SPI object that RendererBackend wraps ({ kind, baseFeatures, probe, open,
// resize, draw, close, isLost, deviceHooks }). It draws immutable RenderFrame v1 snapshots with raw
// WebGL2 (no three.js): every entity kind maps to a list of primitive parts (composition-time data
// given by the game), drawn instanced, one draw call per primitive shape.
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
// No clock, no randomness, no storage, no network. Fault injection (`faults`) is test-only.

import { ContractError, ErrorCode } from '../../renderer/src/errors.mjs';
import { Evidence, Support } from '../../renderer/src/capabilities.mjs';
import { buildShapes, SHAPE_NAMES } from './shapes.mjs';
import { perspective, lookAt, multiply, project } from './mat4.mjs';

export const DRIVER_KIND = 'webgl2-swiftshader-lab';
export const INSTANCE_FLOATS = 17; // posYaw(4) offYaw(4) size(3) color(3) emissive(3)
export const MAX_PARTS = 2048;
export const CAMERA_RIG = Object.freeze({ fovY: 50, near: 0.1, far: 100, eyeOffset: Object.freeze([0, 9, 9]) });

const VS = `#version 300 es
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec4 iPosYaw;
layout(location=3) in vec4 iOffYaw;
layout(location=4) in vec3 iSize;
layout(location=5) in vec3 iColor;
layout(location=6) in vec3 iEmissive;
uniform mat4 uViewProj;
uniform mat4 uView;
out vec3 vNormal;
out vec3 vColor;
out vec3 vEmissive;
out float vDepth;
vec3 rotY(vec3 p, float a) { float c = cos(a); float s = sin(a); return vec3(c * p.x + s * p.z, p.y, -s * p.x + c * p.z); }
void main() {
  vec3 p = rotY(aPos * iSize, iOffYaw.w) + iOffYaw.xyz;
  vec3 n = rotY(normalize(aNormal / iSize), iOffYaw.w);
  p = rotY(p, iPosYaw.w) + iPosYaw.xyz;
  n = rotY(n, iPosYaw.w);
  vec4 world = vec4(p, 1.0);
  gl_Position = uViewProj * world;
  vDepth = -(uView * world).z;
  vNormal = n;
  vColor = iColor;
  vEmissive = iEmissive;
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
 * @param {{background?:number, fog?:[number,number]}} [o.scene]
 * @param {{failOpenAfter?:number}} [o.faults] test-only: open() throws once it has run this many times
 * @returns {{ driver: object, debug: object }}
 */
export function createWebGL2Driver({ canvas, gl, kinds, scene = {}, faults = {} }) {
  if (typeof WebGL2RenderingContext === 'undefined' || !(gl instanceof WebGL2RenderingContext)) {
    throw new TypeError('M0.2A-S: a WebGL2RenderingContext is required (no WebGL1 fallback)');
  }
  const kindTable = new Map();
  for (const [kind, parts] of Object.entries(kinds)) {
    for (const p of parts) {
      if (!SHAPE_NAMES.includes(p.shape)) throw new TypeError(`unknown shape ${p.shape} in kind ${kind}`);
    }
    kindTable.set(kind, parts.map((p) => Object.freeze({
      shape: p.shape,
      size: p.size,
      offset: p.offset ?? [0, 0, 0],
      yaw: p.yaw ?? 0,
      color: hexRgb(p.color),
      emissive: hexRgb(p.emissive ?? 0),
    })));
  }
  const background = hexRgb(scene.background ?? 0x9fc5e8);
  const fog = scene.fog ?? [30, 70];
  const sunLen = Math.hypot(8, 14, 6);
  const sunDir = [8 / sunLen, 14 / sunLen, 6 / sunLen];
  const shapes = buildShapes();

  // Device-side object registry, keyed by the ledger's device id.
  const objects = new Map(); // id -> { kind, obj, type }
  let creating = null; // () => { obj, type } for the allocation in flight
  let lastId = null;

  // Per-open GL state (handles are ledger handles; gl objects are looked up through ids).
  let res = null;
  const counters = { opens: 0, closes: 0, draws: 0, glCreates: 0, glDeletes: 0, allocRefused: 0, unknownKinds: 0 };
  const last = { camera: null, viewProj: null, surface: null, stats: null };

  const deleteGl = (rec) => {
    if (rec.obj === null) return;
    if (rec.type === 'buffer') gl.deleteBuffer(rec.obj);
    else if (rec.type === 'vao') gl.deleteVertexArray(rec.obj);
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

  function setSurface(surface) {
    canvas.width = surface.pixelWidth;
    canvas.height = surface.pixelHeight;
    gl.viewport(0, 0, surface.pixelWidth, surface.pixelHeight);
    last.surface = { width: surface.width, height: surface.height, dpr: surface.dpr, pixelWidth: surface.pixelWidth, pixelHeight: surface.pixelHeight };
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
      res = { backbuffer: null, program: null, meshes: new Map(), instances: null, uniforms: null };
      res.backbuffer = allocGl(ctx, 'backbuffer', surface.pixelWidth * surface.pixelHeight * 4, () => ({ type: 'surface', obj: null })).handle;
      setSurface(surface);
      const vs = compile(ctx, gl.VERTEX_SHADER, VS);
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
        fogColor: gl.getUniformLocation(prog.obj, 'uFogColor'),
        fog: gl.getUniformLocation(prog.obj, 'uFog'),
        sunDir: gl.getUniformLocation(prog.obj, 'uSunDir'),
      };
      res.instances = allocGl(ctx, 'instances', MAX_PARTS * INSTANCE_FLOATS * 4, () => ({ type: 'buffer', obj: gl.createBuffer() }));
      gl.bindBuffer(gl.ARRAY_BUFFER, res.instances.obj);
      gl.bufferData(gl.ARRAY_BUFFER, MAX_PARTS * INSTANCE_FLOATS * 4, gl.DYNAMIC_DRAW);
      for (const name of SHAPE_NAMES) {
        const data = shapes[name];
        const vbo = allocGl(ctx, 'mesh', data.byteLength, () => ({ type: 'buffer', obj: gl.createBuffer() }));
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo.obj);
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
        const vao = allocGl(ctx, 'vao', 64, () => ({ type: 'vao', obj: gl.createVertexArray() }));
        gl.bindVertexArray(vao.obj);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
        for (let loc = 2; loc <= 6; loc++) {
          gl.enableVertexAttribArray(loc);
          gl.vertexAttribDivisor(loc, 1);
        }
        gl.bindVertexArray(null);
        res.meshes.set(name, { vbo, vao, count: data.length / 6 });
      }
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
      // Camera from the reserved "camera" entity (look-at target).
      let target = [0, 0, 0];
      const byShape = new Map();
      let parts = 0;
      let unknown = 0;
      for (const e of frame.entities) {
        if (e.kind === 'camera') {
          target = [e.x, e.y, e.z];
          continue;
        }
        const list = kindTable.get(e.kind);
        if (list === undefined) {
          unknown++;
          continue;
        }
        for (const p of list) {
          let arr = byShape.get(p.shape);
          if (arr === undefined) byShape.set(p.shape, (arr = []));
          arr.push(e, p);
          parts++;
        }
      }
      if (parts > MAX_PARTS) throw new ContractError(ErrorCode.BUDGET_EXCEEDED, 'DRIVER_MAX_PARTS', `frame needs ${parts} parts, driver holds ${MAX_PARTS}`);
      counters.unknownKinds += unknown;
      // Call-scoped upload staging, released by the contract when the call ends.
      allocGl(ctx, 'upload', Math.max(1, parts) * INSTANCE_FLOATS * 4, () => ({ type: 'surface', obj: null }), true);
      const data = new Float32Array(Math.max(1, parts) * INSTANCE_FLOATS);
      const ranges = [];
      let o = 0;
      for (const name of SHAPE_NAMES) {
        const arr = byShape.get(name);
        if (arr === undefined) continue;
        const first = o / INSTANCE_FLOATS;
        for (let i = 0; i < arr.length; i += 2) {
          const e = arr[i];
          const p = arr[i + 1];
          const s = e.scale;
          data.set([e.x, e.y, e.z, e.yaw, p.offset[0] * s, p.offset[1] * s, p.offset[2] * s, p.yaw, p.size[0] * s, p.size[1] * s, p.size[2] * s, ...p.color, ...p.emissive], o);
          o += INSTANCE_FLOATS;
        }
        ranges.push({ name, first, count: arr.length / 2 });
      }
      const surface = last.surface;
      const eye = [target[0] + CAMERA_RIG.eyeOffset[0], target[1] + CAMERA_RIG.eyeOffset[1], target[2] + CAMERA_RIG.eyeOffset[2]];
      const view = lookAt(eye, target);
      const proj = perspective(CAMERA_RIG.fovY, surface.width / surface.height, CAMERA_RIG.near, CAMERA_RIG.far);
      const viewProj = multiply(proj, view);
      gl.clearColor(background[0], background[1], background[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.useProgram(res.program.obj);
      gl.uniformMatrix4fv(res.uniforms.viewProj, false, viewProj);
      gl.uniformMatrix4fv(res.uniforms.view, false, view);
      gl.uniform3fv(res.uniforms.fogColor, background);
      gl.uniform2fv(res.uniforms.fog, fog);
      gl.uniform3fv(res.uniforms.sunDir, sunDir);
      gl.bindBuffer(gl.ARRAY_BUFFER, res.instances.obj);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, data, 0, o);
      const stride = INSTANCE_FLOATS * 4;
      let drawCalls = 0;
      for (const r of ranges) {
        const mesh = res.meshes.get(r.name);
        gl.bindVertexArray(mesh.vao.obj);
        gl.bindBuffer(gl.ARRAY_BUFFER, res.instances.obj);
        const base = r.first * stride;
        gl.vertexAttribPointer(2, 4, gl.FLOAT, false, stride, base);
        gl.vertexAttribPointer(3, 4, gl.FLOAT, false, stride, base + 16);
        gl.vertexAttribPointer(4, 3, gl.FLOAT, false, stride, base + 32);
        gl.vertexAttribPointer(5, 3, gl.FLOAT, false, stride, base + 44);
        gl.vertexAttribPointer(6, 3, gl.FLOAT, false, stride, base + 56);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, mesh.count, r.count);
        drawCalls++;
      }
      gl.bindVertexArray(null);
      if (gl.isContextLost()) throw lostError('LOST_DURING_DRAW');
      counters.draws++;
      last.camera = { eye, target, fovY: CAMERA_RIG.fovY, aspect: surface.width / surface.height };
      last.viewProj = viewProj;
      const stats = { drawCalls, entities: frame.entities.length, parts, events: frame.events.length, unknownKinds: unknown };
      last.stats = stats;
      return stats;
    },
    close(ctx, info) {
      // Release everything even if one release fails, then report the first failure. On a lost
      // device the context is revoked and every object went with the GL context.
      let firstError = null;
      if (!info.deviceLost && res !== null) {
        const owned = [];
        for (const m of res.meshes.values()) owned.push(m.vao.handle, m.vbo.handle);
        if (res.instances !== null) owned.push(res.instances.handle);
        if (res.program !== null) owned.push(res.program.handle);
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
  return { driver, debug };
}
