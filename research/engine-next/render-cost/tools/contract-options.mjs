// 알돌이 정할 계약 변경안의 근거: 붕괴 장면과 같은 크기의 프레임으로, 계약을 바꾸면 '검증 + 지문'이 얼마나 남는지 어림한다.
// 제품 코드가 아니다. 아래 v2 두 가지는 값 검사(유한·범위·번호 순서·겹침)만 흉내 낸 시제품이고 엔진에는 들어 있지 않다.
//   node tools/contract-options.mjs        이 컴퓨터의 Chrome에서 잰다. 방식끼리의 비율만 볼 것
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const { chromium } = createRequire(import.meta.url)('playwright');
const NEXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const inPage = async () => {
  const old = await import('/render-cost/lab/before/renderer/src/frame.mjs'), now = await import('/renderer/src/frame.mjs');
  const N = 398, MOVED = 0.6; // 조각 수와 한 틱에 움직이는 비율(붕괴 240~360틱의 값)
  const moves = (i, t) => ((i * 7919 + t * 31) % 100) / 100 < MOVED;
  const E = (id, kind, x, y, z, yaw) => ({ id, kind, x, y, z, yaw, scale: 1 }), F = (entities) => ({ version: 1, tick: 1, worldId: 'w', entities, events: [] });
  const must = (r) => { if (!r.ok) throw new Error(r.error.message); return r.value; };
  const piece = (i, t) => E(2 * i + 1, `p${i % 60}.1`, i + t * 0.01, 1, 2, 0), pose = (i, t) => E(2 * i + 2, 'pose.q', 0.1, t * 0.001, 0.3, 0.9);
  const time = (make, check) => { let t = 0; const T = []; for (let r = 0; r < 14; r++) { let sum = 0; for (let k = 0; k < 150; k++) { const input = make(t++); const a = performance.now(); check(input); sum += performance.now() - a; } if (r > 3) T.push(sum / 150); } return T.sort((a, b) => a - b)[5]; };
  const fresh = (t) => F(Array.from({ length: N * 2 }, (_, k) => (k % 2 ? pose(k >> 1, t) : piece(k >> 1, t))));
  const withLast = (per, sum) => { let last = null; let t = 0; return [() => { t++; const out = last ? last.slice() : []; for (let i = 0; i < N; i++) if (!last || moves(i, t)) for (let k = 0; k < per; k++) out[i * per + k] = k ? pose(i, t) : piece(i, t); return F(out); }, (f) => { const v = must(now.createRenderFrame(f)); last = v.entities; if (sum) now.frameChecksum(v); }]; };
  // v2 시제품: 조각마다 [x, y, z, qx, qy, qz, qw, scale] 8칸을 Float64Array로, 바뀐 조각의 번호 목록과 함께 넘긴다. 사본을 떠서 검사한다
  const kept = new Float64Array(N * 8);
  const bulk = (t) => { const ids = [], v = []; for (let i = 0; i < N; i++) if (moves(i, t)) { ids.push(i); v.push(i + t * 0.01, 1, 2, 0.1, t * 0.001, 0.3, 0.9, 1); } return { ids: Uint32Array.from(ids), v: Float64Array.from(v) }; };
  const checkBulk = ({ ids, v }) => { const id = ids.slice(), a = v.slice(); let p = -1; for (let k = 0; k < id.length; k++) { const i = id[k]; if (i <= p || i >= N) throw new Error('order'); p = i; for (let c = 0; c < 8; c++) { const x = a[k * 8 + c]; if (!(x >= -1e9 && x <= 1e9)) throw new Error('range'); kept[i * 8 + c] = x; } if (!(a[k * 8 + 7] > 0)) throw new Error('scale'); } };
  const rows = {
    '고치기 전: 검증 + 지문': [fresh, (f) => old.frameChecksum(must(old.createRenderFrame(f)))],
    '지금: 검증 + 지문 (안 움직인 것은 다시 씀)': withLast(2, true),
    '1안. 지문을 부를 때만': withLast(2, false),
    '1+2안. 엔티티에 회전 칸을 두어 조각당 1개 (어림: 엔티티 수를 반으로)': withLast(1, false),
    '1+3안. 바뀐 조각만 숫자 배열로': [bulk, checkBulk],
  };
  const out = {}; for (let r = 0; r < 2; r++) for (const [n, [m, c]] of Object.entries(rows)) out[n] = Math.min(out[n] ?? 9, time(m, c));
  return out;
};
const server = http.createServer((q, r) => {
  const head = { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' };
  if (q.url === '/') { r.writeHead(200, { ...head, 'content-type': 'text/html' }); r.end('<!doctype html><title>x</title>'); return; }
  try { const b = readFileSync(path.join(NEXT, path.normalize(q.url))); r.writeHead(200, { ...head, 'content-type': 'text/javascript' }); r.end(b); } catch { r.writeHead(404); r.end(); }
});
await new Promise((f) => server.listen(0, '127.0.0.1', f));
const b = await chromium.launch(), p = await b.newPage();
await p.goto(`http://127.0.0.1:${server.address().port}/`);
const rows = await p.evaluate(inPage), base = Object.values(rows)[0];
await b.close(); server.close();
for (const [n, ms] of Object.entries(rows)) console.log(`${ms.toFixed(4)} ms  ${(ms / base * 100).toFixed(0).padStart(3)}%  ${n}`);
