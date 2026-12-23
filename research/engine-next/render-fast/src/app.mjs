// render-cost/lab/src/app.mjs에서 가져와 시제품(E, E2)과 three.js 같은 최적화판(C3)을 더하고, 모든 방식의 CPU에 '물리에서 자세를 읽는 시간'을 넣었다.
// 화면: 전환, 나란히 보기, 측정, 손실·복구 시험, 결과 복사. 네트워크를 쓰지 않는다(페이지 CSP가 막는다).
import { Sim } from './sim.mjs';
import { EngineBefore, EngineAfter, EngineAfterPlain } from '../../render-cost/lab/src/r-engine.mjs';
import { ThreeNow, ThreeInstanced, ThreeBatched } from '../../render-cost/lab/src/r-three.mjs';
import { EngineFast, EngineFastSaving } from './r-fast.mjs';
import { ThreeFast } from './r-three-fast.mjs';

const $ = (id) => document.getElementById(id);
export const KINDS = {
  A: { cls: ThreeNow, name: 'A 지금 방식', long: 'three.js, 조각마다 메시 하나 (본게임과 같음)' },
  B: { cls: EngineBefore, name: 'B 엔진 (전)', long: '고치기 전 알돌엔진 7c88929 (그림자 없음)' },
  D: { cls: EngineAfter, name: 'D 엔진 (PR #14)', long: 'PR #14의 알돌엔진 (그림자 없음)' },
  D1: { cls: EngineAfterPlain, name: 'D1 엔진 (PR #14, 확장 없이)', long: 'PR #14의 알돌엔진, WEBGL_multi_draw가 없는 기기용 길 (그림자 없음)' },
  C: { cls: ThreeInstanced, name: 'C 인스턴싱', long: 'three.js InstancedMesh (엔진과 같은 기법)' },
  C2: { cls: ThreeBatched, name: 'C2 묶음', long: 'three.js BatchedMesh (기획서 M2안)' },
  C3: { cls: ThreeFast, name: 'C3 three.js 같은 최적화', long: 'three.js에 E2와 똑같은 최적화를 넣은 것 (그림자 없음)' },
  E: { cls: EngineFast, name: 'E 시제품', long: '시제품: 물리의 숫자 목록을 바로 검사해 올리고 한 번에 그림 (그림자 없음)' },
  E2: { cls: EngineFastSaving, name: 'E2 시제품 + GPU 절약', long: '시제품 E + 조명을 면마다 한 번만 계산 (그림자 없음)' },
};
const CONDS = { equal: '같은 조건 (그림자 끔, 같은 조명 식)', game: '게임 조건 (그림자·PBR 조명)' };
const TOUCH = matchMedia('(pointer: coarse)').matches;
const Q = new URLSearchParams(location.search);
// 화소 배율·안티에일리어싱·그림자 크기는 본게임의 기본 프리셋과 같다 (폰 medium, PC high)
const PR = Q.has('pr') ? +Q.get('pr') : Math.max(0.5, TOUCH ? Math.min(devicePixelRatio || 1, 1.5) * 0.85 : Math.min(devicePixelRatio || 1, 2));
const OPT = { antialias: !TOUCH, shadow: TOUCH ? 1024 : 2048, shadowEvery: TOUCH ? 4 : 1, verify: Q.has('verify') };

const bytes = (b64) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));
const data = (id) => $(id).textContent;
const raf = () => new Promise(f => requestAnimationFrame(f));
const sleep = (ms) => new Promise(f => setTimeout(f, ms));
const rank = (s, q) => s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)];
export function stats(list) {
  if (!list.length) return null;
  const s = Float64Array.from(list).sort();
  return { median: rank(s, 0.5), p99: rank(s, 0.99), mean: s.reduce((a, b) => a + b, 0) / s.length, max: s[s.length - 1], n: s.length };
}

let sim, trace, mode = { kinds: ['A'], cond: 'equal' }, live = [], playing = true, busy = false, last = null, serial = 0;
const meta = JSON.parse(data('lab-meta'));

function gpuName(gl) { const e = gl.getExtension('WEBGL_debug_renderer_info'); return String(gl.getParameter(e ? e.UNMASKED_RENDERER_WEBGL : gl.RENDERER)); }
let GPU = '';
const software = () => /swiftshader|llvmpipe|softpipe|software|basic render/i.test(GPU);

function make(kind, cond, host, w, h) {
  const canvas = document.createElement('canvas'); canvas.dataset.kind = kind;
  host.append(canvas);
  const r = new KINDS[kind].cls(canvas, trace, { ...OPT, cond, w, h, pr: PR });
  r.kind = kind; GPU = GPU || gpuName(r.gl);
  r.reset(sim); sim.changed.length = 0; if (r.read) sim.readers.push(r);
  return r;
}
function kill(r) { sim.readers = sim.readers.filter(x => x !== r); const c = r.canvas; const rep = r.dispose(); c.parentElement.classList.contains('pane') ? c.parentElement.remove() : c.remove(); return rep; }

/* ---- 보기 ---- */
async function show(kinds, cond) {
  const my = ++serial;
  live.splice(0).forEach(kill);
  await sim.reset(); if (my !== serial) return;
  mode = { kinds, cond };
  const st = $('stage'), n = kinds.length, wide = st.clientWidth >= st.clientHeight;
  st.style.flexDirection = wide ? 'row' : 'column';
  live = kinds.map(k => {
    const pane = document.createElement('div'); pane.className = 'pane'; pane.innerHTML = '<span></span>'; st.append(pane);
    pane.firstChild.textContent = KINDS[k].name;
    return make(k, cond, pane, Math.floor(st.clientWidth / (wide ? n : 1)), Math.floor(st.clientHeight / (wide ? 1 : n)));
  });
  hist = kinds.map(() => ({ cpu: [], gap: [] }));
  acc = 0; last = null; endAt = 0; ui();
}
let hist = [], acc = 0, endAt = 0;
function advance(n) { for (let i = 0; i < n; i++) sim.step(); }
function drawAll() {
  live.forEach((r, i) => { const t = performance.now(); r.draw(sim); push(hist[i].cpu, performance.now() - t + sim.readMs); });
  sim.consumed();
}
const push = (a, v) => { a.push(v); if (a.length > 600) a.shift(); };
let resetting = false;
function frame(ts) {
  requestAnimationFrame(frame);
  if (busy || resetting || !live.length) { last = null; return; }
  const gap = last === null ? 0 : ts - last; last = ts;
  if (!playing) return;
  if (sim.tick >= sim.length) {
    if (!endAt) endAt = ts + 900;
    if (ts < endAt) return;
    endAt = 0; const my = serial; resetting = true;
    sim.reset().then(() => { if (my === serial && !busy) { live.forEach(r => r.reset(sim)); sim.changed.length = 0; } resetting = false; });
    return;
  }
  acc = Math.min(acc + gap, 50);
  let n = 0; while (acc >= 16.6 && n < 3) { acc -= 1000 / 60; n++; }
  if (!n) return;
  if (gap) hist.forEach(h => push(h.gap, gap));
  advance(n); drawAll();
}
const f1 = (x) => x === undefined || x === null ? '–' : x < 10 ? x.toFixed(2) : x.toFixed(1);
function hud() {
  if (busy || !live.length) return;
  $('hud').textContent = live.map((r, i) => {
    const g = stats(hist[i].gap), c = stats(hist[i].cpu);
    return `${KINDS[r.kind].name}: 드로우콜 ${r.calls ?? '–'} · 프레임 ${f1(g?.median)} ms, 최악 1% ${f1(g?.p99)} ms · 그리기 CPU ${f1(c?.median)} ms` + (r.verified ? ` · 전체 검사 ${r.verified}프레임 이상 없음` : '');
  }).join('\n') + `\n틱 ${sim.tick}/${sim.length} · 물리 ${f1(sim.stepMs)} ms · 게임과 같은 자세: ${sim.matchesGame() ? '예' : '아니오'}\nGPU ${GPU}` + (software() ? '\n⚠ 소프트웨어 렌더링입니다. 이 숫자로 폰·PC 성능을 판단하지 마세요.' : '');
}
function ui() {
  document.querySelectorAll('[data-show]').forEach(b => b.setAttribute('aria-pressed', b.dataset.show === mode.kinds.join()));
  document.querySelectorAll('[data-cond]').forEach(b => b.setAttribute('aria-pressed', b.dataset.cond === mode.cond));
  $('play').textContent = playing ? '일시정지' : '계속';
  $('what').textContent = mode.kinds.map(k => KINDS[k].long).join(' / ') + (mode.cond === 'game' && mode.kinds.some(k => 'BDE'.includes(k[0]) || k === 'C3') ? ' — 엔진과 C3는 그림자를 못 그려서 조건을 바꿔도 화면이 같습니다' : '');
}

/* ---- 측정: 한 번에 하나만 살려 두고, 화면 갱신마다 1틱 계산·1번 그린다 ---- */
function gpuTimer(gl) {
  const e = gl.getExtension('EXT_disjoint_timer_query_webgl2'); if (!e) return null;
  const open = [], out = [];
  return {
    out,
    begin() { this.q = gl.createQuery(); gl.beginQuery(e.TIME_ELAPSED_EXT, this.q); },
    end() { gl.endQuery(e.TIME_ELAPSED_EXT); open.push(this.q); this.poll(); },
    poll() {
      const bad = gl.getParameter(e.GPU_DISJOINT_EXT);
      while (open.length && gl.getQueryParameter(open[0], gl.QUERY_RESULT_AVAILABLE)) { const q = open.shift(), ns = gl.getQueryParameter(q, gl.QUERY_RESULT); if (!bad) out.push(ns / 1e6); gl.deleteQuery(q); }
    },
  };
}
const JOBS = ['A', 'B', 'D', 'C', 'C2', 'C3', 'E', 'E2'].map(k => [k, 'equal']);
/* 'GPU까지 끝낸 시간'을 나눈다. 같은 장면을 세 가지로 그린다.
   sync  그대로   noPixels  화소만 뺀다(RASTERIZER_DISCARD: 명령 처리와 정점 계산은 그대로)   noDraws  그리기 명령을 뺀다(상태 바꾸기·올리기만 남음)
   sync - noPixels = 화소, noPixels - noDraws = 그리기 명령과 정점, noDraws - CPU = 나머지 명령을 GPU 쪽이 처리하는 시간 */
const DRAWS = ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced'], MULTI = ['multiDrawArraysWEBGL', 'multiDrawElementsWEBGL'];
function muteDraws(gl) {
  const e = gl.getExtension('WEBGL_multi_draw'), none = () => {};
  for (const n of DRAWS) gl[n] = none;
  if (e) for (const n of MULTI) e[n] = none;
  return () => { for (const n of DRAWS) delete gl[n]; if (e) for (const n of MULTI) delete e[n]; };
}
let results = null, multiDraw = null;
async function measureOne(kind, cond, ticks) {
  const st = $('full'); await sim.reset();
  const r = make(kind, cond, st, innerWidth, innerHeight), t = gpuTimer(r.gl);
  const s = { cpu: [], read: [], gap: [], phys: [], total: [], calls: [], build: [], validate: [], present: [], sync: [], syncCpu: [], noPixels: [], noDraws: [] };
  for (let i = 0; i < 45; i++) { await raf(); sim.step(); r.draw(sim); sim.consumed(); } // 셰이더 준비. 가르기까지 지나간다
  await sim.reset(); r.reset(sim); sim.changed.length = 0;
  let prev = null, same = 0;
  for (let i = 0; i < ticks; i++) {
    const ts = await raf();
    if (prev !== null) s.gap.push(ts - prev); prev = ts;
    sim.step();
    const t0 = performance.now();
    t?.begin(); r.draw(sim); t?.end();
    const cpu = performance.now() - t0 + sim.readMs; // 자세 읽기 + 그리기
    sim.consumed();
    s.cpu.push(cpu); s.read.push(sim.readMs); s.phys.push(sim.stepMs); s.total.push(cpu + sim.stepMs); s.calls.push(r.calls);
    if (r.ms) for (const k of ['build', 'validate', 'present']) s[k].push(r.ms[k]);
    if (sim.matchesGame()) same++;
  }
  for (let i = 0; i < 5; i++) { await raf(); t?.poll(); }
  // 화면 갱신에 묶이지 않는 값: 무너지는 한가운데(240~360틱)를 그리고 GPU가 끝낼 때까지 기다린 시간
  const one = new Uint8Array(4), gl = r.gl;
  for (const what of ['sync', 'noPixels', 'noDraws']) {
    await sim.reset(); while (sim.tick < 240) sim.step();
    r.reset(sim); r.draw(sim); sim.consumed(); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one);
    if (what === 'noPixels') gl.enable(gl.RASTERIZER_DISCARD);
    const unmute = what === 'noDraws' ? muteDraws(gl) : null;
    for (let i = 0; i < Math.min(120, ticks); i++) {
      await raf(); sim.step();
      const t0 = performance.now(); r.draw(sim); const t1 = performance.now();
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one);
      s[what].push(performance.now() - t0 + sim.readMs); if (what === 'sync') s.syncCpu.push(t1 - t0 + sim.readMs);
      sim.consumed();
    }
    gl.disable(gl.RASTERIZER_DISCARD); unmute?.();
  }
  const px = [r.canvas.width, r.canvas.height]; multiDraw = !!gl.getExtension('WEBGL_multi_draw'); kill(r);
  return { kind, cond, px, samples: { ...s, gpu: t ? t.out : [] }, same, ticks };
}
export async function measure({ rounds = 2, ticks = sim.length, jobs = JOBS } = {}) {
  busy = true; serial++; live.splice(0).forEach(kill);
  document.body.classList.add('measuring');
  let lock = null, hidden = false; const onHide = () => { if (document.hidden) hidden = true; };
  document.addEventListener('visibilitychange', onHide);
  try { lock = await navigator.wakeLock?.request('screen'); } catch { /* 없어도 된다 */ }
  const all = new Map();
  try {
    for (let k = 0; k < rounds; k++) {
      const order = k % 2 ? [...jobs].reverse() : jobs; // 뒤로 갈수록 뜨거워지는 영향을 줄이려고 홀짝으로 뒤집는다
      for (let j = 0; j < order.length; j++) {
        const [kind, cond] = order[j];
        $('progress').textContent = `측정 ${k * jobs.length + j + 1}/${rounds * jobs.length} · ${KINDS[kind].name} · ${cond === 'game' ? '게임 조건' : '같은 조건'} — 화면을 켜 둔 채 기다려 주세요`;
        const r = await measureOne(kind, cond, ticks), key = kind + '/' + cond;
        if (!all.has(key)) all.set(key, r); else { const a = all.get(key); for (const n of Object.keys(a.samples)) a.samples[n].push(...r.samples[n]); a.same += r.same; a.ticks += r.ticks; }
        await sleep(300);
      }
    }
    results = { when: new Date().toISOString(), build: meta, gpu: GPU, software: software(), ua: navigator.userAgent, dpr: devicePixelRatio, touch: TOUCH, multiDraw, options: { ...OPT, pixelRatio: PR }, rounds, hidden,
      rows: [...all.values()].map(r => ({ kind: r.kind, cond: r.cond, px: r.px, poseSame: `${r.same}/${r.ticks}`, ...Object.fromEntries(Object.entries(r.samples).map(([k, v]) => [k, stats(v)])) })) };
  } finally {
    document.removeEventListener('visibilitychange', onHide); lock?.release?.();
    document.body.classList.remove('measuring'); busy = false;
  }
  table(); await show(mode.kinds, mode.cond);
  return results;
}
const cell = (s) => s ? `${f1(s.median)} / ${f1(s.p99)}` : '–';
function table() {
  if (!results) return;
  $('rows').innerHTML = ''; $('result').hidden = false;
  for (const r of results.rows) {
    const tr = document.createElement('tr');
    for (const v of [`${KINDS[r.kind].name}${r.cond === 'game' ? ' (게임 조건)' : ''}`, `${r.calls.median} (${r.calls.max})`, cell(r.gap), `${r.cpu.mean.toFixed(3)} (${f1(r.cpu.p99)})`, `${r.sync.mean.toFixed(2)} (${f1(r.sync.p99)})`]) { const td = document.createElement('td'); td.textContent = v; tr.append(td); }
    $('rows').append(tr);
  }
  $('note').textContent = (results.software ? '⚠ 소프트웨어 렌더링 결과입니다. 폰·PC 성능으로 쓰지 마세요. ' : '') + (results.hidden ? '⚠ 측정 중 화면이 가려졌습니다. 다시 재 주세요. ' : '') + `물리 ${cell(results.rows[0].phys)} ms (모두 같은 계산)`;
}
export function report() {
  if (!results && !lossResult) return '';
  const L = ['알돌엔진 빠르게 그리기 시제품 비교 결과 (《마법사 샌드박스》 집·석탑 붕괴)', `PR #14 엔진 커밋: ${meta.engine.slice(0, 7)} · 빌드 ${meta.id}`];
  if (results) {
    const r0 = results.rows[0];
    L.push(`GPU: ${results.gpu}${results.software ? ' (소프트웨어 렌더링: 성능 판단에 쓰지 않음)' : ''}`, `화면: ${r0.px.join('×')} px, DPR ${results.dpr}, 터치 ${results.touch ? '예' : '아니오'}`, `기기: ${results.ua}`, `WEBGL_multi_draw: ${results.multiDraw ? '있음' : '없음 (C2의 드로우콜은 화면 숫자보다 많습니다)'}`, `시각: ${results.when} · ${results.rounds}회 왕복${results.hidden ? ' · 화면이 가려진 적 있음(다시 재야 함)' : ''}`, `게임 ${results.build.game.slice(0, 7)} · 고치기 전 엔진 ${results.build.before.slice(0, 7)} · PR #14 엔진 소스 ${results.build.after} · 시제품 소스 ${results.build.fast} · 빌드 ${results.build.id}`, '', '방식 | 조건 | 드로우콜 중앙/최대 | 프레임 ms 중앙/최악1% | CPU ms 평균/최악1% (그중 자세 읽기) | GPU까지 끝낸 ms 중앙/최악1% | GPU 타이머 ms | 게임과 같은 자세');
    for (const r of results.rows) L.push(`${KINDS[r.kind].name} | ${r.cond === 'game' ? '게임' : '같음'} | ${r.calls.median}/${r.calls.max} | ${cell(r.gap)} | ${r.cpu.mean.toFixed(3)} / ${f1(r.cpu.p99)} (${r.read.mean.toFixed(3)}) | ${cell(r.sync)} | ${cell(r.gpu)} | ${r.poseSame}`);
    const n2 = (x) => x.toFixed(2);
    L.push('', '엔진 내역(평균 ms): 프레임 만들기 / 계약 검증 / 제출');
    for (const r of results.rows) if (r.build) L.push(`${KINDS[r.kind].name}: ${n2(r.build.mean)} / ${n2(r.validate.mean)} / ${n2(r.present.mean)}`);
    L.push('', 'GPU까지 끝낸 시간 나누기(무너지는 한가운데, 평균 ms): 전체 / 화소를 뺀 것 / 그리기 명령도 뺀 것 / 그중 CPU');
    for (const r of results.rows) L.push(`${KINDS[r.kind].name}${r.cond === 'game' ? '(게임)' : ''}: ${n2(r.sync.mean)} / ${n2(r.noPixels.mean)} / ${n2(r.noDraws.mean)} / ${n2(r.syncCpu.mean)}`);
    L.push(`물리 ms: ${cell(r0.phys)}`);
  }
  if (lossResult) L.push('', '손실·복구: ' + lossResult.map(x => `${x.kind} ${x.ok ? '정상' : '실패'}`).join(', '));
  if (results) L.push('', JSON.stringify(results));
  return L.join('\n');
}

/* ---- 컨텍스트 손실·복구: 같은 틱의 화면이 전과 같은가 ---- */
let lossResult = null;
export function pixels(r) { // 그린 직후 같은 작업 안에서 불러야 한다
  const gl = r.gl, w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, a = new Uint8Array(w * h * 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, a); return a;
}
const until = async (f, ms) => { const t = performance.now(); while (!f()) { if (performance.now() - t > ms) return false; await sleep(20); } return true; };
export async function lossTest({ times = 2, at = 260, cond = 'game' } = {}) {
  busy = true; serial++; live.splice(0).forEach(kill); document.body.classList.add('measuring'); lossResult = [];
  try {
    for (const kind of Object.keys(KINDS)) {
      $('progress').textContent = `손실·복구 시험 · ${KINDS[kind].name}`; await raf();
      const out = { kind, ok: true, diffs: [] };
      try {
        await sim.reset(); const r = make(kind, cond, $('full'), 480, 270), ext = r.gl.getExtension('WEBGL_lose_context');
        if (!ext) throw Error('이 브라우저는 손실을 흉내 낼 수 없음');
        while (sim.tick < at) { sim.step(); r.draw(sim); sim.consumed(); }
        r.frames = 0; r.draw(sim); const before = pixels(r), mem = JSON.stringify(r.memory());
        for (let k = 0; k < times; k++) {
          ext.loseContext(); if (!await until(() => r.lost, 3000)) throw Error('손실 신호가 오지 않음');
          r.draw(sim); await sleep(60); // 잃은 동안 그려도 죽지 않는다
          ext.restoreContext(); if (!await until(() => !r.lost, 5000)) throw Error('복구되지 않음');
          r.draw(sim); const after = pixels(r); let d = 0; for (let i = 0; i < after.length; i++) if (after[i] !== before[i]) d++;
          out.diffs.push(d); if (d) out.ok = false;
        }
        out.memoryBefore = mem; out.memoryAfter = JSON.stringify(r.memory());
        while (sim.tick < at + 60) { sim.step(); r.draw(sim); sim.consumed(); } // 이어서 돌아간다
        kill(r);
      } catch (e) { out.ok = false; out.error = String(e.message || e); $('full').querySelectorAll('canvas').forEach(c => c.remove()); }
      lossResult.push(out);
    }
  } finally { document.body.classList.remove('measuring'); busy = false; }
  $('loss').textContent = '손실·복구: ' + lossResult.map(x => `${KINDS[x.kind].name} ${x.ok ? '정상' : '실패' + (x.error ? '(' + x.error + ')' : '')}`).join(' · ');
  await show(mode.kinds, mode.cond);
  return lossResult;
}

async function boot() {
  trace = JSON.parse(data('lab-trace'));
  sim = new Sim(trace, await WebAssembly.compile(bytes(data('lab-wasm'))), globalThis.HouseWasmCore.makeFacade);
  await sim.prepare();
  document.querySelectorAll('[data-show]').forEach(b => b.addEventListener('click', () => show(b.dataset.show.split(','), mode.cond).catch(fail)));
  document.querySelectorAll('[data-cond]').forEach(b => { b.title = CONDS[b.dataset.cond]; b.addEventListener('click', () => show(mode.kinds, b.dataset.cond).catch(fail)); });
  $('play').addEventListener('click', () => { playing = !playing; ui(); });
  $('again').addEventListener('click', () => { playing = true; show(mode.kinds, mode.cond).catch(fail); });
  $('measure').addEventListener('click', () => measure().catch(fail));
  $('loss-btn').addEventListener('click', () => lossTest().catch(fail));
  $('copy').addEventListener('click', async () => {
    const t = report() || '아직 결과가 없습니다. "측정 시작"을 먼저 눌러 주세요.';
    try { await navigator.clipboard.writeText(t); $('copy').textContent = '복사했습니다'; }
    catch { $('text').hidden = false; $('text').value = t; $('text').select(); $('copy').textContent = document.execCommand('copy') ? '복사했습니다' : '아래 글을 직접 복사해 주세요'; }
    setTimeout(() => { $('copy').textContent = '결과 복사'; }, 2500);
  });
  let rz = 0; addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => { if (!busy) show(mode.kinds, mode.cond).catch(fail); }, 250); });
  $('engine').innerHTML = `D·D1의 엔진: PR #14 커밋 <b>${meta.engine.slice(0, 7)}</b> · 이 페이지의 빌드 <b>${meta.id}</b>`;
  $('build').textContent = `게임 ${meta.game.slice(0, 7)} · 고치기 전 엔진 ${meta.before.slice(0, 7)} · PR #14 엔진 ${meta.engine.slice(0, 7)} (소스 ${meta.after}) · 시제품 소스 ${meta.fast} · 빌드 ${meta.id}`;
  setInterval(hud, 500);
  if (Q.has('idle')) busy = true; else { await show(['E2'], 'equal'); requestAnimationFrame(frame); }
  window.__lab = { sim, trace, KINDS, OPT, make, kill, measure, lossTest, pixels, report, show, state: () => ({ mode, live, results, busy }) };
}
function fail(e) { busy = false; document.body.classList.remove('measuring'); $('error').hidden = false; $('error').textContent = '오류: ' + (e && e.message || e); console.error(e); }
addEventListener('error', (e) => fail(e.error || e.message)); addEventListener('unhandledrejection', (e) => fail(e.reason));
boot().catch(fail);
