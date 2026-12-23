/* render-fast-lab.html을 실제 브라우저에서 확인한다.   node tests/fast.e2e.mjs [--only input,looks,loss,leaks,page] [--shots 폴더] */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(import.meta.url)('playwright');
const URL0 = 'file://' + path.join(path.dirname(fileURLToPath(import.meta.url)), '../render-fast-lab.html');
const arg = (n) => { const i = process.argv.indexOf(n); return i < 0 ? null : process.argv[i + 1]; }, SHOTS = arg('--shots');
let pass = 0, fail = 0; const say = (ok, name, extra = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`); };
const HOOK = () => {
  const P = WebGL2RenderingContext.prototype, C = window.__gl = { mute: false, draws: 0, live: 0 };
  for (const n of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) { const f = P[n]; P[n] = function (...a) { C.draws++; if (!C.mute) f.apply(this, a); }; }
  for (const n of ['Buffer', 'Texture', 'Program', 'Shader', 'VertexArray']) { const c = P['create' + n], d = P['delete' + n], alive = new WeakSet(); P['create' + n] = function (...a) { const o = c.apply(this, a); alive.add(o); C.live++; return o; }; P['delete' + n] = function (o) { if (o && alive.delete(o)) C.live--; d.call(this, o); }; }
  const g = P.getExtension; P.getExtension = function (n) { const e = g.call(this, n); if (n === 'WEBGL_multi_draw' && e && !e.__h) { e.__h = 1; for (const k of ['multiDrawArraysWEBGL', 'multiDrawElementsWEBGL']) { const f = e[k]; e[k] = (...a) => { C.draws++; if (!C.mute) f.apply(e, a); }; } } return e; };
  window.at = async (kind, tick, each) => { const L = __lab; await L.sim.reset(); const r = L.make(kind, 'equal', document.getElementById('full'), 960, 540); while (L.sim.tick < tick) { C.mute = L.sim.tick < tick - 1; C.draws = 0; L.sim.step(); r.draw(L.sim); each?.(r); L.sim.consumed(); } C.mute = false; return r; };
};
async function open(b, q = '?idle&pr=1', opt = {}) {
  const p = await b.newPage({ viewport: { width: 960, height: 800 }, ...opt }); p.bad = []; p.reqs = [];
  p.on('pageerror', (e) => p.bad.push(String(e.stack || e))); p.on('console', (m) => { if (m.type() === 'error') p.bad.push(m.text()); }); p.on('request', (r) => { if (!/^(file|data|blob):/.test(r.url())) p.reqs.push(r.url()); });
  await p.addInitScript(HOOK); await p.goto(URL0 + q); await p.waitForFunction(() => window.__lab); return p;
}
async function input(b) {
  for (const k of ['C2', 'C3', 'E', 'E2']) {
    const p = await open(b), r = await p.evaluate(async (k) => { let pose = 0, bad = 0, calls = 0, max = 0; const r = await at(k, 600, (r) => { if (!__lab.sim.matchesGame()) pose++; if (r.sameInput(__lab.sim)) bad++; if (r.calls !== __gl.draws) calls++; max = Math.max(max, __gl.draws); }); __lab.kill(r); return { pose, bad, calls, max }; }, k);
    say(!r.pose && !r.bad && !r.calls && !p.bad.length, `${k} 600틱 모두 물리와 같은 자세, 드로우콜 표시가 맞다`, `자세 다른 틱 ${r.pose}/${r.bad}, 드로우콜 최대 ${r.max} ${p.bad.join(' ')}`); await p.close();
  }
}
async function looks(b) {
  const p = await open(b), all = { DE: [], EE2: [], E2C3: [], AE2: [] };
  for (const t of [20, 100, 180, 300, 420, 600]) {
    const r = await p.evaluate(async ([t, png]) => {
      const px = {}, url = {}; for (const k of ['A', 'D', 'C3', 'E', 'E2']) { const r = await at(k, t); r.draw(__lab.sim); px[k] = __lab.pixels(r); if (png) url[k] = r.canvas.toDataURL(); __lab.kill(r); }
      const d = (a, b) => { let any = 0, big = 0, max = 0; for (let i = 0; i < a.length; i += 4) { const x = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])); if (x) any++; if (x > max) max = x; if (x > 8) big++; } return [any, big, max]; };
      return { url, DE: d(px.D, px.E), EE2: d(px.E, px.E2), E2C3: d(px.E2, px.C3), AE2: d(px.A, px.E2) };
    }, [t, !!SHOTS]);
    for (const [k, u] of Object.entries(r.url)) fs.writeFileSync(path.join(SHOTS, `${t}-${k}.png`), Buffer.from(u.split(',')[1], 'base64'));
    for (const k of Object.keys(all)) all[k].push(r[k]);
  }
  const N = 960 * 540, worst = (k) => Math.max(...all[k].map((x) => x[0])), show = (k) => `6개 시점의 다른 화소 ${all[k].map((x) => x[0]).join(', ')} / ${N}, 차이는 최대 ${Math.max(...all[k].map((x) => x[2]))}/255`;
  say(Math.max(...all.EE2.map((x) => x[2])) <= 1, 'E와 E2(면마다 조명 한 번)의 화면은 반올림 1단계 안에서 같다', show('EE2'));
  say(worst('DE') < N * 0.0005, 'PR #14 엔진 D와 E의 화면이 거의 같다(다른 화소 0.05% 미만)', show('DE'));
  say(worst('E2C3') < N * 0.0005, 'E2와 C3의 화면이 거의 같다(0.05% 미만)', show('E2C3'));
  say(worst('AE2') < N * 0.005, '지금 three.js A와 E2의 화면이 거의 같다(0.5% 미만)', show('AE2'));
  await p.close();
}
async function loss(b) {
  const p = await open(b), r = await p.evaluate(() => __lab.lossTest({ times: 2, at: 60, cond: 'equal' }));
  for (const x of r) say(x.ok, `${x.kind} 손실·복구 2회 뒤 화면이 같다`, x.error || `다른 바이트 ${x.diffs.join(', ')}`); await p.close();
}
async function leaks(b) {
  for (const k of ['E', 'E2', 'C3']) {
    const p = await open(b), r = await p.evaluate(async (k) => {
      const L = __lab, r = await at(k, 1), seen = [], px = [];
      for (let n = 0; n < 4; n++) { await L.sim.reset(); r.reset(L.sim); L.sim.changed.length = 0; __gl.mute = true; while (L.sim.tick < 360) { L.sim.step(); r.draw(L.sim); L.sim.consumed(); } __gl.mute = false; r.draw(L.sim); px.push(L.pixels(r)); seen.push(__gl.live); }
      const gl = r.gl; L.kill(r); return { seen, same: px.every((x) => x.every((v, i) => v === px[0][i])), after: __gl.live, lost: gl.isContextLost(), readers: L.sim.readers.length };
    }, k);
    say(new Set(r.seen).size === 1 && r.same && r.lost && !r.readers && (k === 'C3' || r.after === 0), `${k} 4회 되풀이해도 자원 수와 화면이 같고, 닫으면 정리된다`, `자원 ${r.seen.join(', ')} → 닫은 뒤 ${r.after}`); await p.close();
  }
}
async function page(b) {
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, permissions: ['clipboard-read', 'clipboard-write'] }), p = await open(ctx, '');
  const list = await p.evaluate(() => [...document.querySelectorAll('[data-show]')].map((x) => x.dataset.show));
  for (const s of list) {
    await p.click(`[data-show="${s}"]`); let ok = true;
    try { await p.waitForFunction((n) => { const L = __lab.state(), h = document.getElementById('hud').textContent; return L.mode.kinds.join() === n && L.live.length && L.live.every((r) => r.calls) && h.startsWith(__lab.KINDS[n.split(',')[0]].name) && /드로우콜 \d/.test(h); }, s, { timeout: 20000 }); } catch { ok = false; }
    say(ok, `폰 화면 전환 ${s}`); if (SHOTS && s.includes('E2')) await p.screenshot({ path: path.join(SHOTS, `phone-${s}.png`), fullPage: true });
  }
  say(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '폰 폭에서 옆으로 넘치지 않는다');
  const commit = /const ENGINE = '([0-9a-f]{40})'/.exec(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../build.mjs'), 'utf8'))[1].slice(0, 7);
  say(await p.evaluate((c) => { const e = document.getElementById('engine'), r = e.getBoundingClientRect(); return e.textContent.includes(c) && r.top + scrollY < 200 && r.height > 0; }, commit), '화면 맨 위에 엔진 커밋이 보인다', commit);
  await p.evaluate(() => __lab.measure({ rounds: 1, ticks: 6 })); if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'phone-result.png'), fullPage: true });
  await p.click('#copy'); await p.waitForTimeout(200); const t = await p.evaluate(() => navigator.clipboard.readText());
  say(t.includes(`PR #14 엔진 커밋: ${commit}`), '복사한 결과에도 엔진 커밋이 들어간다');
  say(JSON.parse(t.slice(t.indexOf('\n{') + 1)).rows.length === 8, '측정하고 "결과 복사"로 8줄이 복사된다', `${t.length}자`); if (SHOTS) fs.writeFileSync(path.join(SHOTS, 'copied.txt'), t);
  say(!p.bad.length && !p.reqs.length, '오류와 외부 요청이 없다', p.bad.concat(p.reqs).join(' | ').slice(0, 300)); await ctx.close();
}
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const only = arg('--only')?.split(',');
await Promise.all([input, looks, loss, leaks, page].filter((f) => !only || only.includes(f.name)).map(async (f) => { const b = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] }); try { await f(b); } catch (e) { say(false, f.name, e.stack); } await b.close(); }));
console.log(`\n확인 ${pass}개 통과, ${fail}개 실패`); process.exitCode = fail ? 1 : 0;
