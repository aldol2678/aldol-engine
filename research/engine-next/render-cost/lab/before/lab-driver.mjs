// 실험용 드라이버 — engine/m0.2a-s/src/webgl2-driver.mjs(엔진 7c88929)에서 갈라졌다. 엔진의 일부가 아니다.
// 계약 파일(frame·backend·host·resources)은 한 글자도 바꾸지 않았고, 아래 [LAB-n]만 드라이버에 더했다.
// 이 목록이 곧 '이 장면을 그리려면 엔진에 필요한 변경'이다. 자세한 설명은 docs/ENGINE_LAB.md.
//   [LAB-1] 쿼터니언: RenderFrame v1의 엔티티에는 yaw만 있다. 엔티티 바로 뒤에 kind "pose.q" 엔티티를 하나 더 두어
//           (x, y, z, yaw) = (qx, qy, qz, qw)로 싣는다. 엔진이 카메라를 "camera" 엔티티로 넘긴 것(H-S02)과 같은 우회다.
//   [LAB-2] 카메라: 엔진 드라이버는 눈 위치(+0, +9, +9)와 화각 50°가 박혀 있다. "camera.eye" 엔티티로 눈과 화각(yaw 자리)을 싣는다.
//   [LAB-3] 실행 중 메시 추가·해제: 엔진은 시작할 때 만든 도형 9종만 그린다. 잘린 조각의 메시를 다음 draw()에서
//           계약의 자원 장부(ctx.alloc / ctx.free)를 거쳐 만들고 지운다.
//   [LAB-4] 원근 near/far를 장면 값으로 받는다.
// 조명 식과 상수, 인스턴스 버퍼에 쓰는 방식, 도형마다 드로우콜 하나라는 구조는 엔진 그대로다.

import { ContractError, ErrorCode } from './renderer/src/errors.mjs';
import { Evidence, Support } from './renderer/src/capabilities.mjs';
import { buildShapes, SHAPE_NAMES } from './m0.2a-s/src/shapes.mjs';
import { perspective, lookAt, multiply, project } from './m0.2a-s/src/mat4.mjs';

export const DRIVER_KIND = 'webgl2-wizard-lab';
export const INSTANCE_FLOATS = 20; // pos(3) quat(4) offYaw(4) size(3) color(3) emissive(3) [LAB-1]
export const MAX_PARTS = 2048;
export const CAMERA_RIG = Object.freeze({ fovY: 50, near: 0.1, far: 100, eyeOffset: Object.freeze([0, 9, 9]) });

const VS = `#version 300 es
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec3 iPos;
layout(location=3) in vec4 iQuat;
layout(location=4) in vec4 iOffYaw;
layout(location=5) in vec3 iSize;
layout(location=6) in vec3 iColor;
layout(location=7) in vec3 iEmissive;
uniform mat4 uViewProj;
uniform mat4 uView;
out vec3 vNormal;
out vec3 vColor;
out vec3 vEmissive;
out float vDepth;
vec3 rotY(vec3 p, float a) { float c = cos(a); float s = sin(a); return vec3(c * p.x + s * p.z, p.y, -s * p.x + c * p.z); }
vec3 rotQ(vec3 p, vec4 q) { return p + 2.0 * cross(q.xyz, cross(q.xyz, p) + q.w * p); }
void main() {
  vec3 p = rotY(aPos * iSize, iOffYaw.w) + iOffYaw.xyz;
  vec3 n = rotY(normalize(aNormal / iSize), iOffYaw.w);
  p = rotQ(p, iQuat) + iPos;
  n = rotQ(n, iQuat);
  vec4 world = vec4(p, 1.0);
  gl_Position = uViewProj * world;
  vDepth = -(uView * world).z;
  vNormal = n;
  vColor = iColor;
  vEmissive = iEmissive;
}`;

export const FS = `#version 300 es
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
    throw new TypeError('lab: a WebGL2RenderingContext is required (no WebGL1 fallback)');
  }
  const kindTable = new Map();
  // [LAB-3] 실행 중에 더한 메시: 이름 → 정점. 만들고 지우는 일은 다음 draw()가 장부를 거쳐 한다
  const extra = new Map();
  const retired = [];
  function defineKind(kind, parts) {
    for (const p of parts) {
      if (!SHAPE_NAMES.includes(p.shape) && !extra.has(p.shape)) throw new TypeError(`unknown shape ${p.shape} in kind ${kind}`);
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
  for (const [kind, parts] of Object.entries(kinds)) defineKind(kind, parts);
  const background = hexRgb(scene.background ?? 0x9fc5e8);
  const fog = scene.fog ?? [30, 70];
  const fogColor = hexRgb(scene.fogColor ?? scene.background ?? 0x9fc5e8);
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

  function createMesh(ctx, name, data) {
    const vbo = allocGl(ctx, 'mesh', data.byteLength, () => ({ type: 'buffer', obj: gl.createBuffer() }));
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo.obj);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    const vao = allocGl(ctx, 'vao', 64, () => ({ type: 'vao', obj: gl.createVertexArray() }));
    gl.bindVertexArray(vao.obj);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
    for (let loc = 2; loc <= 7; loc++) {
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribDivisor(loc, 1);
    }
    gl.bindVertexArray(null);
    res.meshes.set(name, { vbo, vao, count: data.length / 6 });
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
      for (const name of SHAPE_NAMES) createMesh(ctx, name, shapes[name]);
      retired.length = 0;
      for (const [name, data] of extra) createMesh(ctx, name, data); // 복구 뒤에는 살아 있는 메시를 모두 다시 올린다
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
      let rig = null;
      for (const m of retired.splice(0)) { ctx.free(m.vao.handle); ctx.free(m.vbo.handle); }
      for (const [name, data] of extra) if (!res.meshes.has(name)) createMesh(ctx, name, data);
      const byShape = new Map();
      let parts = 0;
      let unknown = 0;
      const list0 = frame.entities;
      for (let k = 0; k < list0.length; k++) {
        const e = list0[k];
        if (e.kind === 'pose.q') continue; // 앞 엔티티가 이미 가져갔다
        if (e.kind === 'camera.eye') {
          rig = e;
          continue;
        }
        if (e.kind === 'camera') {
          target = [e.x, e.y, e.z];
          continue;
        }
        const list = kindTable.get(e.kind);
        if (list === undefined) {
          unknown++;
          continue;
        }
        const q = k + 1 < list0.length && list0[k + 1].kind === 'pose.q' ? list0[k + 1] : null;
        for (const p of list) {
          let arr = byShape.get(p.shape);
          if (arr === undefined) byShape.set(p.shape, (arr = []));
          arr.push(e, p, q);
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
      for (const [name, arr] of byShape) {
        const first = o / INSTANCE_FLOATS;
        for (let i = 0; i < arr.length; i += 3) {
          const e = arr[i];
          const p = arr[i + 1];
          const q = arr[i + 2];
          const s = e.scale;
          const rot = q === null ? [0, Math.sin(e.yaw / 2), 0, Math.cos(e.yaw / 2)] : [q.x, q.y, q.z, q.yaw];
          data.set([e.x, e.y, e.z, ...rot, p.offset[0] * s, p.offset[1] * s, p.offset[2] * s, p.yaw, p.size[0] * s, p.size[1] * s, p.size[2] * s, ...p.color, ...p.emissive], o);
          o += INSTANCE_FLOATS;
        }
        ranges.push({ name, first, count: arr.length / 3 });
      }
      const surface = last.surface;
      const eye = rig !== null ? [rig.x, rig.y, rig.z] : [target[0] + CAMERA_RIG.eyeOffset[0], target[1] + CAMERA_RIG.eyeOffset[1], target[2] + CAMERA_RIG.eyeOffset[2]];
      const view = lookAt(eye, target);
      const fovY = rig !== null ? rig.yaw : CAMERA_RIG.fovY;
      const proj = perspective(fovY, surface.width / surface.height, scene.near ?? CAMERA_RIG.near, scene.far ?? CAMERA_RIG.far);
      const viewProj = multiply(proj, view);
      gl.clearColor(background[0], background[1], background[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.useProgram(res.program.obj);
      gl.uniformMatrix4fv(res.uniforms.viewProj, false, viewProj);
      gl.uniformMatrix4fv(res.uniforms.view, false, view);
      gl.uniform3fv(res.uniforms.fogColor, fogColor);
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
        gl.vertexAttribPointer(2, 3, gl.FLOAT, false, stride, base);
        gl.vertexAttribPointer(3, 4, gl.FLOAT, false, stride, base + 12);
        gl.vertexAttribPointer(4, 4, gl.FLOAT, false, stride, base + 28);
        gl.vertexAttribPointer(5, 3, gl.FLOAT, false, stride, base + 44);
        gl.vertexAttribPointer(6, 3, gl.FLOAT, false, stride, base + 56);
        gl.vertexAttribPointer(7, 3, gl.FLOAT, false, stride, base + 68);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, mesh.count, r.count);
        drawCalls++;
      }
      gl.bindVertexArray(null);
      if (gl.isContextLost()) throw lostError('LOST_DURING_DRAW');
      counters.draws++;
      last.camera = { eye, target, fovY, aspect: surface.width / surface.height };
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
        for (const m of retired.splice(0)) owned.push(m.vao.handle, m.vbo.handle);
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
  // [LAB-3] 게임이 쓰는 메시 등록 창구. 계약에는 자산 API가 없어(H-M01-08) 계약 밖의 옆문이다
  const assets = Object.freeze({
    defineMesh(name, data) { extra.set(name, data); },
    defineKind,
    retireMesh(name) {
      extra.delete(name);
      const m = res === null ? undefined : res.meshes.get(name);
      if (m !== undefined) { res.meshes.delete(name); retired.push(m); }
    },
    dropKind(kind) { kindTable.delete(kind); },
  });
  return { driver, debug, assets };
}
