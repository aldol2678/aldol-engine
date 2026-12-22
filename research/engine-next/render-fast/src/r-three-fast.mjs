// C3: three.js로 시제품 E+와 똑같은 최적화를 한 것. 같은 자세 표, 같은 정점, 같은 셰이더이고 그리는 일만 three.js가 한다.
// three.js가 매 프레임 하는 일도 줄일 수 있는 만큼 줄였다(행렬 갱신·시야 검사·정렬 끔).
import { BACKGROUND, FOG_COLOR, FOG, rgb } from '../../render-cost/lab/src/scene.mjs';
import { PackedScene, WORDS } from './packed-scene.mjs';
import { TEX_WIDTH } from './pose-stream.mjs';
import { vertexShader, fragmentShader } from './shaders.mjs';
import { cameraFor, SUN, SAVING } from './r-fast.mjs';
const THREE = globalThis.THREE;

export class ThreeFast {
  constructor(canvas, trace, o) {
    this.canvas = canvas; this.o = o; this.f = { ...SAVING, ...o.features };
    const r = this.renderer = new THREE.WebGLRenderer({ canvas, antialias: o.antialias, powerPreference: 'high-performance' });
    this.gl = r.getContext(); r.toneMapping = THREE.NoToneMapping; r.sortObjects = false; const sky = () => r.setClearColor(new THREE.Color(BACKGROUND), 1); sky();
    this.pack = new PackedScene(trace, this.f.whole);
    const p = this.pack.poses, t = this.texture = new THREE.DataTexture(p.data, TEX_WIDTH, p.rows, THREE.RGBAFormat, THREE.FloatType);
    t.needsUpdate = true;
    this.material = new THREE.RawShaderMaterial({ glslVersion: THREE.GLSL3, depthFunc: THREE.LessDepth /* 엔진과 같게. three.js 기본은 LEQUAL */, side: this.f.cull ? THREE.FrontSide : THREE.DoubleSide, vertexShader: vertexShader(this.f.flat), fragmentShader: fragmentShader(this.f.flat),
      uniforms: { uPoses: { value: t }, uView: { value: new THREE.Matrix4() }, uViewProj: { value: new THREE.Matrix4() }, uFogColor: { value: new THREE.Vector3(...rgb(FOG_COLOR)) }, uFog: { value: new THREE.Vector2(...FOG) }, uSunDir: { value: new THREE.Vector3(...SUN) } } });
    this.scene = new THREE.Scene(); this.scene.matrixWorldAutoUpdate = false;
    this.camera = new THREE.PerspectiveCamera(); this.camera.matrixWorldAutoUpdate = false;
    this.meshes = (this.f.groundLast ? [0, 1] : [0]).map(() => { const m = new THREE.Mesh(new THREE.BufferGeometry(), this.material); m.frustumCulled = false; m.matrixAutoUpdate = false; this.scene.add(m); return m; });
    this.lost = false; this.resize(o.w, o.h, o.pr);
    canvas.addEventListener('webglcontextlost', () => { this.lost = true; });
    canvas.addEventListener('webglcontextrestored', () => { sky(); this.lost = false; this.recoveries = (this.recoveries || 0) + 1; });
  }
  resize(w, h, pr) {
    Object.assign(this.o, { w, h, pr }); this.renderer.setPixelRatio(pr); this.renderer.setSize(w, h, false);
    const c = cameraFor(w, h), u = this.material.uniforms; u.uView.value.fromArray(c.view); u.uViewProj.value.fromArray(c.viewProj); this.material.uniformsNeedUpdate = true;
  }
  #vertices() { // three.js의 섞인 버퍼는 한 가지 숫자형만 담아서 네 버퍼로 나눈다
    const k = this.pack, r = k.takeVertices();
    if (k.grown) {
      const n = k.f32.length / WORDS, old = this.attrs; k.grown = false;
      this.attrs = { position: new THREE.BufferAttribute(new Float32Array(n * 3), 3), normal: new THREE.BufferAttribute(new Float32Array(n * 3), 3), color: new THREE.BufferAttribute(new Uint8Array(n * 4), 4, true), piece: new THREE.BufferAttribute(new Uint32Array(n), 1) };
      if (old) this.meshes.forEach((m) => { m.geometry.dispose(); m.geometry = new THREE.BufferGeometry(); });
      for (const m of this.meshes) for (const [name, a] of Object.entries(this.attrs)) m.geometry.setAttribute(name, a);
      this.#split(0, n);
    } else if (r) { this.#split(...r); for (const a of Object.values(this.attrs)) { a.addUpdateRange(r[0] * a.itemSize, (r[1] - r[0]) * a.itemSize); a.needsUpdate = true; } }
  }
  #split(a, b) {
    const { f32, u32 } = this.pack, { position, normal, color, piece } = this.attrs, c = new Uint32Array(color.array.buffer);
    for (let i = a, o = a * WORDS; i < b; i++, o += WORDS) { for (let k = 0; k < 3; k++) { position.array[i * 3 + k] = f32[o + k]; normal.array[i * 3 + k] = f32[o + 3 + k]; } c[i] = u32[o + 6]; piece.array[i] = u32[o + 7]; }
  }
  reset(sim) { this.pack.reset(sim); }
  read(memory, at) { this.pack.poses.read(memory, at); }
  draw(sim) {
    const k = this.pack;
    if (sim.placed.length || sim.viewChanged.length) k.sync(sim);
    if (k.grown || k.lo < k.hi) this.#vertices();
    if (k.poses.take()) this.texture.needsUpdate = true; // 이어진 여러 줄만 올리는 길이 three.js에는 없다(줄마다 한 번씩 부른다). 통째로 한 번이 더 싸다
    const [a, b] = this.meshes;
    if (b) { a.geometry.setDrawRange(k.still, k.end - k.still); b.geometry.setDrawRange(0, k.still); } else a.geometry.setDrawRange(0, k.end);
    this.renderer.render(this.scene, this.camera);
    this.calls = this.renderer.info.render.calls;
  }
  sameInput(sim) { return this.pack.sameInput(sim); }
  memory() { const m = this.renderer.info.memory; return { geometries: m.geometries, textures: m.textures, programs: this.renderer.info.programs.length }; }
  dispose() { this.meshes.forEach((m) => m.geometry.dispose()); this.material.dispose(); this.texture.dispose(); this.renderer.dispose(); this.renderer.forceContextLoss(); }
}
