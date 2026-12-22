// 시제품 E: 물리의 자세 목록 → 검사 → 자세 텍스처 → 그리기 한 번. 원시 WebGL2이고 RendererBackend 계약을 거치지 않는다.
import { viewFor, BACKGROUND, FOG_COLOR, FOG, rgb } from '../../render-cost/lab/src/scene.mjs';
import { perspective, lookAt, multiply } from '../../m0.2a-s/src/mat4.mjs';
import { PackedScene, WORDS } from './packed-scene.mjs';
import { ROW_FLOATS, TEX_WIDTH } from './pose-stream.mjs';
import { vertexShader, fragmentShader } from './shaders.mjs';

export const SUN = (() => { const l = Math.hypot(8, 14, 6); return [8 / l, 14 / l, 6 / l]; })();
export function cameraFor(w, h) { const c = viewFor(w / h), view = lookAt(c.eye, c.target); return { view, viewProj: multiply(perspective(c.fov, w / h, 0.1, 400), view) }; }
/** 후보별 스위치. 도구가 하나씩 켜고 끄며 잰다 */
export const PLAIN = { flat: false, cull: false, groundLast: false, whole: false }, SAVING = { ...PLAIN, flat: true };
// cull(뒷면 빼기)은 켜지 않는다: 블록이 맞닿은 가장자리 화소가 약 1% 달라진다. groundLast(땅을 마지막에)는 재 보니 이득이 없었다

export class EngineFast {
  constructor(canvas, trace, o) {
    this.canvas = canvas; this.trace = trace; this.o = o; this.f = { ...PLAIN, ...this.features, ...o.features };
    this.gl = canvas.getContext('webgl2', { alpha: true, depth: true, stencil: false, antialias: o.antialias, premultipliedAlpha: true, preserveDrawingBuffer: false, powerPreference: 'high-performance' });
    if (!this.gl) throw Error('WebGL2를 쓸 수 없다');
    this.pack = new PackedScene(trace, this.f.whole); this.lost = false; this.#open();
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.lost = true; });
    canvas.addEventListener('webglcontextrestored', () => { this.#open(); this.lost = false; this.recoveries = (this.recoveries || 0) + 1; });
  }
  get features() { return {}; }
  #open() { // GPU에 있는 것은 모두 CPU 쪽 사본에서 다시 만든다
    const gl = this.gl, sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, '#version 300 es\n' + src); gl.compileShader(s); return s; };
    const vs = sh(gl.VERTEX_SHADER, vertexShader(this.f.flat)), fs = sh(gl.FRAGMENT_SHADER, fragmentShader(this.f.flat)), p = this.program = gl.createProgram();
    gl.attachShader(p, vs); gl.attachShader(p, fs); gl.linkProgram(p); gl.deleteShader(vs); gl.deleteShader(fs);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw Error('셰이더: ' + gl.getProgramInfoLog(p) + gl.getShaderInfoLog(vs) + gl.getShaderInfoLog(fs));
    const u = (n) => gl.getUniformLocation(p, n); this.uView = u('uView'); this.uViewProj = u('uViewProj');
    gl.useProgram(p); gl.uniform1i(u('uPoses'), 0); gl.uniform3fv(u('uFogColor'), rgb(FOG_COLOR)); gl.uniform2fv(u('uFog'), FOG); gl.uniform3fv(u('uSunDir'), SUN);
    this.texture = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, TEX_WIDTH, this.pack.poses.rows);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    this.pack.poses.all();
    this.vao = gl.createVertexArray(); gl.bindVertexArray(this.vao); this.buffer = null; this.pack.grown = true;
    gl.clearColor(...rgb(BACKGROUND), 1); gl.enable(gl.DEPTH_TEST); if (this.f.cull) gl.enable(gl.CULL_FACE);
    this.#size();
  }
  #size() {
    const { w, h, pr } = this.o, gl = this.gl, c = cameraFor(w, h);
    this.canvas.width = Math.floor(w * pr); this.canvas.height = Math.floor(h * pr); gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.uniformMatrix4fv(this.uViewProj, false, c.viewProj); gl.uniformMatrix4fv(this.uView, false, c.view);
  }
  resize(w, h, pr) { Object.assign(this.o, { w, h, pr }); if (!this.lost) this.#size(); }
  #vertices() {
    const gl = this.gl, k = this.pack;
    if (k.grown) {
      if (this.buffer) gl.deleteBuffer(this.buffer);
      this.buffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer); gl.bufferData(gl.ARRAY_BUFFER, k.f32, gl.STATIC_DRAW);
      [[3, gl.FLOAT, 0], [3, gl.FLOAT, 12], [4, gl.UNSIGNED_BYTE, 24]].forEach(([n, t, at], i) => { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, n, t, i === 2, WORDS * 4, at); });
      gl.enableVertexAttribArray(3); gl.vertexAttribIPointer(3, 1, gl.UNSIGNED_INT, WORDS * 4, 28);
      k.grown = false; k.takeVertices(); return;
    }
    const r = k.takeVertices();
    if (r) gl.bufferSubData(gl.ARRAY_BUFFER, r[0] * WORDS * 4, k.f32, r[0] * WORDS, (r[1] - r[0]) * WORDS);
  }
  reset(sim) { this.pack.reset(sim); }
  read(memory, at) { this.pack.poses.read(memory, at); }
  draw(sim) {
    const gl = this.gl, k = this.pack;
    if (sim.placed.length || sim.viewChanged.length) k.sync(sim);
    if (this.lost) return;
    if (k.grown || k.lo < k.hi) this.#vertices();
    const r = k.poses.take();
    if (r) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, r[0], TEX_WIDTH, r[1] - r[0], gl.RGBA, gl.FLOAT, k.poses.data, r[0] * ROW_FLOATS);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (this.f.groundLast) { gl.drawArrays(gl.TRIANGLES, k.still, k.end - k.still); gl.drawArrays(gl.TRIANGLES, 0, k.still); this.calls = 2; }
    else { gl.drawArrays(gl.TRIANGLES, 0, k.end); this.calls = 1; }
  }
  sameInput(sim) { return this.pack.sameInput(sim); }
  memory() { return { objects: 4, bytes: this.pack.f32.byteLength + this.pack.poses.data.byteLength }; }
  dispose() {
    const gl = this.gl; gl.deleteBuffer(this.buffer); gl.deleteTexture(this.texture); gl.deleteVertexArray(this.vao); gl.deleteProgram(this.program);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
export class EngineFastSaving extends EngineFast { get features() { return SAVING; } }
