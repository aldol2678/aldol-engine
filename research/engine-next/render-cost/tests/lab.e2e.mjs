/* 단일 HTML(render-cost-lab.html)을 실제 브라우저에서 확인한다. 《마법사 샌드박스》 lab/engine-render/tests/lab.e2e.js(8e23a94)에서 옮겨 와 고친 엔진(D, D1)을 더했다.
     node lab.e2e.mjs [--perf [--equal]] [--only input,looks,leaks,loss,verify,page] [--shots 폴더] [--wizard wizard-sandbox 폴더]
   --wizard를 주면 '지금 방식(A)'이 실제 게임 화면과 같은지도 본다(게임 화면 PNG는 그 저장소에만 있다).
   성능 숫자(--perf)는 이 컴퓨터의 CPU·소프트웨어 렌더링 값이다. 폰 성능이 아니다. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(import.meta.url)('playwright');
const LAB = path.join(path.dirname(fileURLToPath(import.meta.url)), '../lab'), URL0 = 'file://' + path.join(LAB, 'render-cost-lab.html');
const arg = (n) => { const i = process.argv.indexOf(n); return i < 0 ? null : process.argv[i + 1]; };
const PERF = process.argv.includes('--perf'), SHOTS = arg('--shots'), WIZARD = arg('--wizard');
let pass = 0, fail = 0; const say = (ok, name, extra = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`); };
const KINDS = [['A', 'equal'], ['B', 'equal'], ['D', 'equal'], ['D1', 'equal'], ['C', 'equal'], ['C2', 'equal'], ['A', 'game'], ['C', 'game'], ['C2', 'game']];

/* 페이지 안에서 도는 도우미. GL 호출은 렌더러가 스스로 센 값과 따로, 브라우저 함수에서 직접 센다 */
const HOOK = () => {
  const P = WebGL2RenderingContext.prototype, C = window.__gl = { draws: 0, subs: 0, live: 0, noop: false, kinds: {} };
  for (const n of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements']) { const f = P[n]; P[n] = function (...a) { C.draws++; C.subs++; if (!C.noop) return f.apply(this, a); }; }
  for (const n of ['Buffer', 'Texture', 'Program', 'Shader', 'VertexArray', 'Framebuffer', 'Renderbuffer', 'Sampler']) {
    const c = P['create' + n], d = P['delete' + n], alive = new WeakSet();
    P['create' + n] = function (...a) { const o = c.apply(this, a); if (o) { alive.add(o); C.live++; C.kinds[n] = (C.kinds[n] || 0) + 1; } return o; };
    P['delete' + n] = function (o) { if (o && alive.delete(o)) { C.live--; C.kinds[n]--; } return d.call(this, o); };
  }
  const g = P.getExtension; P.getExtension = function (n) {
    const e = g.call(this, n);
    if (n === 'WEBGL_multi_draw' && e && !e.__h) { e.__h = 1; for (const k of ['multiDrawArraysWEBGL', 'multiDrawElementsWEBGL']) { const f = e[k]; e[k] = function (...a) { C.draws++; C.subs += a[a.length - 1]; if (!C.noop) return f.apply(e, a); }; } }
    return e;
  };
};
const TOOLS = () => {
  const L = window.__lab, host = document.createElement('div'); host.id = 'probe'; host.style.cssText = 'position:fixed;left:0;top:0;width:960px;height:540px;z-index:99'; document.body.append(host);
  window.T = {
    async at(kind, cond, tick, each) { await L.sim.reset(); const r = L.make(kind, cond, host, 960, 540); __gl.noop = true; while (L.sim.tick < tick) { L.sim.step(); r.draw(L.sim); each?.(r); L.sim.consumed(); } __gl.noop = false; return r; },
    diff(a, b) { let n = 0, big = 0, sum = 0, max = 0; for (let i = 0; i < a.length; i += 4) { const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])); if (d) n++; if (d > 8) big++; sum += d; if (d > max) max = d; } const px = a.length / 4; return { any: n / px, big: big / px, mean: sum / px, max }; },
  };
};
const pct = (x) => (x * 100).toFixed(3) + '%', show = (d) => `다른 화소 ${pct(d.any)}, 8단계 넘게 다른 화소 ${pct(d.big)}, 평균 차이 ${d.mean.toFixed(3)}/255`;

async function open(browser, q = '?idle&pr=1', opt = {}) {
  const page = await browser.newPage({ viewport: { width: 960, height: 800 }, ...opt }), bad = [], reqs = [];
  page.on('pageerror', e => bad.push(String(e.stack || e))); page.on('console', m => { if (m.type() === 'error') bad.push(m.text()); });
  page.on('request', r => { if (!/^(file|data|blob):/.test(r.url())) reqs.push(r.url()); });
  await page.addInitScript(HOOK); await page.goto(URL0 + q); await page.waitForFunction(() => window.__lab, null, { timeout: 60000 }); await page.evaluate(TOOLS);
  page.bad = bad; page.reqs = reqs; return page;
}

async function input(b) { // 같은 틱 → 같은 자세, 드로우콜
  await Promise.all(KINDS.map(async ([k, c]) => {
    const p = await open(b), r = await p.evaluate(async ([k, c]) => {
      const L = __lab; let poseBad = 0, inBad = 0, callBad = 0; const calls = [], subs = [];
      const r = await T.at(k, c, L.sim.length, (r) => { if (!L.sim.matchesGame()) poseBad++; if (r.sameInput(L.sim)) inBad++; if (r.calls !== __gl.draws) callBad++; calls.push(__gl.draws); subs.push(__gl.subs); __gl.draws = __gl.subs = 0; });
      L.kill(r); const m = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
      return { poseBad, inBad, callBad, before: calls[10], median: m(calls), max: Math.max(...calls), subs: m(subs) };
    }, [k, c]);
    say(!r.poseBad, `${k}/${c} 600틱 모두 게임과 같은 자세`, `다른 틱 ${r.poseBad}`);
    say(!r.inBad, `${k}/${c} 렌더러가 받은 자세가 물리와 같다`, `다른 틱 ${r.inBad}`);
    say(!r.callBad, `${k}/${c} 드로우콜 표시가 실제 GL 호출 수와 같다`, `무너지기 전 ${r.before}, 중앙 ${r.median}, 최대 ${r.max}, multi-draw를 풀어 센 중앙 ${r.subs}`);
    say(!p.bad.length && !p.reqs.length, `${k}/${c} 오류·외부 요청 없음`, p.bad.concat(p.reqs).join(' | ').slice(0, 200)); await p.close();
  }));
}

async function looks(b) { // 같은 시점 화면
  const p = await open(b), out = {};
  for (const t of [20, 100, 180, 300, 420, 600]) {
    const game = WIZARD && 'data:image/png;base64,' + fs.readFileSync(path.join(WIZARD, `lab/engine-render/trace/game/game-${t}.png`)).toString('base64');
    const r = await p.evaluate(async ([t, game, kinds, png]) => {
      const L = __lab, px = {}, url = {};
      for (const [k, c] of kinds) { const r = await T.at(k, c, t, null); r.frames = 0; r.draw(L.sim); px[k + c] = L.pixels(r); if (png) url[`${k}-${c}`] = r.canvas.toDataURL(); L.kill(r); }
      const d = T.diff; let G = null;
      if (game) { const im = new Image(); im.src = game; await im.decode(); const cv = Object.assign(document.createElement('canvas'), { width: 960, height: 540 }), x = cv.getContext('2d'); x.scale(1, -1); x.drawImage(im, 0, -540); G = d(x.getImageData(0, 0, 960, 540).data, px.Agame); }
      return { url, G, BD: d(px.Bequal, px.Dequal), BD1: d(px.Bequal, px.D1equal), D: d(px.Aequal, px.Dequal), B: d(px.Aequal, px.Bequal), C: d(px.Aequal, px.Cequal), C2: d(px.Aequal, px.C2equal), Cg: d(px.Agame, px.Cgame), C2g: d(px.Agame, px.C2game), Bg: d(px.Agame, px.Bequal) };
    }, [t, game, KINDS, !!SHOTS]);
    for (const [n, u] of Object.entries(r.url)) fs.writeFileSync(path.join(SHOTS, `${t}-${n}.png`), Buffer.from(u.split(',')[1], 'base64'));
    out[t] = r;
  }
  const worst = (k) => Object.values(out).map(o => o[k]).reduce((a, x) => x.big > a.big || (x.big === a.big && x.any > a.any) ? x : a);
  for (const [k, n] of [['BD', '고치기 전 엔진 B 대 고친 엔진 D'], ['BD1', '고치기 전 엔진 B 대 고친 엔진 D1(확장 없이)']]) { const all = Object.entries(out).map(([t, o]) => `${t}틱 ${Math.round(o[k].any * 960 * 540)}개(최대 ${o[k].max}단계)`).join(', '); say(worst(k).any === 0, `${n} 화면이 비트까지 같다`, `다른 화소 ${all}`); }
  for (const [k, n] of [['B', '같은 조건 A 대 B'], ['D', '같은 조건 A 대 D'], ['C', '같은 조건 A 대 C'], ['C2', '같은 조건 A 대 C2'], ['Cg', '게임 조건 A 대 C'], ['C2g', '게임 조건 A 대 C2']]) say(worst(k).big < 0.005, `${n} 화면이 같다 (6개 시점 중 최악)`, show(worst(k)));
  if (WIZARD) say(worst('G').big < 0.005, '게임 조건 A가 실제 게임 화면과 같다 (최악)', show(worst('G')));
  console.log(`정보 지금 게임 화면(A 게임 조건) 대 B: ${show(worst('Bg'))}`); await p.close();
}

async function leaks(b) { // 되풀이해도 자원이 늘지 않는다
  await Promise.all(KINDS.map(async ([k, c]) => {
    const p = await open(b), r = await p.evaluate(async ([k, c]) => {
      const L = __lab, host = document.getElementById('probe'), kinds = () => JSON.stringify(Object.entries(__gl.kinds).filter(x => x[1]));
      // 견줄 값: 한 번만 재생하고 닫았을 때 남는 자원 (three.js가 스스로 만드는 빈 텍스처·그림자 셰이더 따위)
      { const r = await T.at(k, c, 360); r.draw(L.sim); L.kill(r); } const once = kinds(); __gl.kinds = {}; __gl.live = 0;
      const live0 = 0, r = L.make(k, c, host, 480, 270), seen = [], px = [], gl = r.gl;
      for (let n = 0; n < 5; n++) {
        await L.sim.reset(); r.reset(L.sim); L.sim.changed.length = 0; __gl.noop = true;
        while (L.sim.tick < 360) { L.sim.step(); if (L.sim.viewChanged.length || L.sim.tick % 6 === 0) { r.draw(L.sim); L.sim.consumed(); } }
        __gl.noop = false; r.frames = 0; r.draw(L.sim); px.push(L.pixels(r)); seen.push(JSON.stringify([r.memory(), __gl.live - live0]));
      }
      const rep = L.kill(r); return { seen, same: px.every(x => T.diff(x, px[0]).any === 0), after: kinds(), once, lost: gl.isContextLost(), rep };
    }, [k, c]);
    say(new Set(r.seen.slice(1)).size === 1, `${k}/${c} 5회 되풀이해도 자원 수가 같다`, r.seen[0] === r.seen[4] ? r.seen[4] : `${r.seen[0]} → ${r.seen[4]}`);
    say(r.same, `${k}/${c} 되풀이마다 화면이 같다`);
    say(r.after === r.once && r.lost && (!/^[BD]/.test(k) || r.after === '[]'), `${k}/${c} 닫으면 컨텍스트가 버려지고, 남은 자원은 되풀이와 상관없다`, `1회 뒤 ${r.once}, 5회 뒤 ${r.after}${r.rep ? ', 엔진 장부 ' + JSON.stringify(r.rep) : ''}`); await p.close();
  }));
}

async function loss(b) { // 컨텍스트 손실·복구 (페이지의 시험 버튼과 같은 코드)
  for (const cond of ['equal', 'game']) {
    const p = await open(b); await p.evaluate(TOOLS);
    const r = await p.evaluate((cond) => __lab.lossTest({ times: 3, cond }), cond);
    for (const x of r) say(x.ok, `${x.kind}/${cond} 손실·복구 3회 뒤 화면이 같다`, x.error || `다른 바이트 ${x.diffs.join(', ')}; ${x.memoryBefore === x.memoryAfter ? '자원 수 같음' : x.memoryBefore + ' → ' + x.memoryAfter}`);
    await p.close();
  }
}

async function verify(b) { // 개발 모드: 고치기 전 검사기로 600틱 전체를 다시 검사하고 지문을 견준다
  const p = await open(b, '?idle&pr=1&verify=1'), n = await p.evaluate(async () => { const r = await T.at('D', 'equal', __lab.sim.length); const n = r.verified; __lab.kill(r); return n; });
  say(n === 600, '고친 검사기의 600틱 프레임이 고치기 전 검사기와 같다 (지문까지)', `${n}프레임`); await p.close();
}

async function page(b) { // 폰 크기 화면과 버튼
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, permissions: ['clipboard-read', 'clipboard-write'] });
  const p = await open(ctx, '', {}); await p.waitForTimeout(2500);
  for (const s of ['B', 'B,D', 'D1', 'C', 'C2', 'A', 'D']) { await p.click(`[data-show="${s}"]`); await p.waitForFunction((n) => { const L = __lab.state(); return L.mode.kinds.join() === n && L.live.length && L.live.every(r => r.calls) && /드로우콜 \d/.test(document.getElementById('hud').textContent) && document.getElementById('hud').textContent.startsWith(__lab.KINDS[n.split(',')[0]].name); }, s, { timeout: 20000 }); await p.waitForTimeout(700); if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `phone-${s.replace(',', '')}.png`), fullPage: true }); const t = await p.textContent('#hud'); say(/드로우콜 \d+/.test(t) && /같은 자세: 예/.test(t), `폰 화면 전환 ${s}`, t.split('\n')[0]); }
  say(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '폰 폭에서 옆으로 넘치지 않는다');
  await p.evaluate(() => __lab.measure({ rounds: 1, ticks: 20 })); if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'phone-result.png'), fullPage: true });
  await p.click('#copy'); await p.waitForTimeout(200); const t = await p.evaluate(() => navigator.clipboard.readText());
  say(/GPU: /.test(t) && /드로우콜/.test(t) && JSON.parse(t.slice(t.indexOf('\n{') + 1)).rows.length === 6, '측정하고 "결과 복사"로 6줄이 복사된다', `${t.length}자`);
  if (SHOTS) fs.writeFileSync(path.join(SHOTS, 'copied.txt'), t);
  const blocked = await p.evaluate(async () => { try { await fetch('https://example.com/'); return false; } catch { return true; } });
  say(blocked, '페이지가 스스로 외부 전송을 막는다 (CSP)'); say(!p.reqs.filter(u => !u.includes('example.com')).length, '외부 요청 0건', p.reqs.join(' '));
  say(!p.bad.filter(x => !/Content Security Policy|example\.com/.test(x)).length, '폰 화면 콘솔 오류 없음', p.bad.join(' | ').slice(0, 300)); await ctx.close();
}

async function perf(b) { // 이 컴퓨터의 CPU 값. 그리기 명령만 비워서 소프트웨어 래스터라이저의 시간을 뺀다
  const p = await open(b), rows = {}, PERF_KINDS = KINDS.filter(([, c]) => !process.argv.includes('--equal') || c === 'equal');
  for (let n = 0; n < 2; n++) for (const [k, c] of n % 2 ? [...PERF_KINDS].reverse() : PERF_KINDS) {
    const r = await p.evaluate(async ([k, c]) => {
      __gl.noop = true; const L = __lab, cpu = [], ms = []; let t0; const raf = () => new Promise(f => requestAnimationFrame(f));
      await L.sim.reset(); const r = L.make(k, c, document.getElementById('probe'), 960, 540);
      while (L.sim.tick < 420) { L.sim.step(); t0 = performance.now(); r.draw(L.sim); cpu.push(performance.now() - t0); if (r.ms) ms.push([r.ms.build, r.ms.validate, r.ms.present]); L.sim.consumed(); if (L.sim.tick % 20 === 0) await raf(); }
      L.kill(r); __gl.noop = false; return { cpu: cpu.slice(60), ms: ms.slice(60) };
    }, [k, c]);
    const o = rows[k + '/' + c] ??= { cpu: [], ms: [] }; o.cpu.push(...r.cpu); o.ms.push(...r.ms);
  }
  const q = (a, x) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(x * s.length) - 1)]; };
  console.log('CPU(그리기 명령을 비움, 이 컴퓨터) 중앙 / 최악 1% / 평균 ms');
  for (const [k, r] of Object.entries(rows)) console.log(`  ${k.padEnd(9)} ${q(r.cpu, .5).toFixed(2)} / ${q(r.cpu, .99).toFixed(2)} / ${(r.cpu.reduce((a, x) => a + x, 0) / r.cpu.length).toFixed(2)}` + (r.ms.length ? `   만들기 ${q(r.ms.map(m => m[0]), .5).toFixed(2)}, 검증·동결 ${q(r.ms.map(m => m[1]), .5).toFixed(2)}, 제출 ${q(r.ms.map(m => m[2]), .5).toFixed(2)}` : ''));
  await p.close();
}

(async () => {
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const origin = fs.readFileSync(path.join(LAB, 'before/ORIGIN.md'), 'utf8'); let files = 0, wrong = [];
  for (const [, h, f] of origin.matchAll(/`([0-9a-f]{64})` \| `([^`]+)`/g)) { files++; if (crypto.createHash('sha256').update(fs.readFileSync(path.join(LAB, 'before', f))).digest('hex') !== h) wrong.push(f); }
  say(files === 10 && !wrong.length, '고치기 전 엔진 사본이 출처 기록과 같다', `${files}개 ${wrong.join(' ')}`);
  const go = () => chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  if (PERF) { const b = await go(); await perf(b); await b.close(); return; }
  const only = arg('--only')?.split(',');
  await Promise.all([input, looks, leaks, loss, verify, page].filter(f => !only || only.includes(f.name)).map(async (f) => { const b = await go(); try { await f(b); } catch (e) { say(false, f.name, e.stack); } await b.close(); }));
  console.log(`\n확인 ${pass}개 통과, ${fail}개 실패`); process.exitCode = fail ? 1 : 0;
})();
