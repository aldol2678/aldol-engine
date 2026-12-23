// 메시 아레나(공유 정점 버퍼의 장부)를 단순한 모형과 맞댄다: 겹치지 않는가, 빈칸은 0인가, 보낼 범위를 빠뜨리지 않는가.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MeshArena, joinRanges, VERTEX_FLOATS } from '../../m0.2a-s/src/mesh-arena.mjs';

const mesh = (triangles, v) => new Float32Array(triangles * 18).fill(v);

test('무작위로 넣고 빼도 메시마다 자기 정점과 자리 번호를 지키고, 나머지는 0이며, 보낸 사본이 거울과 같다', () => {
  let a = 1;
  const rnd = (n) => { a = (Math.imul(a, 48271) >>> 0) % 0x7fffffff; return a % n; };
  const arena = new MeshArena(12);
  const live = new Map();
  let sent = new Float32Array(0); // '보낼 범위'만 받아 적은 사본 = GPU 버퍼
  for (let step = 1; step <= 3000; step++) {
    if (live.size === 0 || rnd(100) < (step % 600 < 300 ? 65 : 35)) {
      const n = 1 + rnd(9), rec = arena.add(mesh(n, step));
      assert.equal(rec.count, n * 3);
      assert.ok(!live.has(rec.slot));
      live.set(rec.slot, { ...rec, v: step });
    } else {
      const slot = [...live.keys()][rnd(live.size)];
      assert.ok(arena.remove(slot));
      assert.equal(arena.remove(slot), false, '두 번 빼지 않는다');
      live.delete(slot);
    }
    if (rnd(4) !== 0) continue;
    const dirty = arena.takeDirty();
    assert.equal(arena.takeDirty(), null);
    if (sent.length !== arena.f32.length) sent = arena.f32.slice();
    else if (dirty) sent.set(arena.f32.subarray(dirty.first * VERTEX_FLOATS, (dirty.first + dirty.count) * VERTEX_FLOATS), dirty.first * VERTEX_FLOATS);
    const want = new Float32Array(arena.f32.length), slots = new Uint32Array(want.buffer);
    let end = 0;
    for (const m of live.values()) for (let i = m.first; i < m.first + m.count; i++) {
      const o = i * VERTEX_FLOATS;
      assert.equal(want[o], 0, '겹침');
      want.fill(m.v, o, o + 6); slots[o + 6] = m.slot;
      end = Math.max(end, i + 1);
    }
    assert.equal(arena.end, end);
    assert.deepStrictEqual(sent, want);
  }
  assert.ok(arena.capacity > 12, '자라 보았다');
  for (const slot of live.keys()) arena.remove(slot);
  assert.equal(arena.end, 0);
});

const list = (r) => Array.from({ length: r.length }, (_, i) => [r.firsts[i], r.counts[i]]);
test('범위 잇기: 순서를 지키고, 버퍼에서도 바로 뒤에 있으며 틈이 허용치 이하일 때만 잇는다', () => {
  const [a, b, c, d] = [{ first: 0, count: 6 }, { first: 6, count: 3 }, { first: 12, count: 3 }, { first: 30, count: 3 }];
  assert.deepStrictEqual(list(joinRanges([a, b, c, d], 0)), [[0, 9], [12, 3], [30, 3]]);
  assert.deepStrictEqual(list(joinRanges([a, b, c, d], 3)), [[0, 15], [30, 3]]);
  assert.deepStrictEqual(list(joinRanges([a, b, c, d], 15)), [[0, 33]]);
  assert.deepStrictEqual(list(joinRanges([b, a], 99)), [[6, 3], [0, 6]], 'G-RC02: 뒤에 있는 것을 먼저 그리면 순서를 바꾸지 않는다');
  assert.deepStrictEqual(list(joinRanges([a, c, b], 99)), [[0, 6], [12, 3], [6, 3]], '사이에 나중에 그릴 메시가 있으면 건너뛰어 잇지 않는다');
  assert.deepStrictEqual(list(joinRanges([a, c], 99, [a, b, c])), [[0, 6], [12, 3]], '사이의 메시가 다른 묶음에서 그려져도 그렇다');
  assert.deepStrictEqual(list(joinRanges([], 9)), []);
});

test('범위 잇기: 어떤 순서·틈에서도, 이은 범위를 차례로 그리면 원래 목록을 차례로 그린 것과 같다', () => {
  let x = 7; const rnd = (n) => { x = (Math.imul(x, 48271) >>> 0) % 0x7fffffff; return x % n; };
  for (let round = 0; round < 3000; round++) {
    const all = []; let at = 0;
    for (let i = 1 + rnd(9); i > 0; i--) { at += rnd(3) * 3; const count = 3 * (1 + rnd(3)); all.push({ first: at, count }); at += count; }
    for (let i = all.length - 1; i > 0; i--) if (rnd(3) === 0) { const j = rnd(i + 1); [all[i], all[j]] = [all[j], all[i]]; }
    const recs = all.filter(() => rnd(4) !== 0), owner = new Map(all.flatMap((m) => Array.from({ length: m.count }, (_, k) => [m.first + k, m])));
    const got = list(joinRanges(recs, rnd(4) * 3, all)).flatMap(([first, count]) => Array.from({ length: count }, (_, k) => first + k)).filter((v) => owner.has(v));
    assert.deepStrictEqual(got, recs.flatMap((m) => Array.from({ length: m.count }, (_, k) => m.first + k)));
  }
});
