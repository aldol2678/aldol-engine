// 자세 목록의 거부 규칙: 하나라도 틀리면 통째로 거부하고 지난 상태가 비트까지 그대로여야 한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PoseTable, STRIDE } from '../src/pose-stream.mjs';
const CAP = 100, good = (ids, f = (i) => [i, 2, 3, 0, 0, 0, 1]) => { const m = new Float64Array(1 + ids.length * STRIDE); m[0] = ids.length; ids.forEach((i, k) => m.set([i, ...f(i)], 1 + k * STRIDE)); return m; };
const fresh = () => { const t = new PoseTable(CAP); t.read(good([0, 5, 99]), 0); t.take(); return t; };
const refused = (m, code, at = 0) => { const t = fresh(), before = t.data.slice(); assert.throws(() => t.read(m, at), (e) => e.code === code, code); assert.deepEqual(t.data, before); assert.equal(t.take(), null); };

test('맞는 목록은 f32로 옮기고 바뀐 줄만 알린다', () => {
  const t = new PoseTable(800); t.take(); const s = Math.SQRT1_2;
  assert.equal(t.read(good([130, 300], () => [0.1, -0, 1e9, s, 0, 0, s]), 0), 2);
  assert.deepEqual([...t.data.slice(130 * 8, 131 * 8)], [0.1, -0, 1e9, 0, s, 0, 0, s].map(Math.fround));
  assert.deepEqual(t.take(), [1, 3]); assert.equal(t.take(), null);
  assert.equal(t.read(good([]), 0), 0); assert.equal(t.take(), null);
});
test('숫자가 아닌 값, 무한대, 한도 밖은 어느 칸, 어느 조각에 있어도 거부한다', () => {
  for (const k of [0, 1, 2]) for (let c = 1; c <= 7; c++) for (const v of [NaN, Infinity, -Infinity, 1.0000001e9, -1.0000001e9]) { const m = good([1, 2, 3]); m[1 + k * STRIDE + c] = v; refused(m, 'P_VALUE'); }
});
test('번호: 겹침, 거꾸로, 범위 밖, 소수, NaN을 거부한다', () => {
  refused(good([1, 1]), 'P_ORDER'); refused(good([2, 1]), 'P_ORDER'); refused(good([-1]), 'P_ORDER');
  for (const i of [CAP, 1.5, NaN, Infinity]) refused(good([i]), 'P_RANGE');
});
test('개수와 버퍼 범위를 넘으면 읽지 않는다', () => {
  for (const n of [-1, 1.5, NaN, Infinity, CAP + 1, 3]) { const m = good([1, 2]); m[0] = n; refused(m, 'P_SIZE'); }
  refused(good([1]), 'P_SIZE', 50); refused([1, 0, 0, 0, 0, 0, 0, 0, 1], 'P_TYPE'); refused(new Float32Array(20), 'P_TYPE');
});
test('회전: 길이가 1이 아닌 쿼터니언을 거부한다(v1에는 없던 검사)', () => {
  for (const q of [[0, 0, 0, 0], [0, 0, 0, 2], [1, 1, 1, 1]]) refused(good([1], () => [0, 0, 0, ...q]), 'P_VALUE');
});
