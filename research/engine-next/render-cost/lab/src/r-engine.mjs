// B: 고치기 전 알돌엔진(7c88929의 계약 + 《마법사 샌드박스》 실험용 드라이버)   D·D1: 고친 엔진(이 저장소의 지금 소스)
import * as beforeFrame from '../before/renderer/src/frame.mjs';
import { RendererBackend as BeforeBackend } from '../before/renderer/src/backend.mjs';
import { RenderHost as BeforeHost, RECOVERY_CONFIRMATION } from '../before/renderer/src/host.mjs';
import { createWebGL2Driver as createBefore } from '../before/lab-driver.mjs';
import { createRenderFrame } from '../../../renderer/src/frame.mjs';
import { RendererBackend } from '../../../renderer/src/backend.mjs';
import { RenderHost } from '../../../renderer/src/host.mjs';
import { createWebGL2Driver } from '../../../m0.2a-s/src/webgl2-driver.mjs';
import { viewFor, BACKGROUND, FOG_COLOR, FOG, GROUND_COLOR, PATH_COLOR, partsOf, groundMesh } from './scene.mjs';

const BEFORE = { createRenderFrame: beforeFrame.createRenderFrame, RendererBackend: BeforeBackend, RenderHost: BeforeHost };
const AFTER = { createRenderFrame, RendererBackend, RenderHost };

const must = (r, what) => { if (!r.ok) throw Error(`엔진 ${what}: ${r.error.code} ${r.error.reason} ${r.error.message}`); return r.value; };
const ID0 = 100000; // 땅·길·카메라 번호는 조각 번호 뒤에 둔다 (엔티티는 번호 오름차순이어야 한다)
const glOf = (canvas, o) => canvas.getContext('webgl2', { alpha: true, depth: true, stencil: false, antialias: o.antialias, premultipliedAlpha: true, preserveDrawingBuffer: false, powerPreference: 'high-performance' });
const E = (id, kind, x, y, z, yaw, scale) => ({ id, kind, x, y, z, yaw, scale });

class EngineBase {
  start(canvas, o, made, engine, budget) {
    this.canvas = canvas; this.o = o; this.made = made; this.engine = engine;
    this.host = new engine.RenderHost({ webgl2: () => (this.backend = new engine.RendererBackend(made.driver)) });
    must(this.host.select('webgl2', { width: o.w, height: o.h, dpr: o.pr, ...budget }), '시작');
    this.lost = false;
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.lost = true; this.host.status(); });
    canvas.addEventListener('webglcontextrestored', () => {
      must(this.host.requestRecovery({ confirm: RECOVERY_CONFIRMATION, lostGeneration: this.host.status().lostGeneration }), '복구');
      this.lost = false; this.recoveries = (this.recoveries || 0) + 1;
    });
  }
  resize(w, h, pr) { Object.assign(this.o, { w, h, pr }); if (!this.lost) must(this.host.resize(w, h, pr), '크기 변경'); }
  present(sim) {
    const t0 = performance.now(), input = this.build(sim), t1 = performance.now();
    const frame = must(this.engine.createRenderFrame(input), '프레임'), t2 = performance.now();
    this.frame = frame;
    if (this.lost) return;
    const r = must(this.host.present(frame), '그리기');
    this.ms = { build: t1 - t0, validate: t2 - t1, present: performance.now() - t2 };
    this.calls = r.stats.drawCalls;
    this.check?.(input, r.frameChecksum);
  }
  memory() { const r = must(this.backend.inspect(), '조회').resources; return { objects: r.liveCount, bytes: r.liveBytes, device: this.made.debug.counters().deviceObjects }; }
  dispose() { const r = this.host.shutdown(); this.gl.getExtension('WEBGL_lose_context')?.loseContext(); return must(r, '종료'); }
}

const SCENE = { background: BACKGROUND, fogColor: FOG_COLOR, fog: FOG, near: 0.1, far: 400 };
export class EngineBefore extends EngineBase {
  constructor(canvas, trace, o) {
    super(); this.trace = trace; this.gl = glOf(canvas, o);
    this.boot(canvas, o);
    const A = this.made.assets;
    A.defineMesh('ground', groundMesh()); A.defineKind('ground', [{ shape: 'ground', size: [1, 1, 1], color: GROUND_COLOR }]);
    trace.road.forEach((r, i) => A.defineKind('road' + i, [{ shape: 'box', size: r.box, color: PATH_COLOR }]));
    this.kinds = new Map(); this.frags = new Set(); this.kindOf = [];
  }
  boot(canvas, o) { // 기본 256개로는 잘린 조각의 메시가 다 들어가지 않는다 (공개 설정값)
    this.start(canvas, o, createBefore({ canvas, gl: this.gl, scene: SCENE, kinds: {} }), BEFORE, { budget: { maxResources: 2048 } });
  }
  #kind(v) {
    const key = `p${v.mesh}.${v.mats.join('.')}`;
    if (!this.kinds.has(key)) {
      const A = this.made.assets, m = this.trace.meshes[v.mesh], col = v.mats.map(i => this.trace.mats[i].color);
      if (m.box) A.defineKind(key, [{ shape: 'box', size: m.box, color: col[0] }]);
      else {
        const names = [`f${v.mesh}s`, `f${v.mesh}c`];
        if (!this.frags.has(v.mesh)) { this.frags.add(v.mesh); partsOf(m).forEach((d, k) => A.defineMesh(names[k], d)); }
        A.defineKind(key, names.map((shape, k) => ({ shape, size: [1, 1, 1], color: col[k] ?? col[0] })));
      }
      this.kinds.set(key, true);
    }
    return key;
  }
  // 되풀이할 때마다 잘린 조각의 메시를 버리고 다시 만든다 (게임의 되돌리기와 같은 수명)
  reset(sim) {
    const A = this.made.assets;
    for (const k of this.kinds.keys()) A.dropKind(k);
    for (const f of this.frags) { A.retireMesh(`f${f}s`); A.retireMesh(`f${f}c`); }
    this.kinds.clear(); this.frags.clear(); this.kindOf = [];
    sim.views.forEach((v, i) => { this.kindOf[i] = this.#kind(v); });
  }
  draw(sim) {
    for (const i of sim.viewChanged) this.kindOf[i] = this.#kind(sim.views[i]);
    this.present(sim);
  }
  build(sim) {
    const out = [], P = sim.pose, c = viewFor(this.o.w / this.o.h);
    sim.views.forEach((v, i) => {
      const o = i * 7;
      out.push(E(2 * i + 1, this.kindOf[i], P[o], P[o + 1], P[o + 2], 0, 1), E(2 * i + 2, 'pose.q', P[o + 3], P[o + 4], P[o + 5], P[o + 6], 1));
    });
    let id = ID0;
    out.push(E(id++, 'ground', 0, 0, 0, 0, 1));
    this.trace.road.forEach((r, i) => out.push(E(id++, 'road' + i, ...r.pos, 0, 1), E(id++, 'pose.q', ...r.quat, 1)));
    out.push(E(id++, 'camera', ...c.target, 0, 1), E(id++, 'camera.eye', ...c.eye, c.fov, 1));
    return { version: 1, tick: sim.tick, worldId: 'wizard-sandbox-lab', entities: out, events: [] };
  }
  // 엔진이 검증하고 얼려 둔 프레임에서 되읽은 자세가 물리의 자세와 비트까지 같은가
  sameInput(sim) {
    const L = this.frame.entities, P = sim.pose; let k = 0, bad = 0;
    sim.views.forEach((v, i) => {
      const a = L[k++], q = L[k++], o = i * 7;
      if (a.id !== 2 * i + 1 || [a.x, a.y, a.z, q.x, q.y, q.z, q.yaw].some((x, j) => !Object.is(x + 0, P[o + j] + 0))) bad++;
    });
    return bad;
  }
}

// 고친 엔진. 장면을 엔티티로 옮기는 방식은 B와 같다. 다른 점은 하나: 움직이지 않은 조각은 지난 프레임에서
// 엔진이 돌려준 (얼어 있는) 엔티티를 다시 넘긴다. 엔진은 자기가 만든 그 객체만 다시 검사하지 않는다.
export class EngineAfter extends EngineBefore {
  boot(canvas, o) {
    this.start(canvas, o, createWebGL2Driver({ canvas, gl: this.gl, scene: SCENE, kinds: {}, poseKind: 'pose.q', eyeKind: 'camera.eye', faults: { noMultiDraw: this.noMultiDraw } }), AFTER, {});
    // 개발 모드(?verify=1): 고치기 전 검사기로 프레임 전체를 매번 다시 검사하고 지문까지 견준다
    if (o.verify) this.check = (input, sum) => {
      const plain = { ...input, entities: input.entities.map(e => ({ ...e })) }, old = must(beforeFrame.createRenderFrame(plain), '전체 검사');
      if (beforeFrame.frameChecksum(old) !== sum) throw Error(`전체 검사: 틱 ${input.tick}의 프레임이 고치기 전 검사기의 결과와 다르다`);
      this.verified = (this.verified || 0) + 1;
    };
  }
  get noMultiDraw() { return false; }
  reset(sim) { this.frame = null; super.reset(sim); }
  resize(w, h, pr) { this.frame = null; super.resize(w, h, pr); }
  build(sim) {
    if (!this.frame || sim.viewChanged.length) {
      let k = 0; this.at = []; // 조각 번호 → 목록에서의 자리 (이 장면에서 안 그리는 번호는 비어 있다)
      sim.views.forEach((v, i) => { this.at[i] = k; k += 2; });
      return super.build(sim);
    }
    const out = this.frame.entities.slice(), P = sim.pose;
    for (const i of sim.changed) {
      const k = this.at[i], o = i * 7;
      if (k === undefined) continue;
      out[k] = E(2 * i + 1, this.kindOf[i], P[o], P[o + 1], P[o + 2], 0, 1);
      out[k + 1] = E(2 * i + 2, 'pose.q', P[o + 3], P[o + 4], P[o + 5], P[o + 6], 1);
    }
    return { version: 1, tick: sim.tick, worldId: 'wizard-sandbox-lab', entities: out, events: [] };
  }
}
// WEBGL_multi_draw가 없는 기기에서 가는 길을 이 기기에서 강제로 켠 것
export class EngineAfterPlain extends EngineAfter { get noMultiDraw() { return true; } }
