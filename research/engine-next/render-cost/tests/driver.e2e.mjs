// 고친 드라이버를 실제 브라우저(소프트웨어 WebGL2)에서 확인한다.   node tests/driver.e2e.mjs [--only supuli,random,order,live,update,faults]
// 화면은 '비슷하다'가 아니라 모든 화소가 비트까지 같은지로 본다. 성능은 재지 않는다.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const { chromium } = createRequire(import.meta.url)('playwright');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const PAGE = '/research/engine-next/render-cost/tests/driver-page.mjs';
const at = process.argv.indexOf('--only'), only = at < 0 ? null : process.argv[at + 1].split(',');
let pass = 0, fail = 0;
const say = (ok, name, extra = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`); };

const server = http.createServer((q, r) => {
  const file = path.join(ROOT, path.normalize(decodeURIComponent(q.url.split('?')[0])));
  if (q.url === '/') { r.writeHead(200, { 'content-type': 'text/html' }); r.end('<!doctype html><title>driver</title>'); return; }
  try { const b = readFileSync(file); r.writeHead(200, { 'content-type': /\.m?js$/.test(file) ? 'text/javascript' : 'application/json' }); r.end(b); } catch { r.writeHead(404); r.end(); }
});
await new Promise((f) => server.listen(0, '127.0.0.1', f));
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
async function run(name, ...args) {
  const p = await browser.newPage();
  try { await p.goto(`http://127.0.0.1:${server.address().port}/`); return await p.evaluate(async ([u, n, a]) => (await import(u))[n](...a), [PAGE, name, args]); } finally { await p.close(); }
}
const jobs = {
  async supuli() {
    const r = await run('supuli');
    say(r.frames === 20 && r.differ === 0 && r.colours > 100, '수풀리 화면이 고치기 전 드라이버와 비트까지 같다 (두 길 모두)', `${r.frames}프레임, 다른 화소 ${r.differ}, 색 ${r.colours}가지, 드로우콜 ${r.calls.join('/')}`);
    say(r.sums === 0, '수풀리 프레임 지문이 고치기 전과 같다');
  },
  async random() {
    await Promise.all([11, 22, 33].map(async (seed) => {
      const r = await run('random', seed, 120);
      const more = `메시 최대 ${r.maxLive}개, 드로우콜 최대 전 ${r.maxCalls.before} / 후 ${r.maxCalls.multi} / 확장 없이 ${r.maxCalls.plain}, 구간 최대 ${r.maxRanges}, 색 ${r.colours}가지, 손실·복구 ${r.loss}회, 다시 쓴 엔티티 ${r.reused}`;
      say(r.before === 0 && r.colours > 100, `메시가 들고 나는 장면 ${seed}: 고치기 전 드라이버와 같다`, `다른 화소 ${r.before} (견준 화소 ${r.pixels}, 등록한 뒤 배열을 고친 횟수 ${r.mutated}); ${more}`);
      say(r.plain === 0, `메시가 들고 나는 장면 ${seed}: WEBGL_multi_draw가 없는 길도 같다`, `다른 화소 ${r.plain}`);
      say(r.fresh === 0, `메시가 들고 나는 장면 ${seed}: 바뀐 것만 보낸 화면이 막 만든 드라이버의 화면과 같다`, `다른 화소 ${r.fresh}`);
      say(r.objects <= 8, `메시가 들고 나는 장면 ${seed}: GPU 자원 개수가 메시 수를 따라 늘지 않는다`, `${r.objects}개`);
    }));
  },
  async order() {
    await Promise.all([1, 2].map(async (seed) => {
      const r = await run('order', seed, 60);
      if (seed === 1) say(r.ion.every(([b, c, n]) => b === 0 && c === 0 && n > 1), 'G-RC02 등록 순서와 반대로 그린 같은 깊이의 두 삼각형이 고치기 전과 같다', `다른 화소 [multi_draw, 없이, 색 수] ${JSON.stringify(r.ion)}`);
      say(r.differ === 0 && r.plain === 0 && r.tied > 10000 && r.colours > 20, `G-RC02 같은 깊이의 면이 겹치는 장면 ${seed}: 고치기 전과 같다 (두 길 모두)`, `다른 화소 ${r.differ} / ${r.plain}, 순서로 갈릴 수 있던 화소 ${r.tied}, 드로우콜 최대 ${r.calls.join('/')}`);
      say(r.fresh === 0, `G-RC02 같은 깊이의 면이 겹치는 장면 ${seed}: 메시를 등록한 순서는 화면에 영향이 없다`, `다른 화소 ${r.fresh}`);
      say(r.stock === 0 && r.stockTied > 0, `기본 도형만 쓰면 원래 드라이버의 도형 순서를 지킨다 ${seed}`, `다른 화소 ${r.stock}, 순서로 갈릴 수 있던 화소 ${r.stockTied}`);
    }));
  },
  async live() {
    for (const [mode, name, changed, wrong] of await run('live')) say(wrong === 0 && (name === '처음' || changed > 100), `G-RC03 등록한 뒤 고친 값이 고치기 전처럼 나타난다: ${mode} ${name}`, `바뀐 화소 ${changed}, 고치기 전과 다른 화소 ${wrong}`);
  },
  async update() {
    const r = await run('update');
    say(r.copied.length === 8 && r.copied.every((n) => n === 0), '정점은 등록할 때 베낀다: 원본을 고쳐도 첫 그림, 다음 그림, 복구한 뒤의 그림이 그대로다', `다른 화소 ${r.copied.join()}`);
    say(r.safe === 0 && r.changed > 100, '새 이름으로 등록하고 옛 메시를 버리면, 막 만든 드라이버의 그림과 같다', `다른 화소 ${r.safe}, 그림이 바뀐 횟수 ${r.changed}/120`);
    say(r.keep === 0, '버리고 다시 등록해도(같은 이름 포함) 막 만든 드라이버의 그림과 같다', `다른 화소 ${r.keep}`);
    say(r.refused, '새 정점이 틀리면 거절하고, 옛 그림이 그대로 남는다');
    say(new Set(r.live).size === 1, '메시를 60번 바꿔도 자원 수와 크기가 늘지 않는다', r.live.join(' | '));
    say(r.closed.every((n) => n === 0), '메시를 바꾼 뒤 닫아도 GPU 자원이 남지 않는다', r.closed.join());
  },
  async faults() {
    const r = await run('faults');
    say(r.over === 'E_BUDGET_EXCEEDED DRIVER_MAX_PARTS' && r.full && r.afterOver === 0, '부품 한도를 넘긴 프레임은 거부하고, 다음 프레임은 바르게 그린다', r.over);
    say(r.budget === 'E_BUDGET_EXCEEDED' && r.grown && r.afterGrown === 0, '자원 예산을 넘기면 거부한다', r.budget);
    say(r.refused.every(Boolean) && r.afterRefused === 0, '메시 창구를 잘못 쓰면 TypeError로 거절하고 상태는 그대로다', r.refused.join());
    say(r.closed.every((c) => c.every((n) => n === 0)), '닫으면 GPU 자원이 남지 않는다', r.report);
  },
};
await Promise.all(Object.entries(jobs).filter(([n]) => !only || only.includes(n)).map(async ([n, f]) => { try { await f(); } catch (e) { say(false, n, String(e.stack ?? e).slice(0, 600)); } }));
await browser.close();
server.close();
console.log(`\n확인 ${pass}개 통과, ${fail}개 실패`);
process.exitCode = fail ? 1 : 0;
