// driver.e2e.mjs가 브라우저 안에서 돌리는 부분. 고친 드라이버를 고치기 전 것과, 그리고 자기 자신을 막 새로 만든 것과 픽셀까지 견준다.
import * as after from '../../renderer/src/index.mjs';
import { createWebGL2Driver as createAfter, MAX_PARTS } from '../../m0.2a-s/src/webgl2-driver.mjs';
import { SHAPE_NAMES } from '../../m0.2a-s/src/shapes.mjs';
import { buildSupuliKinds, buildSupuliFrameInput } from '../../m0.2a-s/src/supuli-scene.mjs';
import { stepTick, createLoopMemory } from '../../m0.2a-s/src/supuli-loop.mjs';
import * as beforeFrame from '../lab/before/renderer/src/frame.mjs';
import { RendererBackend as BeforeBackend } from '../lab/before/renderer/src/backend.mjs';
import { RenderHost as BeforeHost } from '../lab/before/renderer/src/host.mjs';
import { createWebGL2Driver as createStock } from '../lab/before/m0.2a-s/src/webgl2-driver.mjs';
import { createWebGL2Driver as createLab } from '../lab/before/lab-driver.mjs';
import { worldToSim } from '../../../../src/core/worldforge.js';
import { createInitialState, step } from '../../../../src/core/sim.js';
import { Rng } from '../../../../src/core/rng.js';

const AFTER = { createRenderFrame: after.createRenderFrame, RendererBackend: after.RendererBackend, RenderHost: after.RenderHost };
const BEFORE = { createRenderFrame: beforeFrame.createRenderFrame, RendererBackend: BeforeBackend, RenderHost: BeforeHost };
const must = (r) => { if (!r.ok) throw new Error(`${r.error.code} ${r.error.reason} ${r.error.message}`); return r.value; };

function open(engine, create, opt, w = 320, h = 200, budget = { maxResources: 2048 }) {
  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl2', { antialias: true });
  const made = create({ canvas, gl, ...opt });
  let backend;
  const host = new engine.RenderHost({ webgl2: () => (backend = new engine.RendererBackend(made.driver)) });
  must(host.select('webgl2', { width: w, height: h, dpr: 1, budget }));
  return {
    gl, host, canvas, ...made,
    inspect: () => must(backend.inspect()),
    try: (input) => host.present(must(engine.createRenderFrame(input))),
    pixels() { const a = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4); gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, a); return a; },
    draw(input) { this.last = must(this.try(input)); this.stats = this.last.stats; const a = this.pixels(), e = gl.getError(); if (e) throw new Error(`GL 오류 ${e}`); return a; },
    close() { must(host.shutdown()); gl.getExtension('WEBGL_lose_context').loseContext(); },
  };
}
const differ = (a, b) => { let n = 0; for (let i = 0; i < a.length; i += 4) if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3]) n++; return n; };
const colours = (a) => new Set(new Uint32Array(a.buffer)).size;

/** 수풀리(M0.2A-S 장면): 고치기 전 드라이버와 비트까지 같은가 */
export async function supuli() {
  const world = worldToSim(await (await fetch('/games/supuli/world.json')).json());
  const opt = { kinds: buildSupuliKinds(world), scene: { background: 0x9fc5e8, fog: [30, 70] } };
  const a = open(BEFORE, createStock, opt, 640, 400), b = open(AFTER, createAfter, opt, 640, 400), c = open(AFTER, createAfter, { ...opt, faults: { noMultiDraw: true } }, 640, 400);
  let state = createInitialState('supuli-m1', world);
  const rng = new Rng('supuli-m1::bark');
  const sim = { step: (i) => (state = step(state, i, rng, world)), pick: (l) => l[Math.floor(rng.next() * l.length)] };
  const memory = createLoopMemory(state), out = { frames: 0, differ: 0, sums: 0, calls: [], colours: 0 };
  for (let t = 0; t < 900; t++) {
    state = stepTick(sim, state, { dx: t < 300 ? 1 : t < 600 ? -1 : 0, dy: t % 200 < 100 ? 0.5 : -0.5, attack: t % 20 === 0, interact: t % 50 === 0 }, memory).state;
    if (t % 45 !== 0) { if (t % 9 === 0) { const i = buildSupuliFrameInput(state, world); must(b.try(i)); must(c.try(i)); } continue; }
    const i = buildSupuliFrameInput(state, world), pa = a.draw(i), pb = b.draw(i), pc = c.draw(i);
    out.frames++; out.differ += differ(pa, pb) + differ(pa, pc); out.colours = Math.max(out.colours, colours(pa));
    if (a.last.frameChecksum !== b.last.frameChecksum) out.sums++;
    out.calls = [a.stats.drawCalls, b.stats.drawCalls, c.stats.drawCalls];
  }
  for (const x of [a, b, c]) x.close();
  return out;
}

const mulberry = (a) => () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
function blob(r, triangles) {
  const out = new Float32Array(triangles * 18);
  for (let t = 0; t < triangles; t++) {
    const n = [r() - 0.5, r() - 0.5, r() - 0.5], l = Math.hypot(...n), c = [r() - 0.5, r() - 0.5, r() - 0.5];
    for (let v = 0; v < 3; v++) for (let k = 0; k < 3; k++) { out[t * 18 + v * 6 + k] = c[k] + (r() - 0.5) * 1.2; out[t * 18 + v * 6 + 3 + k] = n[k] / l; }
  }
  return out;
}
const POSE = { poseKind: 'pose.q', eyeKind: 'camera.eye' };
const quat = (r) => { const q = [r() - 0.5, r() - 0.5, r() - 0.5, r() - 0.5], l = Math.hypot(...q); return q.map((x) => x / l); };

/** 메시와 종류가 실행 중에 들고 나는 무작위 장면. 고친 드라이버(두 길)를 고치기 전 실험용 드라이버, 막 만든 드라이버와 견준다 */
export async function random(seed, steps) {
  const r = mulberry(seed), int = (n) => Math.floor(r() * n), pick = (l) => l[int(l.length)];
  const scene = { background: 0x88c7f0, fogColor: 0xb6dcf5, fog: [8, 60], near: 0.1, far: 400 };
  const pose = POSE;
  const box = { shape: 'box', size: [1, 0.6, 0.8], color: 0xcba66e };
  const a = open(BEFORE, createLab, { scene, kinds: { box: [box] } });
  const b = open(AFTER, createAfter, { scene, kinds: { box: [box] }, ...pose });
  const c = open(AFTER, createAfter, { scene, kinds: { box: [box] }, ...pose, faults: { noMultiDraw: true } });
  const meshes = new Map(), kinds = new Map([['box', [box]]]); // 살아 있는 것(막 만든 드라이버에 다시 넣을 때 쓴다)
  let size = [320, 200]; // RenderHost의 복구는 처음 크기로 돌아간다(고치기 전부터 그렇다). 그래서 복구 뒤에 다시 맞춘다
  let list = [], nextMesh = 0, nextKind = 0, id = 1, kept = null;
  const out = { steps, before: 0, mutated: 0, pixels: 0, plain: 0, fresh: 0, reused: 0, loss: 0, colours: 0, maxCalls: { before: 0, multi: 0, plain: 0 }, maxRanges: 0, maxLive: 0 };
  const entity = (kind) => ({ id: (id += 1 + int(2)), kind, x: (r() - 0.5) * 9, y: (r() - 0.5) * 5, z: (r() - 0.5) * 6, yaw: r() * 6, scale: r() < 0.8 ? 1 : 0.5 + r(), q: r() < 0.7 ? quat(r) : null });
  const input = (thaw, tick) => {
    const entities = [];
    for (const e of list) {
      const { q, ...rest } = e; entities.push({ ...rest, id: e.id * 2 });
      if (q) entities.push({ id: e.id * 2 + 1, kind: 'pose.q', x: q[0], y: q[1], z: q[2], yaw: q[3], scale: 1 });
    }
    entities.push({ id: 900000, kind: 'camera', x: 0, y: 0, z: 0, yaw: 0, scale: 1 }, { id: 900001, kind: 'camera.eye', x: 0, y: 2, z: 10, yaw: 60, scale: 1 });
    if (thaw && kept) { const old = new Map(kept.map((e) => [e.id, e])); return { version: 1, tick, worldId: 'w', events: [], entities: entities.map((e) => { const o = old.get(e.id); if (o && Object.keys(e).every((k) => Object.is(e[k], o[k]))) { out.reused++; return o; } return e; }) }; }
    return { version: 1, tick, worldId: 'w', events: [], entities };
  };
  for (let s = 0; s < steps; s++) {
    for (let k = int(4); k > 0; k--) { // 새 메시와 그것을 쓰는 종류
      const names = [];
      for (let m = 1 + int(2); m > 0; m--) { const name = `m${nextMesh++}`, d = blob(r, 1 + int(r() < 0.1 ? 700 : 12)); meshes.set(name, d); names.push(name); for (const x of [a, b, c]) x.assets.defineMesh(name, d); }
      const kind = `k${nextKind++}`, parts = names.map((shape) => ({ shape, size: [1, 1 + r(), 1], offset: r() < 0.5 ? undefined : [r(), 0, r()], yaw: r() < 0.5 ? 0 : r() * 6, color: int(0x1000000), emissive: r() < 0.3 ? int(0x404040) : 0 }));
      kinds.set(kind, parts); for (const x of [a, b, c]) x.assets.defineKind(kind, parts);
      for (let n = r() < 0.7 ? 1 : int(4); n > 0; n--) list.push(entity(kind)); // 한 번, 여러 번, 또는 안 쓰임
    }
    if (r() < 0.4) list.push(entity('box'));
    if (r() < 0.2) list.push(entity('nobody'));
    list = list.filter(() => r() > (s % 25 === 24 ? 0.7 : 0.06));
    for (const e of list) { if (r() < 0.4) { e.x += (r() - 0.5) * 0.4; if (e.q) e.q = quat(r); else e.yaw += 0.1; } if (r() < 0.03) e.scale = 0.5 + r(); if (r() < 0.03) e.q = e.q ? null : quat(r); if (r() < 0.02) e.kind = 'box'; }
    if (r() < 0.6) { const used = new Set(list.map((e) => e.kind)); for (const kind of [...kinds.keys()]) if (kind !== 'box' && !used.has(kind) && r() < 0.7) { const names = kinds.get(kind).map((p) => p.shape); kinds.delete(kind); for (const x of [a, b, c]) x.assets.dropKind(kind); for (const n of names) { meshes.delete(n); for (const x of [a, b, c]) x.assets.retireMesh(n); } } }
    if (r() < 0.1) { const kind = pick([...kinds.keys()]), parts = kinds.get(kind).map((p) => ({ ...p, color: int(0x1000000) })); kinds.set(kind, parts); for (const x of [a, b, c]) x.assets.defineKind(kind, parts); }
    if (r() < 0.15) { const p = pick(kinds.get(pick([...kinds.keys()]))); if (r() < 0.6 || !p.offset) p.size[int(3)] = 0.4 + r(); else p.offset[int(3)] = r(); out.mutated++; } // 등록한 뒤 배열을 고친다(G-RC03)
    if (r() < 0.05) { size = [200 + (s % 7) * 20, 160 + (s % 5) * 10]; for (const x of [a, b, c]) must(x.host.resize(...size, 1)); }
    if (s % 40 === 39) { // 잃었다가 되살린다
      for (const x of [b, c]) {
        const ext = x.gl.getExtension('WEBGL_lose_context');
        const lost = new Promise((f) => x.canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); f(); }, { once: true })); ext.loseContext(); await lost;
        if (x.try(input(false, s)).ok) throw new Error('잃은 동안 그렸다고 한다');
        const back = new Promise((f) => x.canvas.addEventListener('webglcontextrestored', f, { once: true })); await new Promise((f) => setTimeout(f, 20)); ext.restoreContext(); await back;
        must(x.host.requestRecovery({ confirm: after.RECOVERY_CONFIRMATION, lostGeneration: x.host.status().lostGeneration }));
        must(x.host.resize(...size, 1));
      }
      out.loss++;
    }
    if (r() < 0.3) { must(b.try(input(true, s))); continue; } // b만 한 번 더 그려 두 드라이버의 이력이 갈라지게 한다
    const pa = a.draw(input(false, s)), pb = b.draw(input(r() < 0.6, s)), pc = c.draw(input(false, s));
    if (r() < 0.5) kept = must(AFTER.createRenderFrame(input(false, s))).entities;
    out.before += differ(pa, pb); // 깊이가 똑같아 그리는 순서로 갈리는 화소도 봐주지 않는다(G-RC02)
    out.pixels += pa.length / 4; out.plain += differ(pb, pc); out.colours = Math.max(out.colours, colours(pa));
    out.maxCalls = { before: Math.max(out.maxCalls.before, a.stats.drawCalls), multi: Math.max(out.maxCalls.multi, b.stats.drawCalls), plain: Math.max(out.maxCalls.plain, c.stats.drawCalls) };
    out.maxRanges = Math.max(out.maxRanges, b.debug.lastStats().ranges); out.maxLive = Math.max(out.maxLive, meshes.size);
    if (a.last.frameChecksum !== b.last.frameChecksum) throw new Error('지문이 다르다');
    if (s % 6 === 0) {
      const d = open(AFTER, createAfter, { scene, kinds: {}, ...pose }, b.gl.drawingBufferWidth, b.gl.drawingBufferHeight);
      for (const [n, m] of meshes) d.assets.defineMesh(n, m);
      for (const [k, p] of kinds) d.assets.defineKind(k, p);
      out.fresh += differ(d.draw(input(false, s)), pb); d.close();
    }
  }
  const objects = b.inspect().resources.liveCount;
  for (const x of [a, b, c]) x.close();
  return { ...out, objects };
}

const tri = (s) => new Float32Array([[-s, -s], [s, -s], [0, s]].flatMap(([x, y]) => [x, y, 0, 0, 0, 1]));
const at = (id, kind, o = {}) => ({ id, kind, x: 0, y: 0, z: 0, yaw: 0, scale: 1, ...o });
const FRONT = [at(900000, 'camera'), at(900001, 'camera.eye', { z: 5, yaw: 60 })]; // 정면에서 본다: z = 0인 면은 모두 깊이가 같다
const world = (entities, tick = 0) => ({ version: 1, tick, worldId: 'w', events: [], entities });

/** G-RC02: 깊이가 똑같은 면은 먼저 그린 쪽이 보인다. 그 순서가 고치기 전과 같은가 */
export async function order(seed, steps) {
  const scene = { background: 0, fog: [100, 200] }, out = { ion: [], steps, tied: 0, differ: 0, plain: 0, fresh: 0, stock: 0, stockTied: 0, calls: [0, 0, 0], colours: 0 };
  const trio = (kinds, w, h) => [open(BEFORE, createLab, { scene, kinds }, w, h), open(AFTER, createAfter, { scene, kinds, ...POSE }, w, h), open(AFTER, createAfter, { scene, kinds, ...POSE, faults: { noMultiDraw: true } }, w, h)];
  { // 이온이 쓴 장면: 빨강, 초록 차례로 등록하고 초록, 빨강 차례로 그린다
    const all = trio({}, 192, 192);
    for (const x of all) for (const [n, color] of [['red', 0xff0000], ['green', 0x00ff00]]) { x.assets.defineMesh(n, tri(2)); x.assets.defineKind(n, [{ shape: n, size: [1, 1, 1], color }]); }
    for (const list of [['green', 'red'], ['red', 'green']]) { const [a, b, c] = all.map((x) => x.draw(world([at(1, list[0]), at(2, list[1]), ...FRONT]))); out.ion.push([differ(a, b), differ(a, c), colours(a)]); }
    for (const x of all) x.close();
  }
  // 무작위: 한 번 쓰는 메시, 여러 번 쓰는 메시, 기본 상자의 앞면이 모두 z = 0에 겹친다. 메시를 버리고 더해 버퍼의 자리도 뒤섞는다
  const r = mulberry(seed), int = (n) => Math.floor(r() * n), abc = trio({}), kinds = new Map(), meshes = new Map(); let next = 0;
  const kind = (k, parts) => { kinds.set(k, parts); for (const x of abc) x.assets.defineKind(k, parts); };
  for (let i = 0; i < 3; i++) kind(`box${i}`, [{ shape: 'box', size: [1.5, 1, 1], offset: [0, 0, -0.5], color: int(0x1000000) }]);
  for (let s = 0; s < steps; s++) {
    for (let n = 1 + int(3); n > 0; n--) { const names = [0, 1].slice(0, 1 + int(2)).map(() => `m${next++}`); for (const m of names) { const d = tri(0.6 + r()); meshes.set(m, d); for (const x of abc) x.assets.defineMesh(m, d); } kind(`k${next}`, names.map((shape) => ({ shape, size: [1, 1, 1], offset: [r() - 0.5, r() - 0.5, 0], color: int(0x1000000) }))); }
    for (const k of [...kinds.keys()]) if (k[0] === 'k' && kinds.size > 9 && r() < 0.35) { for (const x of abc) x.assets.dropKind(k); for (const p of kinds.get(k)) { meshes.delete(p.shape); for (const x of abc) x.assets.retireMesh(p.shape); } kinds.delete(k); }
    const list = [...kinds.keys()].flatMap((k) => (r() < 0.75 ? [k] : r() < 0.5 ? [k, k] : [])).map((k) => [r(), k]).sort((x, y) => x[0] - y[0]).map(([, k], i) => at(i + 1, k, { x: (int(9) - 4) / 4, y: (int(5) - 2) / 4 }));
    const f = () => world([...list.map((e) => ({ ...e })), ...FRONT], s), [pa, pb, pc] = abc.map((x) => x.draw(f()));
    out.differ += differ(pa, pb); out.plain += differ(pa, pc); out.colours = Math.max(out.colours, colours(pa));
    abc[0].gl.depthFunc(abc[0].gl.LEQUAL); out.tied += differ(pa, abc[0].draw(f())); abc[0].gl.depthFunc(abc[0].gl.LESS); // 순서로 갈리는 화소가 정말 많은 장면인지
    out.calls = out.calls.map((n, i) => Math.max(n, abc[i].stats.drawCalls));
    if (s % 8 === 0) { const d = open(AFTER, createAfter, { scene, kinds: {}, ...POSE }); for (const [n, m] of [...meshes].reverse()) d.assets.defineMesh(n, m); for (const [k, p] of kinds) d.assets.defineKind(k, p); out.fresh += differ(d.draw(f()), pa); d.close(); }
  }
  for (const x of abc) x.close();
  // 메시를 더하지 않는 원래 드라이버는 엔티티 순서가 아니라 도형 이름 순서로 그린다. 그것도 그대로인가
  const opt = { scene, kinds: Object.fromEntries(SHAPE_NAMES.map((shape, i) => [shape, [{ shape, size: [2, 2, 2], color: (i * 0x2f4d71 + 0x40) & 0xffffff }]])) };
  const a = open(BEFORE, createStock, opt), b = open(AFTER, createAfter, opt);
  for (let s = 0; s < 20; s++) {
    const f = world(Object.keys(opt.kinds).map((k) => [r(), k]).sort((x, y) => x[0] - y[0]).map(([, k], i) => at(i + 1, k)), s), pa = a.draw(f);
    out.stock += differ(pa, b.draw(f)); a.gl.depthFunc(a.gl.LEQUAL); out.stockTied += differ(pa, a.draw(f)); a.gl.depthFunc(a.gl.LESS);
  }
  a.close(); b.close();
  return out;
}

/** G-RC03: 등록할 때 넘긴 배열과 장면 값을 나중에 고치면 고치기 전처럼 다음 그림에 나타나는가 */
export async function live() {
  const out = [], E = { x: 0.5, yaw: 0.4 };
  for (const mode of ['stock', 'lab']) {
    const size = [1, 1, 1], offset = [0, 0, 0], once = [1, 1, 1], fog = [5, 30], scene = { background: 0x88c7f0, fog, near: 0.1, far: 60 };
    const box = { shape: 'box', size, offset, color: 0xcc4422 }, opt = { scene, kinds: { box: [box] } }, stock = mode === 'stock';
    const all = stock ? [open(BEFORE, createStock, opt), open(AFTER, createAfter, opt)]
      : [open(BEFORE, createLab, opt), open(AFTER, createAfter, { ...opt, ...POSE }), open(AFTER, createAfter, { ...opt, ...POSE, faults: { noMultiDraw: true } })];
    if (!stock) for (const x of all) { x.assets.defineMesh('m', tri(1)); x.assets.defineMesh('n', tri(0.5)); x.assets.defineKind('m', [{ shape: 'm', size: once, color: 0x22aa44 }, { shape: 'n', size, offset, color: 0x2244aa }]); }
    const input = () => world([at(1, 'box', E), at(2, 'box', { x: -1.5, scale: 1.3 }), ...(stock ? [] : [at(3, 'm', { x: -0.5, y: 1 }), ...FRONT])]);
    const frames = all.map((x, i) => must((i === 0 ? BEFORE : AFTER).createRenderFrame(input()))); // 프레임도 같은 객체를 다시 낸다: 엔티티만 봐서는 바뀐 줄 모른다
    const draw = () => all.map((x, i) => { must(x.host.present(frames[i])); return x.pixels(); });
    let prev = draw(); out.push([mode, '처음', 0, Math.max(...prev.slice(1).map((p) => differ(prev[0], p)))]);
    const steps = { 'size 한 칸': () => { size[1] = 2; }, 'size 다른 칸': () => { size[0] = 0.5; size[2] = 1.5; }, offset: () => { offset[1] = 0.7; }, '되돌리기': () => { size.splice(0, 3, 1, 1, 1); offset[1] = 0; }, fog: () => { fog[0] = 1; fog[1] = 9; },
      ...(stock ? {} : { '한 번 쓰는 메시의 size': () => { once[0] = 1.7; }, 'near': () => { scene.near = 5.2; }, 'far': () => { scene.near = 0.1; scene.far = 5.2; } }) };
    for (const [name, change] of Object.entries(steps)) { change(); const now = draw(); out.push([mode, name, differ(now[0], prev[0]), Math.max(...now.slice(1).map((p) => differ(now[0], p)))]); prev = now; }
    for (const x of all) x.close();
  }
  return out;
}

/** 정점 배열은 등록할 때 베낀다. 바꾸려면 정해진 순서로 다시 등록한다 */
export async function update() {
  const scene = { background: 0x88c7f0, fog: [100, 200] }, out = { copied: [], safe: 0, keep: 0, changed: 0, live: [], closed: [] };
  const held = (x) => x.debug.counters().glCreates - x.debug.counters().glDeletes;
  const lose = async (x) => { // 돌려주는 값: 컨텍스트와 함께 사라져서 지울 수 없는 객체 수
    const gone = held(x);
    const ext = x.gl.getExtension('WEBGL_lose_context'), lost = new Promise((f) => x.canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); f(); }, { once: true }));
    ext.loseContext(); await lost; x.try(input());
    const back = new Promise((f) => x.canvas.addEventListener('webglcontextrestored', f, { once: true })); await new Promise((f) => setTimeout(f, 20)); ext.restoreContext(); await back;
    must(x.host.requestRecovery({ confirm: after.RECOVERY_CONFIRMATION, lostGeneration: x.host.status().lostGeneration }));
    return gone;
  };
  const parts = (shape) => [{ shape, size: [1, 1, 1], color: 0xcc4422 }, { shape: 'box', size: [0.4, 0.4, 0.4], offset: [1.4, 0, 0], color: 0x2244aa }];
  const input = () => world([at(1, 'rock', { yaw: 0.3 }), at(2, 'twin', { x: -1.5 }), ...FRONT]); // 두 종류가 한 메시를 나눠 쓴다
  const make = (engine, create, extra) => open(engine, create, { scene, kinds: {}, ...extra });
  const put = (x, name, data) => { x.assets.defineMesh(name, data); for (const k of ['rock', 'twin']) x.assets.defineKind(k, parts(name)); };
  const fresh = (data) => { const d = make(AFTER, createAfter, POSE); put(d, 'only', data); const p = d.draw(input()); d.close(); return p; };
  for (const faults of [{}, { noMultiDraw: true }]) {
    const x = make(AFTER, createAfter, { ...POSE, faults });
    const data = blob(mulberry(5), 40), want = fresh(data);
    put(x, 'm0', data); data.fill(0.5); // 첫 그림 전에 원본을 고친다
    out.copied.push(differ(x.draw(input()), want)); data.fill(-0.5); out.copied.push(differ(x.draw(input()), want));
    let gone = await lose(x); out.copied.push(differ(x.draw(input()), want));
    let prev = want;
    for (let n = 1; n <= 60; n++) { // 삼각형 수를 바꿔 가며 되풀이한다
      const next = blob(mulberry(100 + n), 1 + (n * 7) % 50);
      if (n % 2) { put(x, `m${n}`, next); x.assets.retireMesh(`m${n - 1}`); } // 권하는 순서: 새 이름으로 등록 → 종류를 바꿔 단다 → 옛것을 버린다
      else { for (const k of ['rock', 'twin']) x.assets.dropKind(k); x.assets.retireMesh(`m${n - 1}`); put(x, `m${n}`, next); } // 버리고 다시 등록
      const got = x.draw(input()), expect = fresh(next); out[n % 2 ? 'safe' : 'keep'] += differ(got, expect); if (differ(got, prev) > 100) out.changed++; prev = got;
      if (n === 60) { gone = await lose(x); out.copied.push(differ(x.draw(input()), got)); }
      if (n % 20 === 0) out.live.push([x.inspect().resources.liveCount, x.inspect().resources.liveBytes].join());
    }
    { // 틀린 자료: 권하는 순서면 옛 그림이 그대로 남는다
      let threw = false; try { put(x, 'broken', new Float32Array(18).fill(NaN)); } catch (e) { threw = e instanceof TypeError; }
      out.refused = (out.refused ?? true) && threw && differ(x.draw(input()), prev) === 0;
    }
    { // 같은 이름을 그대로 쓰는 순서
      const same = blob(mulberry(999), 30); for (const k of ['rock', 'twin']) x.assets.dropKind(k); x.assets.retireMesh('m60'); put(x, 'm60', same); out.keep += differ(x.draw(input()), fresh(same));
    }
    const r = must(x.host.shutdown()); out.closed.push(x.debug.counters().deviceObjects, held(x) - gone, r.unreleased ?? r.orphanCount ?? 0); out.gone = gone;
  }
  return out;
}

/** 실패한 뒤에도 이어서 바르게 그리는가, 잘못 쓰면 거절하는가, 닫으면 다 돌려주는가 */
export async function faults() {
  const out = {}, scene = { fog: [8, 60] }, box = { shape: 'box', size: [1, 1, 1], color: 0xff8800 };
  const E = (id, kind, x = 0) => ({ id, kind, x, y: 0, z: 0, yaw: 0.3, scale: 1 }), F = (entities) => ({ version: 1, tick: 0, worldId: 'w', events: [], entities });
  const few = () => F([E(1, 'box'), E(2, 'box', 2)]), many = (n) => F(Array.from({ length: n }, (_, i) => E(i + 1, 'box', i % 9)));
  const b = open(AFTER, createAfter, { scene, kinds: { box: [box] } });
  const good = b.draw(few());
  const over = b.try(many(MAX_PARTS + 1));
  out.over = over.ok ? 'ok' : `${over.error.code} ${over.error.reason}`;
  out.full = b.try(many(MAX_PARTS)).ok;
  out.afterOver = differ(b.draw(few()), good);
  // 자원 예산이 모자라 정점 버퍼를 못 키운 프레임 뒤에, 메시를 버리면 다시 그린다
  const live = b.inspect().resources.liveBytes, d = open(AFTER, createAfter, { scene, kinds: { box: [box] } }, 320, 200, { maxBytes: live + 60000 });
  d.draw(few());
  d.assets.defineMesh('big', blob(mulberry(3), 4000)); d.assets.defineKind('big', [{ ...box, shape: 'big' }]);
  const no = d.try(F([E(1, 'box'), E(2, 'big')]));
  out.budget = no.ok ? 'ok' : no.error.code;
  const wide = open(AFTER, createAfter, { scene, kinds: { box: [box] } });
  wide.assets.defineMesh('big', blob(mulberry(3), 4000)); wide.assets.defineKind('big', [{ ...box, shape: 'big' }]);
  out.grown = wide.try(F([E(1, 'box'), E(2, 'big')])).ok; out.afterGrown = differ(wide.draw(few()), good);
  const refuses = (f) => { try { f(); return false; } catch (e) { return e instanceof TypeError; } };
  const A = wide.assets, tri = new Float32Array(18);
  out.refused = [() => A.defineMesh('big', tri), () => A.defineMesh('box', tri), () => A.defineMesh('', tri), () => A.defineMesh('m', new Float32Array(17)), () => A.defineMesh('m', new Float32Array(0)), () => A.defineMesh('m', [...tri]),
    () => A.defineMesh('m', new Float32Array(18).fill(NaN)), () => A.retireMesh('big'), () => A.retireMesh('box'), () => A.retireMesh('none'), () => A.defineKind('k', [{ ...box, shape: 'none' }])].map(refuses);
  out.afterRefused = differ(wide.draw(few()), good);
  out.closed = [b, d, wide].map((x) => { const r = must(x.host.shutdown()); return [r.unreleased ?? r.orphanCount ?? 0, x.debug.counters().deviceObjects, x.debug.counters().glCreates - x.debug.counters().glDeletes]; });
  out.report = JSON.stringify(out.closed);
  return out;
}
