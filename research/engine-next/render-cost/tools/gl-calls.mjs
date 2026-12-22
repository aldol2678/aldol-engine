// 방식마다 한 프레임에 WebGL 명령을 몇 번 보내고 몇 바이트를 올리는지 센다(붕괴 60~420틱의 중앙값). 시간이 아니라 개수라 기기와 상관없다.
//   node tools/gl-calls.mjs [html]
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const { chromium } = createRequire(import.meta.url)('playwright');
const html = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '../lab/render-cost-lab.html'));
const b = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const HOOK = () => {
  const C = window.__n = { by: {}, bytes: 0, verts: 0 }, P = WebGL2RenderingContext.prototype;
  const DRAW = { drawArrays: (a) => a[2], drawElements: (a) => a[1], drawArraysInstanced: (a) => a[2] * a[3], drawElementsInstanced: (a) => a[1] * a[4] };
  const LOCAL = /^(isContextLost|getContextAttributes)$/; // GPU 쪽으로 가지 않는 것
  for (const n of Object.getOwnPropertyNames(P)) {
    const d = Object.getOwnPropertyDescriptor(P, n); if (typeof d.value !== 'function' || n === 'constructor' || LOCAL.test(n)) continue;
    const f = d.value; P[n] = function (...a) {
      C.by[n] = (C.by[n] ?? 0) + 1;
      if (DRAW[n]) { C.verts += DRAW[n](a); return undefined; }
      if (n === 'bufferSubData') C.bytes += a.length > 3 ? (a[4] || a[2].length - a[3]) * (a[2].BYTES_PER_ELEMENT ?? 1) : a[2].byteLength;
      if (n === 'bufferData' && typeof a[1] === 'object') C.bytes += a[1].byteLength;
      if (n === 'texSubImage2D') C.bytes += a[4] * a[5] * 16;
      return f.apply(this, a);
    };
  }
  const g = P.getExtension; P.getExtension = function (n) {
    const e = g.call(this, n);
    if (n === 'WEBGL_multi_draw' && e && !e.__h) { e.__h = 1; for (const [k, at] of [['multiDrawArraysWEBGL', 3], ['multiDrawElementsWEBGL', 1]]) { const f = e[k]; e[k] = (...a) => { C.by[k] = (C.by[k] ?? 0) + 1; const c = a[at], o = a[at + 1]; for (let i = 0; i < a[a.length - 1]; i++) C.verts += c[o + i]; void f; }; } }
    return e;
  };
};
const rows = await Promise.all(['A', 'B', 'D', 'D1', 'C', 'C2'].map(async (k) => {
  const p = await b.newPage({ viewport: { width: 960, height: 800 } });
  await p.addInitScript(HOOK); await p.goto(`file://${html}?idle&pr=1`); await p.waitForFunction(() => window.__lab);
  return p.evaluate(async (k) => {
    const L = __lab, out = [], C = __n; await L.sim.reset(); const r = L.make(k, 'equal', document.getElementById('full'), 960, 540);
    while (L.sim.tick < 420) { L.sim.step(); C.by = {}; C.bytes = C.verts = 0; r.draw(L.sim); L.sim.consumed(); if (L.sim.tick > 60) out.push({ calls: Object.values(C.by).reduce((a, x) => a + x, 0), draws: r.calls, bytes: C.bytes, verts: C.verts, by: C.by }); }
    const med = (f) => out.map(f).sort((a, x) => a - x)[out.length >> 1], names = new Set(out.flatMap((o) => Object.keys(o.by)));
    return { k, calls: med((o) => o.calls), draws: med((o) => o.draws), kb: med((o) => o.bytes) / 1024, verts: med((o) => o.verts), by: Object.fromEntries([...names].map((n) => [n, med((o) => o.by[n] ?? 0)]).filter((x) => x[1]).sort((a, x) => x[1] - a[1])) };
  }, k);
}));
await b.close();
console.log('방식 | WebGL 명령/프레임 | 그중 그리기 | 올리는 KB/프레임 | 정점/프레임');
for (const r of rows) console.log(`${r.k} | ${r.calls} | ${r.draws} | ${r.kb.toFixed(1)} | ${r.verts}\n     ${Object.entries(r.by).map(([n, c]) => `${n} ${c}`).join(', ')}`);
