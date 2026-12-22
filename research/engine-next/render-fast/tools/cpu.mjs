// 방식마다 그리기 CPU(물리에서 자세를 읽는 시간 포함)를 잰다. 그리기 명령은 비운다. 이 컴퓨터의 값이라 방식끼리의 비율만 본다.
//   node tools/cpu.mjs [방식,방식:스위치+스위치…]     예: node tools/cpu.mjs C2,C3,E,E:whole,E2
// 격리된 출처로 열어 시계 눈금이 5µs다(파일로 열면 100µs).
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const { chromium } = createRequire(import.meta.url)('playwright');
const html = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../render-fast-lab.html'));
const jobs = (process.argv[2] ?? 'A,B,D,C,C2,C3,E,E2').split(','), ROUNDS = 3;
const server = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html', 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' }); r.end(html); });
await new Promise((f) => server.listen(0, '127.0.0.1', f));
const b = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] }), p = await b.newPage({ viewport: { width: 960, height: 800 } });
p.on('pageerror', (e) => console.log('오류', e.stack));
await p.addInitScript(() => {
  const P = WebGL2RenderingContext.prototype, none = () => {};
  for (const n of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) P[n] = none;
  const g = P.getExtension; P.getExtension = function (n) { const e = g.call(this, n); if (n === 'WEBGL_multi_draw' && e) e.multiDrawArraysWEBGL = e.multiDrawElementsWEBGL = none; return e; };
});
await p.goto(`http://127.0.0.1:${server.address().port}/?idle&pr=1`); await p.waitForFunction(() => window.__lab);
if (!await p.evaluate(() => crossOriginIsolated)) throw new Error('격리되지 않아 시계가 거칠다');
const rows = {};
for (let n = 0; n < ROUNDS; n++) for (const job of n % 2 ? [...jobs].reverse() : jobs) {
  const r = await p.evaluate(async (job) => {
    const [kind, f = ''] = job.split(':'), L = __lab, out = [], raf = () => new Promise((g) => requestAnimationFrame(g));
    L.OPT.features = Object.fromEntries(f.split('+').filter(Boolean).map((x) => [x, true]));
    await L.sim.reset(); const r = L.make(kind, 'equal', document.getElementById('full'), 960, 540);
    while (L.sim.tick < 420) { L.sim.step(); const t = performance.now(); r.draw(L.sim); const d = performance.now() - t; if (L.sim.tick > 60) out.push([L.sim.readMs, d]); L.sim.consumed(); if (L.sim.tick % 10 === 0) await raf(); }
    L.kill(r); return out;
  }, job);
  (rows[job] ??= []).push(...r);
}
await b.close(); server.close();
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length, q = (a, x) => [...a].sort((m, n) => m - n)[Math.min(a.length - 1, Math.floor(x * a.length))];
console.log('방식 | 평균 ms (자세 읽기 + 그리기) | 중앙 | 최악 1%');
for (const [k, r] of Object.entries(rows)) { const all = r.map(([a, d]) => a + d); console.log(`${k.padEnd(9)} ${mean(all).toFixed(3)} (${mean(r.map((x) => x[0])).toFixed(3)} + ${mean(r.map((x) => x[1])).toFixed(3)}) | ${q(all, .5).toFixed(3)} | ${q(all, .99).toFixed(3)}`); }
