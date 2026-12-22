// 'GPU까지 끝낸 시간'을 페이지의 측정 단추와 같은 방법으로, 더 짧게 잰다. 이 컴퓨터에서는 소프트웨어 렌더링이라 비율도 참고만 한다.
//   node tools/gpu.mjs [방식:스위치,…] [왕복] [너비] [높이]
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const { chromium } = createRequire(import.meta.url)('playwright');
const [kinds = 'C2,C3,D,E,E2', rounds = '3', width = '480', height = '270'] = process.argv.slice(2);
const b = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] }), p = await b.newPage({ viewport: { width: +width, height: +height } });
p.on('pageerror', (e) => console.log('오류', e.stack));
await p.goto('file://' + path.join(path.dirname(fileURLToPath(import.meta.url)), '../render-fast-lab.html') + '?idle&pr=1'); await p.waitForFunction(() => window.__lab);
const rows = {}, list = kinds.split(',');
for (let n = 0; n < +rounds; n++) for (const kind of n % 2 ? [...list].reverse() : list) {
  // 240~360틱을 그리며 틱마다 번갈아: 그대로 / 화소 빼기 / 그리기 명령 빼기
  const r = await p.evaluate(async ([job, w, h]) => {
    const [kind, f = ''] = job.split(':'); __lab.OPT.features = Object.fromEntries(f.split('+').filter(Boolean).map((x) => [x, true]));
    const L = __lab, r = L.make(kind, 'equal', document.getElementById('full'), w, h), gl = r.gl, one = new Uint8Array(4), out = [[], [], [], []];
    const D = ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced'], M = ['multiDrawArraysWEBGL', 'multiDrawElementsWEBGL'], ext = gl.getExtension('WEBGL_multi_draw'), none = () => {};
    const wait = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one);
    await L.sim.reset(); r.reset(L.sim); while (L.sim.tick < 240) { L.sim.step(); if (L.sim.viewChanged.length) r.draw(L.sim); if (L.sim.viewChanged.length) L.sim.consumed(); }
    r.draw(L.sim); L.sim.consumed(); wait();
    while (L.sim.tick < 360) {
      const mode = L.sim.tick % 3; L.sim.step();
      if (mode === 1) gl.enable(gl.RASTERIZER_DISCARD);
      if (mode === 2) { for (const n of D) gl[n] = none; if (ext) for (const n of M) ext[n] = none; }
      wait(); const t = performance.now(); r.draw(L.sim); const c = performance.now(); wait(); const e = performance.now();
      if (mode === 1) gl.disable(gl.RASTERIZER_DISCARD);
      if (mode === 2) { for (const n of D) delete gl[n]; if (ext) for (const n of M) delete ext[n]; }
      out[mode].push(e - t + L.sim.readMs); if (!mode) out[3].push(c - t + L.sim.readMs); L.sim.consumed();
      if (L.sim.tick % 20 === 0) await new Promise((f) => requestAnimationFrame(f));
    }
    L.kill(r); return out;
  }, [kind, +width, +height]);
  const o = rows[kind] ??= [[], [], [], []]; r.forEach((x, i) => o[i].push(...x));
}
await b.close();
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
console.log('방식 | GPU까지 끝낸 평균 ms = CPU + 명령 처리 + 그리기 명령·정점 + 화소');
for (const [k, o] of Object.entries(rows)) { const [s, a, c, d] = o.map(mean); console.log(`${k.padEnd(11)} ${s.toFixed(2)} = ${d.toFixed(2)} + ${(c - d).toFixed(2)} + ${(a - c).toFixed(2)} + ${(s - a).toFixed(2)}`); }
