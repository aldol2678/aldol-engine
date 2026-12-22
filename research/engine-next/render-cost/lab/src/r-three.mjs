// A: three.js 지금 방식(조각마다 Mesh)   C: three.js InstancedMesh(엔진과 같은 기법)   C2: three.js BatchedMesh(기획서 M2안)
// THREE는 본게임 index.html에 들어 있는 것을 빌드할 때 그대로 꺼내 쓴다 (r186).
import { viewFor, BACKGROUND, FOG_COLOR, FOG, GROUND, GROUND_COLOR, PATH_COLOR, FS, rgb, partsOf } from './scene.mjs';
const THREE = globalThis.THREE;

// 같은 조건: 엔진 드라이버와 같은 조명 식을 three.js 셰이더로 쓴다. 컬링도 엔진처럼 끈다
const EQ_VS = `
uniform vec3 uColor;
out vec3 vNormal; out vec3 vColor; out vec3 vEmissive; out float vDepth;
#include <batching_pars_vertex>
void main() {
  mat4 m = modelMatrix; vec3 c = uColor;
  #ifdef USE_INSTANCING
    m = m * instanceMatrix;
  #endif
  #ifdef USE_INSTANCING_COLOR
    c = instanceColor.rgb;
  #endif
  #ifdef USE_BATCHING
    m = m * getBatchingMatrix(getIndirectIndex(gl_DrawID));
  #endif
  #ifdef USE_BATCHING_COLOR
    c = getBatchingColor(getIndirectIndex(gl_DrawID)).rgb;
  #endif
  mat3 r = mat3(m);
  vec4 world = m * vec4(position, 1.0);
  gl_Position = projectionMatrix * viewMatrix * world;
  vDepth = -(viewMatrix * world).z;
  vNormal = r * (normal / vec3(dot(r[0], r[0]), dot(r[1], r[1]), dot(r[2], r[2])));
  vColor = c; vEmissive = vec3(0.0);
}`;
const raw = (hex) => new THREE.Color().setRGB(...rgb(hex), THREE.LinearSRGBColorSpace); // 변환 없이 그대로 싣는 색

class ThreeBase {
  constructor(canvas, trace, o) {
    this.trace = trace; this.o = o; this.canvas = canvas; this.game = o.cond === 'game';
    const r = this.renderer = new THREE.WebGLRenderer({ canvas, antialias: o.antialias, powerPreference: 'high-performance' });
    this.gl = r.getContext();
    r.setPixelRatio(o.pr); r.setSize(o.w, o.h, false);
    const s = this.scene = new THREE.Scene();
    s.background = new THREE.Color(BACKGROUND);
    this.camera = new THREE.PerspectiveCamera(74, 1, 0.1, 400);
    if (this.game) { // index.html의 값 그대로
      r.shadowMap.enabled = true; r.shadowMap.type = THREE.PCFShadowMap; r.shadowMap.autoUpdate = false;
      r.outputColorSpace = THREE.SRGBColorSpace; r.toneMapping = THREE.ACESFilmicToneMapping; r.toneMappingExposure = 1.12;
      s.fog = new THREE.Fog(FOG_COLOR, ...FOG);
      s.add(new THREE.HemisphereLight(0xcfe8ff, 0x6f9a52, 0.95));
      const sun = new THREE.DirectionalLight(0xfff2d8, 2.0), c = sun.shadow.camera;
      sun.position.set(38, 52, 24); sun.castShadow = true; sun.shadow.mapSize.set(o.shadow, o.shadow);
      c.left = -45; c.right = 45; c.top = 45; c.bottom = -45; c.far = 160; sun.shadow.bias = -0.0006;
      s.add(sun, new THREE.AmbientLight(0xffffff, 0.12));
      this.sun = sun;
    } else { r.shadowMap.enabled = false; r.toneMapping = THREE.NoToneMapping; }
    this.mats = new Map(); this.boxes = new Map();
    this.view();
    const ground = new THREE.Mesh(new THREE.CircleGeometry(GROUND.r, GROUND.seg), this.mat('ground', GROUND_COLOR, 1));
    ground.rotation.x = -Math.PI / 2; ground.receiveShadow = true; s.add(ground);
    this.road();
    this.lost = false; this.frames = 0;
    canvas.addEventListener('webglcontextlost', () => { this.lost = true; });
    canvas.addEventListener('webglcontextrestored', () => { this.lost = false; this.recoveries = (this.recoveries || 0) + 1; r.shadowMap.needsUpdate = true; this.frames = 0; });
  }
  view() {
    const a = this.o.w / this.o.h, v = viewFor(a), c = this.camera;
    c.fov = v.fov; c.aspect = a; c.position.set(...v.eye); c.lookAt(...v.target); c.updateProjectionMatrix();
  }
  resize(w, h, pr) { Object.assign(this.o, { w, h, pr }); this.renderer.setPixelRatio(pr); this.renderer.setSize(w, h, false); this.view(); this.frames = 0; }
  mat(key, color, rough) {
    if (!this.mats.has(key)) this.mats.set(key, this.game ? new THREE.MeshStandardMaterial({ color, roughness: rough })
      : new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, side: THREE.DoubleSide, vertexShader: EQ_VS, fragmentShader: FS.replace(/^#version.*\n/, ''),
        uniforms: { uColor: { value: new THREE.Vector3(...rgb(color)) }, uFogColor: { value: new THREE.Vector3(...rgb(FOG_COLOR)) }, uFog: { value: new THREE.Vector2(...FOG) }, uSunDir: { value: new THREE.Vector3(8, 14, 6).normalize() } } }));
    return this.mats.get(key);
  }
  matOf(i) { const m = this.trace.mats[i]; return this.mat(i, m.color, m.rough); }
  boxGeo(b) { const k = b.map(x => x.toFixed(2)).join(); if (!this.boxes.has(k)) this.boxes.set(k, new THREE.BoxGeometry(...b)); return this.boxes.get(k); }
  road() {
    for (const r of this.trace.road) {
      const m = new THREE.Mesh(this.boxGeo(r.box), this.mat('path', PATH_COLOR, 1));
      m.position.set(...r.pos); m.quaternion.set(...r.quat); m.receiveShadow = true; this.scene.add(m);
    }
  }
  fragMesh(v) { // 게임의 makeFragment와 같은 모양: 한 버퍼에 [겉, 단면] 두 묶음
    const d = this.trace.meshes[v.mesh], g = new THREE.BufferGeometry(), n = d.pos.length / 3;
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(d.pos), 3)); g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(d.nor), 3));
    g.addGroup(0, d.skin, 0); g.addGroup(d.skin, n - d.skin, 1);
    const m = new THREE.Mesh(g, v.mats.length === 1 ? this.matOf(v.mats[0]) : v.mats.map(i => this.matOf(i)));
    m.castShadow = m.receiveShadow = true; m.userData.frag = true;
    return m;
  }
  place(m, sim, i) { const P = sim.pose, o = i * 7; m.position.set(P[o], P[o + 1], P[o + 2]); m.quaternion.set(P[o + 3], P[o + 4], P[o + 5], P[o + 6]); }
  drop(m) { if (!m) return; this.scene.remove(m); if (m.userData.frag) m.geometry.dispose(); }
  draw(sim) {
    this.sync(sim);
    // 게임처럼 터치 기기에서는 그림자를 66 ms(4틱)에 한 번만 다시 그린다
    if (this.game && this.frames++ % this.o.shadowEvery === 0) this.renderer.shadowMap.needsUpdate = true;
    this.renderer.render(this.scene, this.camera);
    this.calls = this.renderer.info.render.calls;
  }
  memory() { const m = this.renderer.info.memory; return { geometries: m.geometries, textures: m.textures, programs: this.renderer.info.programs.length, objects: this.scene.children.length }; }
  dispose() {
    this.scene.traverse(o => { o.geometry?.dispose(); if (o.isInstancedMesh || o.isBatchedMesh) o.dispose(); });
    this.mats.forEach(m => m.dispose()); this.boxes.forEach(g => g.dispose()); this.sun?.dispose();
    this.renderer.dispose(); this.renderer.forceContextLoss();
  }
}

export class ThreeNow extends ThreeBase {
  reset(sim) { (this.list || []).forEach(m => this.drop(m)); this.list = []; sim.views.forEach((v, i) => this.#put(sim, i)); this.frames = 0; }
  #put(sim, i) {
    const v = sim.views[i], d = this.trace.meshes[v.mesh], old = this.list[i];
    if (old && old.userData.mesh === v.mesh) { old.material = v.mats.length === 1 ? this.matOf(v.mats[0]) : v.mats.map(k => this.matOf(k)); return; } // 그을음: 재질만 바뀐다
    this.drop(old);
    const m = d.box ? new THREE.Mesh(this.boxGeo(d.box), this.matOf(v.mats[0])) : this.fragMesh(v);
    m.castShadow = m.receiveShadow = true; m.userData.mesh = v.mesh;
    this.place(m, sim, i); this.scene.add(m); this.list[i] = m;
  }
  sync(sim) {
    for (const i of sim.viewChanged) this.#put(sim, i);
    for (const i of sim.changed) if (this.list[i]) this.place(this.list[i], sim, i);
  }
  sameInput(sim) {
    const P = sim.pose; let bad = 0;
    this.list.forEach((m, i) => { const o = i * 7, p = m.position, q = m.quaternion; if ([p.x, p.y, p.z, q.x, q.y, q.z, q.w].some((x, j) => !Object.is(x + 0, P[o + j] + 0))) bad++; });
    return bad;
  }
}

const _m = new THREE.Matrix4(), _p = new THREE.Vector3(), _q = new THREE.Quaternion(), _s = new THREE.Vector3();
const compose = (sim, i, b) => { const P = sim.pose, o = i * 7; return _m.compose(_p.set(P[o], P[o + 1], P[o + 2]), _q.set(P[o + 3], P[o + 4], P[o + 5], P[o + 6]), b ? _s.set(...b) : _s.set(1, 1, 1)); };
// GPU로 가는 행렬(f32)이 물리의 자세로 만든 행렬과 같은가
const sameMatrix = (arr, at, m) => m.elements.every((x, j) => Object.is(Math.fround(x) + 0, arr[at + j] + 0));

export class ThreeInstanced extends ThreeBase {
  constructor(...a) { super(...a); this.unit = new THREE.BoxGeometry(1, 1, 1); this.groups = new Map(); this.frags = []; }
  // 게임 조건은 재질마다 한 묶음, 같은 조건은 엔진처럼 한 묶음에 색만 인스턴스로
  #group(mat) {
    const k = this.game ? mat : 'all';
    if (!this.groups.has(k)) {
      const m = new THREE.InstancedMesh(this.unit, this.game ? this.matOf(mat) : this.mat('inst', 0xffffff, 1), 800);
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage); m.castShadow = m.receiveShadow = true; m.frustumCulled = false; m.count = 0;
      if (!this.game) m.setColorAt(0, raw(0xffffff));
      this.scene.add(m); this.groups.set(k, { m, ids: [] });
    }
    return this.groups.get(k);
  }
  reset(sim) { this.frags.forEach(m => this.drop(m)); this.frags = []; this.#layout(sim); this.frames = 0; }
  #layout(sim) { // 잘리거나 그을 때만 다시 나눈다
    this.groups.forEach(g => { g.ids.length = 0; }); this.slot = [];
    sim.views.forEach((v, i) => {
      const d = this.trace.meshes[v.mesh];
      if (d.box) {
        const g = this.#group(v.mats[0]), k = g.ids.length; g.ids.push(i); this.slot[i] = [g, k, d.box];
        g.m.setMatrixAt(k, compose(sim, i, d.box));
        if (!this.game) { g.m.setColorAt(k, raw(this.trace.mats[v.mats[0]].color)); g.m.instanceColor.needsUpdate = true; }
        g.m.instanceMatrix.needsUpdate = true;
      } else {
        let m = this.frags[i];
        if (!m || m.userData.mesh !== v.mesh) { this.drop(m); m = this.frags[i] = this.fragMesh(v); m.userData.mesh = v.mesh; this.scene.add(m); }
        m.material = v.mats.length === 1 ? this.matOf(v.mats[0]) : v.mats.map(k => this.matOf(k));
        this.place(m, sim, i);
      }
    });
    this.groups.forEach(g => { g.m.count = g.ids.length; g.m.visible = g.ids.length > 0; });
  }
  sync(sim) {
    if (sim.viewChanged.length) return this.#layout(sim);
    for (const i of sim.changed) {
      const s = this.slot[i];
      if (s) { s[0].m.setMatrixAt(s[1], compose(sim, i, s[2])); s[0].m.instanceMatrix.needsUpdate = true; } else if (this.frags[i]) this.place(this.frags[i], sim, i);
    }
  }
  sameInput(sim) {
    let bad = 0;
    this.slot.forEach(([g, k, b], i) => { if (!sameMatrix(g.m.instanceMatrix.array, k * 16, compose(sim, i, b))) bad++; });
    this.frags.forEach((m, i) => { if (!sameMatrix(Float32Array.from(m.matrixWorld.elements), 0, compose(sim, i))) bad++; });
    return bad;
  }
}

export class ThreeBatched extends ThreeBase {
  constructor(...a) { super(...a); this.unit = new THREE.BoxGeometry(1, 1, 1).toNonIndexed(); this.unit.deleteAttribute('uv'); this.batches = new Map(); }
  #batch(mat) {
    const k = this.game ? mat : 'all';
    if (!this.batches.has(k)) {
      const m = new THREE.BatchedMesh(900, 12000, 0, this.game ? this.matOf(mat) : this.mat('batch', 0xffffff, 1));
      m.castShadow = m.receiveShadow = true; m.frustumCulled = false; m.perObjectFrustumCulled = false; m.sortObjects = false;
      this.scene.add(m); this.batches.set(k, { m, box: m.addGeometry(this.unit), geo: new Map() });
    }
    return this.batches.get(k);
  }
  reset(sim) { // 잘린 조각의 지오메트리까지 통째로 비우고 새로 담는다
    this.batches.forEach(b => { this.scene.remove(b.m); b.m.dispose(); }); this.batches.clear(); this.items = [];
    sim.views.forEach((v, i) => this.#put(sim, i)); this.frames = 0;
  }
  #put(sim, i) {
    const v = sim.views[i], d = this.trace.meshes[v.mesh];
    (this.items[i] || []).forEach(([b, id]) => b.m.deleteInstance(id));
    this.items[i] = (d.box ? [null] : partsOf(d)).map((data, k) => {
      const mat = v.mats[k] ?? v.mats[0], b = this.#batch(mat), key = v.mesh + '.' + k;
      let g = b.box;
      if (data) {
        if (!b.geo.has(key)) {
          const geo = new THREE.BufferGeometry(), buf = new THREE.InterleavedBuffer(data, 6), n = data.length / 6, pos = new Float32Array(n * 3), nor = new Float32Array(n * 3);
          for (let j = 0; j < n; j++) for (let c = 0; c < 3; c++) { pos[j * 3 + c] = buf.array[j * 6 + c]; nor[j * 3 + c] = buf.array[j * 6 + 3 + c]; }
          geo.setAttribute('position', new THREE.BufferAttribute(pos, 3)); geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
          b.geo.set(key, b.m.addGeometry(geo));
        }
        g = b.geo.get(key);
      }
      const id = b.m.addInstance(g);
      b.m.setMatrixAt(id, compose(sim, i, d.box));
      if (!this.game) b.m.setColorAt(id, raw(this.trace.mats[mat].color));
      return [b, id];
    });
  }
  sync(sim) {
    for (const i of sim.viewChanged) this.#put(sim, i);
    for (const i of sim.changed) { const L = this.items[i]; if (L) { const m = compose(sim, i, this.trace.meshes[sim.views[i].mesh].box); for (const [b, id] of L) b.m.setMatrixAt(id, m); } }
  }
  sameInput(sim) {
    let bad = 0; const m = new THREE.Matrix4();
    this.items.forEach((L, i) => { for (const [b, id] of L) { b.m.getMatrixAt(id, m); if (!sameMatrix(Float32Array.from(m.elements), 0, compose(sim, i, this.trace.meshes[sim.views[i].mesh].box))) bad++; } });
    return bad;
  }
}
