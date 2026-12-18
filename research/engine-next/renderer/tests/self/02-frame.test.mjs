// SELF-TEST (same author as the implementation). Not independent verification.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRenderFrame, isRenderFrame, encodeFrame, frameChecksum, fnv1a32, FRAME_LIMITS, FRAME_VERSION, ErrorCode, ContractError } from '../../src/index.mjs';
import { baselineInput, frameOf, rawBytes, sha256, assertDeepFrozenData } from '../fixtures/helpers.mjs';

const reject = (input) => {
  const r = createRenderFrame(input);
  assert.equal(r.ok, false, 'expected rejection');
  assert.equal(r.error.code, ErrorCode.BAD_FRAME);
  return r.error.reason;
};
const edit = (fn) => {
  const input = baselineInput();
  const out = fn(input);
  return out === undefined ? input : out;
};

test('F-01 positive control: the baseline input is accepted and becomes a deep-frozen snapshot', () => {
  const input = baselineInput();
  const r = createRenderFrame(input);
  assert.equal(r.ok, true);
  const frame = r.value;
  assert.equal(isRenderFrame(frame), true);
  assert.equal(frame.version, FRAME_VERSION);
  assertDeepFrozenData(frame);
  assert.deepEqual(JSON.parse(JSON.stringify(frame)), input);
  assert.deepEqual(Object.keys(frame), ['version', 'tick', 'worldId', 'entities', 'events']);
});

test('F-02 the snapshot is detached: it shares no object with its input and ignores later input changes', () => {
  const input = baselineInput();
  const frame = createRenderFrame(input).value;
  assert.notEqual(frame, input);
  assert.notEqual(frame.entities, input.entities);
  assert.notEqual(frame.entities[0], input.entities[0]);
  assert.notEqual(frame.events[0], input.events[0]);
  const before = sha256(encodeFrame(frame));
  input.tick = 999;
  input.entities[0].x = 123;
  input.entities.push({ id: 99, kind: 'unit', x: 0, y: 0, z: 0, yaw: 0, scale: 1 });
  input.events.length = 0;
  assert.equal(sha256(encodeFrame(frame)), before);
  assert.equal(frame.tick, 42);
  assert.equal(frame.entities.length, 3);
});

test('F-03 createRenderFrame never mutates its input (accepted and rejected inputs, byte comparison)', () => {
  const good = baselineInput();
  const goodBefore = rawBytes(good);
  createRenderFrame(good);
  assert.equal(Buffer.compare(rawBytes(good), goodBefore), 0);
  const bad = edit((i) => { i.entities[1].x = NaN; });
  const badBefore = rawBytes(bad);
  assert.equal(createRenderFrame(bad).ok, false);
  assert.equal(Buffer.compare(rawBytes(bad), badBefore), 0);
  const frozen = baselineInput();
  for (const e of frozen.entities) Object.freeze(e);
  for (const e of frozen.events) Object.freeze(e);
  Object.freeze(frozen.entities);
  Object.freeze(frozen.events);
  Object.freeze(frozen);
  assert.equal(createRenderFrame(frozen).ok, true, 'a fully frozen input is readable');
  assert.equal(isRenderFrame(frozen), false, 'freezing alone does not make a snapshot');
});

class Vec { constructor() { Object.assign(this, { id: 1, kind: 'unit', x: 0, y: 0, z: 0, yaw: 0, scale: 1 }); } }
class MyArray extends Array {}

// [name, mutation, expected reason]. Every case starts from the accepted baseline (F-01).
const CASES = [
  ['frame undefined', () => undefined, 'F_TYPE', true],
  ['frame null', () => null, 'F_TYPE', true],
  ['frame number', () => 5, 'F_TYPE', true],
  ['frame string', () => '{"version":1}', 'F_TYPE', true],
  ['frame array', () => [], 'F_TYPE', true],
  ['frame function', () => () => 1, 'F_TYPE', true],
  ['frame Map', () => new Map(), 'F_NOT_PLAIN', true],
  ['frame Date', () => new Date(0), 'F_NOT_PLAIN', true],
  ['frame inherits its fields', (i) => Object.create(i), 'F_NOT_PLAIN'],
  ['frame extra key', (i) => { i.save = { gold: 1 }; }, 'F_UNKNOWN_KEY'],
  ['frame symbol key', (i) => { delete i.events; i[Symbol('events')] = []; }, 'F_UNKNOWN_KEY'],
  ['frame __proto__ own key', (i) => { delete i.events; Object.defineProperty(i, '__proto__', { value: {}, enumerable: true }); }, 'F_UNKNOWN_KEY'],
  ['frame missing events', (i) => { delete i.events; }, 'F_MISSING_KEY'],
  ['frame missing version', (i) => { delete i.version; }, 'F_MISSING_KEY'],
  ['frame tick accessor', (i) => { Object.defineProperty(i, 'tick', { get: () => 1, enumerable: true }); }, 'F_ACCESSOR'],
  ['version 0', (i) => { i.version = 0; }, 'F_VERSION'],
  ['version 2', (i) => { i.version = 2; }, 'F_VERSION'],
  ['version "1"', (i) => { i.version = '1'; }, 'F_VERSION'],
  ['version 1.5', (i) => { i.version = 1.5; }, 'F_VERSION'],
  ['version NaN', (i) => { i.version = NaN; }, 'F_VERSION'],
  ['version null', (i) => { i.version = null; }, 'F_VERSION'],
  ['tick -1', (i) => { i.tick = -1; }, 'F_RANGE'],
  ['tick 1.5', (i) => { i.tick = 1.5; }, 'F_NOT_INTEGER'],
  ['tick NaN', (i) => { i.tick = NaN; }, 'F_NOT_INTEGER'],
  ['tick Infinity', (i) => { i.tick = Infinity; }, 'F_NOT_INTEGER'],
  ['tick 2^53', (i) => { i.tick = 2 ** 53; }, 'F_NOT_INTEGER'],
  ['tick "5"', (i) => { i.tick = '5'; }, 'F_TYPE'],
  ['tick null', (i) => { i.tick = null; }, 'F_TYPE'],
  ['tick bigint', (i) => { i.tick = 5n; }, 'F_TYPE'],
  ['worldId empty', (i) => { i.worldId = ''; }, 'F_TOKEN'],
  ['worldId with space', (i) => { i.worldId = 'a b'; }, 'F_TOKEN'],
  ['worldId path traversal', (i) => { i.worldId = '../save'; }, 'F_TOKEN'],
  ['worldId non-ascii', (i) => { i.worldId = 'wörld'; }, 'F_TOKEN'],
  ['worldId control char', (i) => { i.worldId = 'a\u0000b'; }, 'F_TOKEN'],
  ['worldId leading dash', (i) => { i.worldId = '-x'; }, 'F_TOKEN'],
  ['worldId trailing newline', (i) => { i.worldId = 'world\n'; }, 'F_TOKEN'],
  ['worldId 65 chars', (i) => { i.worldId = 'a'.repeat(65); }, 'F_SIZE'],
  ['worldId 10 MB', (i) => { i.worldId = 'a'.repeat(10 * 1024 * 1024); }, 'F_SIZE'],
  ['worldId number', (i) => { i.worldId = 5; }, 'F_TYPE'],
  ['worldId String object', (i) => { i.worldId = new String('w'); }, 'F_TYPE'],
  ['entities null', (i) => { i.entities = null; }, 'F_TYPE'],
  ['entities object', (i) => { i.entities = { length: 0 }; }, 'F_TYPE'],
  ['entities typed array', (i) => { i.entities = new Float64Array(3); }, 'F_TYPE'],
  ['entities Array subclass', (i) => { i.entities = MyArray.from(i.entities); }, 'F_NOT_PLAIN'],
  ['entities hole', (i) => { delete i.entities[1]; }, 'F_SPARSE'],
  ['entities extra property', (i) => { i.entities.owner = 'x'; }, 'F_UNKNOWN_KEY'],
  ['entities accessor element', (i) => { Object.defineProperty(i.entities, 0, { get: () => ({}), enumerable: true, configurable: true }); }, 'F_ACCESSOR'],
  ['entities 4097', (i) => { i.entities = Array.from({ length: 4097 }, (_, k) => ({ id: k + 1, kind: 'u', x: 0, y: 0, z: 0, yaw: 0, scale: 1 })); i.events = []; }, 'F_SIZE'],
  ['entities sparse 2^32-1', (i) => { i.entities = new Array(2 ** 32 - 1); }, 'F_SIZE'],
  ['entity null', (i) => { i.entities[0] = null; }, 'F_TYPE'],
  ['entity array', (i) => { i.entities[0] = [1, 'unit', 0, 0, 0, 0, 1]; }, 'F_TYPE'],
  ['entity class instance', (i) => { i.entities[0] = new Vec(); }, 'F_NOT_PLAIN'],
  ['entity extra key', (i) => { i.entities[0].hp = 10; }, 'F_UNKNOWN_KEY'],
  ['entity missing key', (i) => { delete i.entities[0].yaw; }, 'F_MISSING_KEY'],
  ['entity accessor', (i) => { Object.defineProperty(i.entities[0], 'x', { get: () => 0, enumerable: true }); }, 'F_ACCESSOR'],
  ['entity id 0', (i) => { i.entities[0].id = 0; }, 'F_RANGE'],
  ['entity id -1', (i) => { i.entities[0].id = -1; }, 'F_RANGE'],
  ['entity id 2^32', (i) => { i.entities[2].id = 2 ** 32; }, 'F_RANGE'],
  ['entity id 1.5', (i) => { i.entities[0].id = 1.5; }, 'F_NOT_INTEGER'],
  ['entity id NaN', (i) => { i.entities[0].id = NaN; }, 'F_NOT_INTEGER'],
  ['entity id "1"', (i) => { i.entities[0].id = '1'; }, 'F_TYPE'],
  ['entity id duplicate adjacent', (i) => { i.entities[1].id = 1; }, 'F_DUP_ID'],
  ['entity id duplicate apart', (i) => { i.entities[2].id = 1; }, 'F_DUP_ID'],
  ['entity ids unsorted', (i) => { i.entities.reverse(); }, 'F_ORDER'],
  ['entity x NaN', (i) => { i.entities[0].x = NaN; }, 'F_NONFINITE'],
  ['entity y Infinity', (i) => { i.entities[0].y = Infinity; }, 'F_NONFINITE'],
  ['entity z -Infinity', (i) => { i.entities[0].z = -Infinity; }, 'F_NONFINITE'],
  ['entity yaw NaN', (i) => { i.entities[0].yaw = NaN; }, 'F_NONFINITE'],
  ['entity x beyond limit', (i) => { i.entities[0].x = 1e9 + 1; }, 'F_RANGE'],
  ['entity z beyond -limit', (i) => { i.entities[0].z = -1e9 - 1; }, 'F_RANGE'],
  ['entity x 1e308', (i) => { i.entities[0].x = 1e308; }, 'F_RANGE'],
  ['entity x "1"', (i) => { i.entities[0].x = '1'; }, 'F_TYPE'],
  ['entity x null', (i) => { i.entities[0].x = null; }, 'F_TYPE'],
  ['entity x bigint', (i) => { i.entities[0].x = 1n; }, 'F_TYPE'],
  ['entity x boxed', (i) => { i.entities[0].x = new Number(1); }, 'F_TYPE'],
  ['entity x array', (i) => { i.entities[0].x = [1]; }, 'F_TYPE'],
  ['entity scale 0', (i) => { i.entities[0].scale = 0; }, 'F_RANGE'],
  ['entity scale -1', (i) => { i.entities[0].scale = -1; }, 'F_RANGE'],
  ['entity scale too large', (i) => { i.entities[0].scale = 1e6 + 1; }, 'F_RANGE'],
  ['entity scale NaN', (i) => { i.entities[0].scale = NaN; }, 'F_NONFINITE'],
  ['entity kind empty', (i) => { i.entities[0].kind = ''; }, 'F_TOKEN'],
  ['entity kind script', (i) => { i.entities[0].kind = '<script>'; }, 'F_TOKEN'],
  ['entity kind 65 chars', (i) => { i.entities[0].kind = 'k'.repeat(65); }, 'F_SIZE'],
  ['entity kind number', (i) => { i.entities[0].kind = 5; }, 'F_TYPE'],
  ['events null', (i) => { i.events = null; }, 'F_TYPE'],
  ['events hole', (i) => { delete i.events[0]; }, 'F_SPARSE'],
  ['events 1025', (i) => { i.events = Array.from({ length: 1025 }, (_, k) => ({ seq: k, type: 't', entityId: 0, x: 0, y: 0, z: 0, seed: 0 })); }, 'F_SIZE'],
  ['event not object', (i) => { i.events[0] = 'spark'; }, 'F_TYPE'],
  ['event extra key', (i) => { i.events[0].command = 'deploy'; }, 'F_UNKNOWN_KEY'],
  ['event missing key', (i) => { delete i.events[0].seed; }, 'F_MISSING_KEY'],
  ['event seq -1', (i) => { i.events[0].seq = -1; }, 'F_RANGE'],
  ['event seq 2^32', (i) => { i.events[1].seq = 2 ** 32; }, 'F_RANGE'],
  ['event seq duplicate', (i) => { i.events[1].seq = 0; }, 'F_DUP_ID'],
  ['event seq unsorted', (i) => { i.events[0].seq = 5; }, 'F_ORDER'],
  ['event references missing entity', (i) => { i.events[0].entityId = 3; }, 'F_EVENT_REF'],
  ['event entityId -1', (i) => { i.events[0].entityId = -1; }, 'F_RANGE'],
  ['event entityId 1.5', (i) => { i.events[0].entityId = 1.5; }, 'F_NOT_INTEGER'],
  ['event seed -1', (i) => { i.events[0].seed = -1; }, 'F_RANGE'],
  ['event seed 2^32', (i) => { i.events[0].seed = 2 ** 32; }, 'F_RANGE'],
  ['event seed 1.5', (i) => { i.events[0].seed = 1.5; }, 'F_NOT_INTEGER'],
  ['event seed "7"', (i) => { i.events[0].seed = '7'; }, 'F_TYPE'],
  ['event type bad', (i) => { i.events[0].type = 'a/b'; }, 'F_TOKEN'],
  ['event x NaN', (i) => { i.events[0].x = NaN; }, 'F_NONFINITE'],
  ['event z beyond limit', (i) => { i.events[0].z = 2e9; }, 'F_RANGE'],
];

test(`F-04 ${CASES.length} malformed or malicious inputs are each rejected with the expected reason`, () => {
  assert.equal(createRenderFrame(baselineInput()).ok, true, 'control: the unmodified baseline is accepted');
  const seen = new Set();
  for (const [name, mutate, reason, replaces] of CASES) {
    assert.equal(seen.has(name), false, `duplicate case name ${name}`);
    seen.add(name);
    const base = baselineInput();
    const out = mutate(base);
    const input = replaces || out !== undefined ? out : base;
    let got;
    assert.doesNotThrow(() => { got = reject(input); }, name);
    assert.equal(got, reason, name);
  }
  assert.ok(CASES.length >= 100);
});

test('F-05 boundary values on the accepted side of every limit are accepted', () => {
  const big = {
    version: 1,
    tick: Number.MAX_SAFE_INTEGER,
    worldId: 'w'.repeat(64),
    entities: Array.from({ length: FRAME_LIMITS.maxEntities }, (_, k) => ({ id: k + 1, kind: 'k'.repeat(64), x: 1e9, y: -1e9, z: 0, yaw: -1e9, scale: 1e6 })),
    events: Array.from({ length: FRAME_LIMITS.maxEvents }, (_, k) => ({ seq: k, type: 't', entityId: 1, x: -1e9, y: 1e9, z: 0, seed: 0xffffffff })),
  };
  big.entities[big.entities.length - 1].id = 0xffffffff;
  big.events[big.events.length - 1].entityId = 0xffffffff;
  big.events[big.events.length - 1].seq = 0xffffffff;
  const r = createRenderFrame(big);
  assert.equal(r.ok, true, r.ok ? '' : r.error.message);
  assert.equal(r.value.entities.length, 4096);
  assert.equal(r.value.events.length, 1024);
  assert.equal(createRenderFrame({ version: 1, tick: 0, worldId: 'w', entities: [], events: [] }).ok, true, 'empty scene');
  const tiny = edit((i) => { i.entities[0].scale = Number.MIN_VALUE; i.entities[0].x = -0; });
  const t = createRenderFrame(tiny);
  assert.equal(t.ok, true);
  assert.equal(Object.is(t.value.entities[0].x, -0), true, '-0 is preserved, not normalised');
  const nullProto = Object.assign(Object.create(null), baselineInput());
  assert.equal(createRenderFrame(nullProto).ok, true, 'null-prototype records are plain data');
});

test('F-06 hostile inputs (throwing traps, revoked proxies, accessors, coercion hooks) are rejected without running attacker code paths that matter', () => {
  const boom = () => { throw new Error('attacker code ran'); };
  const traps = [
    { get: boom }, { ownKeys: boom }, { getOwnPropertyDescriptor: boom }, { getPrototypeOf: boom }, { has: boom },
  ];
  for (const handler of traps) {
    for (const target of [baselineInput(), baselineInput().entities]) {
      const p = new Proxy(target, handler);
      let r;
      assert.doesNotThrow(() => { r = createRenderFrame(Array.isArray(target) ? { ...baselineInput(), entities: p } : p); });
      if (!r.ok) assert.equal(r.error.code, ErrorCode.BAD_FRAME);
      else assertDeepFrozenData(r.value); // a transparent proxy may be read like plain data; the copy is still clean
    }
  }
  const { proxy, revoke } = Proxy.revocable(baselineInput(), {});
  revoke();
  assert.equal(reject(proxy), 'F_HOSTILE');
  assert.equal(reject(edit((i) => { i.entities = new Proxy(i.entities, { getOwnPropertyDescriptor: boom }); })), 'F_HOSTILE');

  let getterRuns = 0;
  const withGetter = edit((i) => { Object.defineProperty(i.entities[0], 'x', { get() { getterRuns++; return 0; }, enumerable: true }); });
  assert.equal(reject(withGetter), 'F_ACCESSOR');
  assert.equal(getterRuns, 0, 'accessors are never invoked');

  let coercions = 0;
  const sneaky = { valueOf() { coercions++; return 1; }, toString() { coercions++; return '1'; }, [Symbol.toPrimitive]() { coercions++; return 1; } };
  for (const field of ['x', 'id', 'scale', 'kind']) assert.equal(reject(edit((i) => { i.entities[0][field] = sneaky; })), 'F_TYPE');
  assert.equal(reject(edit((i) => { i.tick = sneaky; })), 'F_TYPE');
  assert.equal(reject(edit((i) => { i.worldId = sneaky; })), 'F_TYPE');
  assert.equal(coercions, 0, 'no implicit coercion of attacker objects');

  // A proxy that answers differently on every read cannot produce an inconsistent snapshot:
  // each field is read once, and the copy is validated data that re-validates to the same bytes.
  let n = 0;
  const flaky = new Proxy(baselineInput().entities[0], {
    getOwnPropertyDescriptor(t, k) {
      const d = Reflect.getOwnPropertyDescriptor(t, k);
      if (k === 'x') d.value = n++;
      return d;
    },
  });
  const r = createRenderFrame(edit((i) => { i.entities[0] = flaky; }));
  if (r.ok) {
    const again = createRenderFrame(JSON.parse(JSON.stringify(r.value)));
    assert.equal(again.ok, true);
    assert.equal(sha256(encodeFrame(again.value)), sha256(encodeFrame(r.value)));
  } else {
    assert.equal(r.error.code, ErrorCode.BAD_FRAME);
  }
});

test('F-07 a snapshot cannot be modified: every mutation attempt throws and the bytes stay identical', () => {
  const frame = frameOf();
  const before = sha256(encodeFrame(frame));
  const attempts = [
    (f) => { f.tick = 0; },
    (f) => { f.worldId = 'other'; },
    (f) => { f.extra = 1; },
    (f) => { delete f.tick; },
    (f) => { f.entities = []; },
    (f) => { f.entities.push({}); },
    (f) => { f.entities.pop(); },
    (f) => { f.entities.length = 0; },
    (f) => { f.entities.sort(() => -1); },
    (f) => { f.entities.reverse(); },
    (f) => { f.entities[0] = null; },
    (f) => { f.entities[0].x = 99; },
    (f) => { f.entities[0].hp = 1; },
    (f) => { delete f.entities[0].id; },
    (f) => { f.events[0].seed = 1; },
    (f) => { f.events.splice(0, 1); },
    (f) => { Object.defineProperty(f, 'tick', { value: 0 }); },
    (f) => { Object.defineProperty(f.entities[0], 'x', { get: () => 1 }); },
    (f) => { Object.setPrototypeOf(f, { evil: true }); },
    (f) => { Object.setPrototypeOf(f.entities, null); },
    (f) => { Object.assign(f.entities[1], { x: 5 }); },
  ];
  for (const [i, attempt] of attempts.entries()) {
    assert.throws(() => attempt(frame), TypeError, `attempt ${i}`);
    assert.equal(sha256(encodeFrame(frame)), before, `attempt ${i} left the bytes unchanged`);
  }
  assertDeepFrozenData(frame);
});

test('F-08 encodeFrame is deterministic, returns fresh bytes, and is sensitive to every single-field change', () => {
  const a = encodeFrame(frameOf());
  const b = encodeFrame(frameOf(baselineInput()));
  assert.equal(Buffer.compare(a, b), 0);
  assert.equal(String.fromCharCode(...a.subarray(0, 4)), 'ARF1');
  const frame = frameOf();
  const first = encodeFrame(frame);
  first.fill(0);
  assert.equal(Buffer.compare(encodeFrame(frame), a), 0, 'callers cannot poison later encodings');
  const nextUp = (x) => { const f = new Float64Array([x]); new BigUint64Array(f.buffer)[0] += 1n; return f[0]; };
  const changes = [
    (i) => { i.tick = 43; },
    (i) => { i.tick = 42 + 2 ** 32; },
    (i) => { i.worldId = 'synthetic-worlD'; },
    (i) => { i.entities[1].x = nextUp(1.5); },
    (i) => { i.entities[0].x = -0; },
    (i) => { i.entities[0].y = 1; },
    (i) => { i.entities[0].z = 1; },
    (i) => { i.entities[0].yaw = 1; },
    (i) => { i.entities[0].scale = 1.25; },
    (i) => { i.entities[0].kind = 'tree'; },
    (i) => { i.entities[2].id = 8; },
    (i) => { i.entities.pop(); },
    (i) => { i.entities.push({ id: 9, kind: 'unit', x: 0, y: 0, z: 0, yaw: 0, scale: 1 }); },
    (i) => { i.events[0].seq = 0; i.events[1].seq = 2; },
    (i) => { i.events[0].type = 'sparks'; },
    (i) => { i.events[0].entityId = 1; },
    (i) => { i.events[0].x = 1.25; },
    (i) => { i.events[0].seed = 2679; },
    (i) => { i.events.pop(); },
    (i) => { i.events = []; i.entities = []; },
  ];
  const digests = new Set([sha256(a)]);
  for (const [k, change] of changes.entries()) {
    const digest = sha256(encodeFrame(frameOf(edit(change))));
    assert.equal(digests.has(digest), false, `change ${k} must alter the bytes`);
    digests.add(digest);
  }
  assert.equal(digests.size, changes.length + 1);
});

test('F-09 only genuine snapshots are accepted by encodeFrame/frameChecksum (forgeries are refused)', () => {
  const frame = frameOf();
  const lookalike = JSON.parse(JSON.stringify(frame));
  const deepFreeze = (o) => { for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v); return Object.freeze(o); };
  for (const forged of [lookalike, deepFreeze(JSON.parse(JSON.stringify(frame))), baselineInput(), null, undefined, 5, 'x', Object.create(frame), new Proxy(frame, {})]) {
    assert.equal(isRenderFrame(forged), false);
    for (const fn of [encodeFrame, frameChecksum]) {
      assert.throws(() => fn(forged), (e) => e instanceof ContractError && e.code === ErrorCode.FRAME_NOT_SNAPSHOT);
    }
  }
  assert.equal(isRenderFrame(frame), true);
});

test('F-10 known-answer vectors pin the wire format (regression anchor)', () => {
  const bytes = encodeFrame(frameOf());
  // 36 header (4 magic + 4 version + 8 tick + 1 + 15 worldId + 4 count) + 3 x 49 entities + 4 count + 42 + 44 events
  assert.equal(bytes.length, 273);
  assert.equal(sha256(bytes), '3a05dcd336c0e9e4b78357f230ed69687178285b0352ae416f21106a8d89f734');
  assert.equal(frameChecksum(frameOf()), '4aeff44a');
  assert.equal(fnv1a32(new Uint8Array(0)), '811c9dc5');
  assert.equal(fnv1a32(new TextEncoder().encode('a')), 'e40c292c');
  assert.equal(fnv1a32(new TextEncoder().encode('foobar')), 'bf9cf968');
});

test('F-11 the encoding matches a layout written out by hand with Buffer primitives', () => {
  const frame = frameOf({
    version: 1, tick: 2 ** 32 + 5, worldId: 'w1',
    entities: [{ id: 7, kind: 'npc', x: 1.5, y: -2, z: 0.25, yaw: 3, scale: 2 }],
    events: [{ seq: 9, type: 'fx', entityId: 7, x: 1, y: 2, z: 3, seed: 4000000000 }],
  });
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const u8 = (n) => Buffer.from([n]);
  const f64 = (n) => { const b = Buffer.alloc(8); b.writeDoubleBE(n); return b; };
  const str = (t) => Buffer.concat([u8(t.length), Buffer.from(t, 'ascii')]);
  const expected = Buffer.concat([
    Buffer.from('ARF1', 'ascii'), u32(1), u32(1), u32(5), str('w1'),
    u32(1), u32(7), str('npc'), f64(1.5), f64(-2), f64(0.25), f64(3), f64(2),
    u32(1), u32(9), str('fx'), u32(7), f64(1), f64(2), f64(3), u32(4000000000),
  ]);
  assert.equal(Buffer.compare(Buffer.from(encodeFrame(frame)), expected), 0);
});
