// 고친 드라이버를 실제 브라우저(소프트웨어 WebGL2)에서 확인한다.   node tests/driver.e2e.mjs [--only supuli,random,faults]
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
      say(r.before === 0 && r.colours > 100, `메시가 들고 나는 장면 ${seed}: 고치기 전 드라이버와 같다`, `다른 화소 ${r.before} (깊이가 똑같아 순서로 갈린 화소 ${r.ties}개는 따로 셈, 견준 화소 ${r.pixels}); ${more}`);
      say(r.plain === 0, `메시가 들고 나는 장면 ${seed}: WEBGL_multi_draw가 없는 길도 같다`, `다른 화소 ${r.plain}`);
      say(r.fresh === 0, `메시가 들고 나는 장면 ${seed}: 바뀐 것만 보낸 화면이 막 만든 드라이버의 화면과 같다`, `다른 화소 ${r.fresh}`);
      say(r.objects <= 8, `메시가 들고 나는 장면 ${seed}: GPU 자원 개수가 메시 수를 따라 늘지 않는다`, `${r.objects}개`);
    }));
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
