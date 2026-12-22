// 자세 목록 하나(움직인 조각 240개)를 받는 데 드는 시간을 나눈다: 검사, 지문, 그리고 같은 일을 러스트로 했을 때.
//   node tools/pose-cost.mjs [pack.wasm]
//   러스트판: rustc --edition 2021 --crate-type cdylib --target wasm32-unknown-unknown -O -C target-feature=+simd128 -C link-arg=--import-memory tools/pack.rs -o pack.wasm
import { readFileSync } from 'node:fs';
import { PoseTable, STRIDE } from '../src/pose-stream.mjs';
import { poseHash } from '../../render-cost/lab/src/pose-hash.mjs';
const N = 240, CAP = 810, memory = new WebAssembly.Memory({ initial: 32 }), m = new Float64Array(memory.buffer, 1 << 20, 1 + N * STRIDE), whole = new Float64Array(398 * 7).map((_, i) => i * 0.37);
m[0] = N; for (let k = 0; k < N; k++) m.set([k * 3, k * 0.1, 1.5, -k, 0.1, 0.2, 0.3, Math.sqrt(1 - 0.14), 0, 0, 0, 1, 1], 1 + k * STRIDE);
const table = new PoseTable(CAP), bare = new Float32Array(CAP * 8);
const jobs = {
  'JS: 검사하고 옮기기 (시제품)': () => table.read(m, 0),
  'JS: 검사 없이 옮기기만': () => { for (let k = 0, o = 1; k < m[0]; k++, o += STRIDE) { const t = m[o] * 8; for (let c = 0; c < 3; c++) bare[t + c] = m[o + 1 + c]; for (let c = 0; c < 4; c++) bare[t + 4 + c] = m[o + 4 + c]; } },
  '지문(조각 398개 전체)': () => poseHash(whole),
};
if (process.argv[2]) {
  const { instance } = await WebAssembly.instantiate(readFileSync(process.argv[2]), { env: { memory } });
  jobs['러스트: 검사하고 옮기기'] = () => { if (instance.exports.pack(1 << 20, 1 << 19, CAP) !== N) throw new Error('거부'); };
}
for (const [name, f] of Object.entries(jobs)) {
  for (let k = 0; k < 20000; k++) f();
  const T = []; for (let r = 0; r < 9; r++) { const t = performance.now(); for (let k = 0; k < 5000; k++) f(); T.push((performance.now() - t) / 5); }
  console.log(`${T.sort((a, b) => a - b)[4].toFixed(2).padStart(7)} µs  ${name}`);
}
