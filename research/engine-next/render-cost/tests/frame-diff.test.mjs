// 고친 검사기(renderer/src/frame.mjs)를 고치기 전 검사기(lab/before, 7c88929)와 나란히 돌려 맞댄다.
// 같은 입력이면 받는지·거부하는지, 거부 코드·이유·문구, 얼린 사본의 값, 바이트 표현, 지문이 모두 같아야 한다.
// 고친 쪽은 지난 프레임을 기억하므로 낱개가 아니라 이어지는 프레임으로 시험한다. 무작위는 시드로 고정한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as now from '../../renderer/src/frame.mjs';
import * as old from '../lab/before/renderer/src/frame.mjs';

function rng(seed) { // mulberry32
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, int: (n) => Math.floor(next() * n), pick: (list) => list[Math.floor(next() * list.length)], chance: (p) => next() < p };
}

const flat = (r) => (r.ok ? r.value : r.error);
let seen = {};
/** make()는 부를 때마다 같은 내용의 새 입력을 준다: 두 검사기가 서로의 입력을 보지 못한다. */
function same(make, note = '') {
  const a = now.createRenderFrame(make('now'));
  const b = old.createRenderFrame(make('old'));
  assert.equal(a.ok, b.ok, `${note} ${JSON.stringify(flat(a))?.slice(0, 200)} / ${JSON.stringify(flat(b))?.slice(0, 200)}`);
  if (!a.ok) {
    assert.deepStrictEqual({ ...a.error }, { ...b.error }, note);
    seen[a.error.reason] = (seen[a.error.reason] ?? 0) + 1;
    return null;
  }
  seen.ok = (seen.ok ?? 0) + 1;
  assert.deepStrictEqual(a.value, b.value, note); // deepStrictEqual은 -0과 0을 가른다
  assert.ok(Object.isFrozen(a.value) && Object.isFrozen(a.value.entities) && Object.isFrozen(a.value.events));
  for (const e of a.value.entities) assert.ok(Object.isFrozen(e) && Object.getPrototypeOf(e) === Object.prototype);
  const bytes = now.encodeFrame(a.value);
  assert.deepStrictEqual(bytes, old.encodeFrame(b.value), note);
  const sum = old.frameChecksum(b.value);
  assert.equal(now.frameChecksum(a.value), sum, note);
  assert.equal(now.fnv1a32(bytes), sum, note);
  return a.value;
}

const KINDS = ['box', 'pose.q', 'p1.2', 'camera', 'a'.repeat(64), 'Z-9:_.'];
const number = (r) => r.pick([0, -0, 1, -1, 0.1, -2.5e-300, 5e-324, 1e9, -1e9, 123456.789, r.next() * 100, -r.next(), Math.PI]);
const entity = (r, id) => ({ id, kind: r.pick(KINDS), x: number(r), y: number(r), z: number(r), yaw: number(r), scale: r.pick([1, 0.5, 1e6, 5e-324, r.next() + 0.001]) });
const event = (r, seq, ids) => ({ seq, type: r.pick(['hit', 'burn']), entityId: ids.length && r.chance(0.7) ? r.pick(ids) : 0, x: number(r), y: number(r), z: number(r), seed: r.pick([0, 7, 0xffffffff]) });
function scene(r, n) {
  const entities = [];
  let id = 0;
  for (let i = 0; i < n; i++) entities.push(entity(r, (id += 1 + r.int(3))));
  return entities;
}
const clone = (e) => ({ ...e });

// 하나를 망가뜨리는 방법들. e는 새 객체이고, 새 객체를 돌려주거나 e를 고친다.
const BAD_VALUES = [undefined, null, NaN, Infinity, -Infinity, '1', '', 1.5, -1, 0, -0, 2 ** 32, 2 ** 53, 1e9 + 1, -1e9 - 1, 1e6 + 1, true, {}, [], 5n, Symbol('s'), () => 1, 'a b', '-x', 'a'.repeat(65), '한글', 'a\n'];
const FIELDS = ['id', 'kind', 'x', 'y', 'z', 'yaw', 'scale'];
const breakers = [
  (r, e) => { e[r.pick(FIELDS)] = r.pick(BAD_VALUES); return e; },
  (r, e) => { delete e[r.pick(FIELDS)]; return e; },
  (r, e) => { e[r.pick(['extra', '__proto', 'ID', '0', 'toString'])] = 1; return e; },
  (r, e) => { delete e[r.pick(FIELDS)]; e.extra = 1; return e; },
  (r, e) => { Object.defineProperty(e, r.pick(['hidden', 'x']), { value: 1, enumerable: false, configurable: true }); return e; },
  (r, e) => { e[Symbol('s')] = 1; return e; },
  (r, e) => { delete e[r.pick(FIELDS)]; e[Symbol('s')] = 1; return e; },
  (r, e) => { Object.defineProperty(e, r.pick(FIELDS), { get() { throw new Error('getter ran'); }, enumerable: true, configurable: true }); return e; },
  (r, e) => { Object.defineProperty(e, r.pick(FIELDS), { set() {}, enumerable: true, configurable: true }); return e; },
  (r, e) => Object.assign(Object.create(null), e),
  (r, e) => Object.assign(Object.create({}), e),
  (r, e) => Object.assign(Object.create({ x: 1 }), e),
  (r, e) => Object.assign([], e),
  (r) => r.pick([null, undefined, 1, 'x', [], Symbol('q'), () => 1, new Date(0), new Map()]),
  (r, e) => Object.fromEntries(Object.entries(e).reverse()),
  (r, e) => { const k = r.pick(FIELDS), v = e[k]; delete e[k]; e[k] = v; return e; },
  (r, e) => new Proxy(e, {}),
  (r, e) => new Proxy(e, { ownKeys() { throw new Error('trap'); } }),
  (r, e) => new Proxy(e, { getPrototypeOf() { throw new Error('trap'); } }),
  (r, e) => { const at = r.pick(FIELDS); return new Proxy(e, { getOwnPropertyDescriptor(t, k) { if (k === at) throw new Error('trap'); return Reflect.getOwnPropertyDescriptor(t, k); } }); },
  (r, e) => { const at = r.pick(FIELDS); return new Proxy(e, { get(t, k) { if (k === at) throw new Error('get ran'); return t[k]; } }); },
  (r, e) => { const p = Proxy.revocable(e, {}); p.revoke(); return p.proxy; },
  (r, e) => Object.freeze(e),
];

test('이어지는 프레임: 값·순서·개수가 무작위로 바뀌어도 고치기 전 검사기와 같다', () => {
  for (let seed = 1; seed <= 60; seed++) {
    const r = rng(seed);
    let list = scene(r, r.int(40));
    let kept = null; // 고친 검사기가 돌려준 얼린 엔티티
    for (let step = 0; step < 40; step++) {
      list = list.map((e) => (r.chance(0.3) ? { ...entity(r, e.id), ...(r.chance(0.5) ? { kind: e.kind } : {}) } : e));
      if (r.chance(0.2) && list.length) list = list.filter(() => !r.chance(0.15));
      if (r.chance(0.2)) { const have = new Set(list.map((e) => e.id)); for (let k = 0; k < 4; k++) { const id = 1 + r.int(120); if (!have.has(id)) { have.add(id); list.push(entity(r, id)); } } list.sort((a, b) => a.id - b.id); }
      if (r.chance(0.05)) list = [];
      let sent = list;
      if (r.chance(0.35) && list.length) { // 망가뜨리기, 겹치기, 자리 바꾸기
        const i = r.int(list.length), how = r.int(4);
        sent = [...list];
        if (how === 0) sent.splice(i, 0, clone(r.pick(list)));
        else if (how === 1) { const j = r.int(list.length); [sent[i], sent[j]] = [sent[j], sent[i]]; }
        else { const s = r.int(1e9), b = r.int(breakers.length), e = sent[i]; sent[i] = { broken: () => breakers[b](rng(s), clone(e)) }; }
      }
      const ids = list.map((e) => e.id);
      const events = Array.from({ length: r.int(4) }, (_, k) => event(r, k * 2 + r.int(2), ids));
      if (events.length && r.chance(0.2)) events[r.int(events.length)] = { ...events[0], ...r.pick([{ seq: 0 }, { entityId: 9999 }, { seed: -1 }, { x: NaN }, { type: '' }, { more: 1 }]) };
      const tick = r.pick([0, step, 2 ** 40 + step, Number.MAX_SAFE_INTEGER]);
      const reuse = r.chance(0.6) ? kept : null; // 안 바뀐 것은 지난번에 받은 얼린 객체로 넘긴다(고친 쪽에만)
      const got = same((side) => ({
        version: 1, tick, worldId: 'w', events: events.map(clone),
        entities: sent.map((e) => (e.broken ? e.broken() : (side === 'now' && reuse?.get(JSON.stringify([e, Object.is(e.x, -0), Object.is(e.y, -0), Object.is(e.z, -0), Object.is(e.yaw, -0)]))) || clone(e))),
      }), `seed ${seed} step ${step}`);
      if (got && r.chance(0.8)) kept = new Map(got.entities.map((e) => [JSON.stringify([e, Object.is(e.x, -0), Object.is(e.y, -0), Object.is(e.z, -0), Object.is(e.yaw, -0)]), e]));
    }
  }
});

test('망가뜨리는 방법마다: 처음 보는 프레임에서도, 바로 앞 프레임이 정상이었어도 거부가 같다', () => {
  for (let b = 0; b < breakers.length; b++) {
    for (let s = 0; s < 120; s++) {
      const r = rng(b * 1000 + s);
      const list = scene(r, 6);
      const at = r.int(6), pick = r.int(1e9);
      const frame = (broken) => ({ version: 1, tick: 1, worldId: 'w', events: [], entities: list.map((e, i) => (broken && i === at ? breakers[b](rng(pick), clone(e)) : clone(e))) });
      if (s % 2) assert.ok(same(() => frame(false)));
      same(() => frame(true), `breaker ${b} seed ${s}`);
      assert.ok(same(() => frame(false)), '거부한 뒤에도 정상 프레임은 그대로 받는다');
    }
  }
});

test('칸마다 틀린 값: 어느 칸이 먼저 걸리는지까지 같다 (두 칸이 함께 틀려도)', () => {
  const base = { id: 5, kind: 'box', x: 1, y: 2, z: 3, yaw: 0, scale: 1 };
  for (const f of FIELDS) for (const v of BAD_VALUES) {
    same(() => ({ version: 1, tick: 0, worldId: 'w', events: [], entities: [{ ...base }] }));
    same(() => ({ version: 1, tick: 0, worldId: 'w', events: [], entities: [{ ...base, [f]: v }] }), `${f}=${String(v)}`);
    for (const g of FIELDS) for (const w of [NaN, 'a b', -1, undefined]) same(() => ({ version: 1, tick: 0, worldId: 'w', events: [], entities: [{ ...base, [f]: v, [g]: w }] }), `${f}=${String(v)} ${g}=${String(w)}`);
  }
});

test('프레임 겉껍데기와 배열이 틀린 경우', () => {
  const e = { id: 1, kind: 'box', x: 0, y: 0, z: 0, yaw: 0, scale: 1 };
  const good = () => ({ version: 1, tick: 0, worldId: 'w', entities: [{ ...e }], events: [] });
  for (const k of ['version', 'tick', 'worldId', 'entities', 'events']) {
    for (const v of BAD_VALUES) same(() => ({ ...good(), [k]: v }), `${k}=${String(v)}`);
    same(() => { const f = good(); delete f[k]; return f; });
    same(() => Object.defineProperty(good(), k, { get() { throw new Error('getter ran'); } }));
  }
  same(() => ({ ...good(), more: 1 }));
  for (const v of BAD_VALUES) same(() => v);
  same(() => { const f = good(); f.entities.extra = 1; return f; });
  same(() => { const f = good(); f.entities.length = 3; return f; });
  same(() => { const f = good(); f.entities = new Array(4097); return f; });
  same(() => { const f = good(); Object.defineProperty(f.entities, 0, { get() { throw new Error('getter ran'); } }); return f; });
  same(() => { const f = good(); f.entities = Object.setPrototypeOf(f.entities, {}); return f; });
  same(() => { const f = good(); f.entities = new Proxy(f.entities, { getOwnPropertyDescriptor() { throw new Error('trap'); } }); return f; });
});

test('바뀔 수 있는 입력은 같은 객체를 다시 넘겨도 매번 읽는다', () => {
  const e = { id: 1, kind: 'box', x: 0, y: 0, z: 0, yaw: 0, scale: 1 };
  const frame = () => ({ version: 1, tick: 0, worldId: 'w', entities: [e], events: [] });
  const first = now.createRenderFrame(frame()).value;
  e.x = 7;
  assert.equal(first.entities[0].x, 0, '받은 사본은 입력을 따라 바뀌지 않는다');
  assert.equal(now.createRenderFrame(frame()).value.entities[0].x, 7);
  e.x = NaN;
  assert.equal(now.createRenderFrame(frame()).error.reason, 'F_NONFINITE');
  e.x = 0; e.scale = 0;
  assert.equal(now.createRenderFrame(frame()).error.reason, 'F_RANGE');
  e.scale = 1; e.extra = 1;
  assert.equal(now.createRenderFrame(frame()).error.reason, 'F_UNKNOWN_KEY');
  // 얼어 있어도 이 모듈이 만든 객체가 아니면 검사한다
  assert.equal(now.createRenderFrame({ ...frame(), entities: [Object.freeze({ ...first.entities[0], x: Infinity })] }).error.reason, 'F_NONFINITE');
});

test('한 칸만 0에서 -0으로(또는 거꾸로) 바뀌어도 새 값으로 본다', () => {
  for (const key of ['x', 'y', 'z', 'yaw']) for (const v of [0, -0, 0]) {
    const got = same(() => ({ version: 1, tick: 0, worldId: 'w', events: [], entities: [{ id: 1, kind: 'box', x: 0, y: 0, z: 0, yaw: 0, scale: 1, [key]: v }] }), key);
    assert.ok(Object.is(got.entities[0][key], v));
  }
});

test('엔진이 돌려준 얼린 엔티티를 다시 넘겨도 자리(번호 순서·겹침)는 검사한다', () => {
  const mk = (id) => ({ id, kind: 'box', x: id, y: 0, z: 0, yaw: 0, scale: 1 });
  const f = (entities) => now.createRenderFrame({ version: 1, tick: 0, worldId: 'w', entities, events: [] });
  const [a, b, c] = f([mk(1), mk(2), mk(3)]).value.entities;
  assert.equal(f([a, a, b]).error.reason, 'F_DUP_ID');
  assert.equal(f([b, a, c]).error.reason, 'F_ORDER');
  assert.equal(f([mk(5), a]).error.reason, 'F_ORDER');
  assert.deepStrictEqual(f([a, c]).value.entities.map((e) => e.id), [1, 3]);
  assert.deepStrictEqual(f([a, b, c]).value.entities.map((e) => e.id), [1, 2, 3], '한 프레임 쉰 엔티티도 받는다');
  assert.equal(f([a, b, new Proxy(c, {})]).ok, true);
});

test('값은 칸마다 한 번만 읽는다: 읽을 때마다 다른 값을 내는 Proxy로 검사를 속일 수 없다', () => {
  for (const mod of [old, now]) {
    const reads = {};
    const base = { id: 1, kind: 'box', x: 1, y: 1, z: 1, yaw: 0, scale: 1 };
    const tricky = new Proxy(base, { getOwnPropertyDescriptor(t, k) { reads[k] = (reads[k] ?? 0) + 1; return { value: k === 'x' && reads[k] > 1 ? NaN : t[k], writable: true, enumerable: true, configurable: true }; } });
    const r = mod.createRenderFrame({ version: 1, tick: 0, worldId: 'w', entities: [tricky], events: [] });
    assert.equal(r.value.entities[0].x, 1);
    assert.deepStrictEqual(reads, { id: 1, kind: 1, x: 1, y: 1, z: 1, yaw: 1, scale: 1 });
  }
});

test('검사 도중 다른 프레임을 끼워 넣어도(재진입) 결과가 같다', () => {
  const mk = (id, x) => ({ id, kind: 'box', x, y: 0, z: 0, yaw: 0, scale: 1 });
  const nest = (mod) => new Proxy(mk(2, 5), { ownKeys(t) { mod.createRenderFrame({ version: 1, tick: 9, worldId: 'inner', entities: [mk(1, 1), mk(2, 8), mk(3, 9)], events: [] }); return Reflect.ownKeys(t); } });
  for (let i = 0; i < 3; i++) same((side) => ({ version: 1, tick: 1, worldId: 'w', entities: [mk(1, i), nest(side === 'now' ? now : old), mk(3, 0)], events: [] }));
});

// G-RC01(이온): 고친 검사기가 키 목록을 두 번 물어서, 첫 물음에만 여분의 키를 보여 주는 Proxy가 통과했다.
test('G-RC01 첫 물음에만 심벌 키를 보여 주는 Proxy는 고치기 전과 같이 거부한다', () => {
  for (const extra of [Symbol('extra'), 'extra']) for (const drop of [null, 'yaw']) for (const on of [1, 2]) {
    const got = same(() => {
      const e = { id: 1, kind: 'a', x: 0, y: 0, z: 0, yaw: 0, scale: 1 }; let calls = 0;
      if (drop) delete e[drop];
      return { version: 1, tick: 1, worldId: 'w', events: [], entities: [new Proxy(e, { ownKeys: (t) => (++calls === on ? [...Reflect.ownKeys(t), extra] : Reflect.ownKeys(t)) })] };
    }, `${String(extra)} ${drop} ${on}`);
    assert.equal(got === null, on === 1 || drop !== null);
  }
});

const TRAPS = ['getPrototypeOf', 'ownKeys', 'getOwnPropertyDescriptor', 'get', 'has', 'isExtensible'];
/** 프레임의 모든 객체를 Proxy로 싸서, 검사기가 무엇을 어떤 순서로 묻는지 적는다. twist(번호)가 답을 바꿔치기한다. */
function spied(log, twist) {
  const wrap = (o, name) => new Proxy(o, Object.fromEntries(TRAPS.map((trap) => [trap, (t, ...a) => {
    const n = log.push(`${name}.${trap}(${typeof a[0] === 'object' ? '' : String(a[0] ?? '')})`);
    const real = Reflect[trap](t, ...(trap === 'get' ? [a[0]] : a));
    return twist ? twist(n, trap, real, t) : real;
  }])));
  return (f) => wrap({ ...f, entities: wrap(f.entities.map((e, i) => wrap(e, `e${i}`)), 'entities'), events: wrap(f.events.map((e, i) => wrap(e, `v${i}`)), 'events') }, 'frame');
}

test('검사기가 입력에 묻는 것과 그 순서·횟수가 고치기 전과 똑같다', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const logs = {}, r = rng(seed), list = scene(r, 1 + r.int(5)), bad = r.chance(0.6) ? r.int(FIELDS.length) : -1, value = r.pick(BAD_VALUES), at = r.int(list.length);
    const events = Array.from({ length: r.int(3) }, (_, k) => event(r, k, list.map((e) => e.id)));
    for (let again = 0; again < 2; again++) {
      same((side) => spied((logs[side] = []))({ version: 1, tick: 1, worldId: 'w', events: events.map(clone), entities: list.map((e, i) => (i === at && bad >= 0 ? { ...e, [FIELDS[bad]]: value } : clone(e))) }), `seed ${seed}`);
      assert.deepStrictEqual(logs.now, logs.old, `seed ${seed}`);
    }
  }
});

test('물을 때마다 답을 바꾸는 Proxy로도 고치기 전과 다른 결과를 얻을 수 없다', () => {
  for (let seed = 1; seed <= 6000; seed++) {
    const pick = rng(seed), list = scene(pick, 1 + pick.int(3)), events = pick.chance(0.4) ? [event(pick, 0, list.map((e) => e.id))] : [];
    const s = pick.int(1e9), from = pick.int(60), rate = pick.pick([0.02, 0.1, 0.5]);
    same(() => {
      const r = rng(s);
      return spied([], (n, trap, real) => {
        if (n < from || !r.chance(rate)) return real;
        if (trap === 'ownKeys' && !real.includes('length')) return r.pick([[...real, Symbol('q')], [...real, 'more'], real.slice(1), [...real].reverse(), [...real.slice(1), 'more'], []]);
        if (trap === 'getOwnPropertyDescriptor' && real?.configurable) return r.pick([undefined, { ...real, value: r.pick(BAD_VALUES) }, { get() { throw new Error('getter ran'); }, configurable: true, enumerable: true }]);
        if (trap === 'getPrototypeOf') return r.pick([null, Object.prototype, Array.prototype, {}]);
        return real;
      })({ version: 1, tick: 1, worldId: 'w', events: events.map(clone), entities: list.map(clone) });
    }, `seed ${seed}`);
  }
});

test('위 시험들이 거부 이유를 두루 지나갔다', () => {
  for (const reason of ['ok', 'F_TYPE', 'F_NOT_PLAIN', 'F_UNKNOWN_KEY', 'F_MISSING_KEY', 'F_ACCESSOR', 'F_SIZE', 'F_SPARSE', 'F_TOKEN', 'F_NOT_INTEGER', 'F_RANGE', 'F_NONFINITE', 'F_DUP_ID', 'F_ORDER', 'F_EVENT_REF', 'F_VERSION', 'F_HOSTILE']) assert.ok(seen[reason] > 0, `${reason}: ${JSON.stringify(seen)}`);
  console.log(`# 맞댄 결과 수: ${JSON.stringify(seen)}`);
});
