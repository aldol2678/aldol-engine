// Test-side helpers and deliberately broken drivers (fixtures only, never part of src/).
import { createHash } from 'node:crypto';
import { serialize } from 'node:v8';
import { RendererBackend, createRenderFrame, KNOWN_FEATURES, Support, Evidence } from '../../src/index.mjs';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Byte image of an arbitrary plain value, independent of the lab's own encoder. */
export const rawBytes = (value) => Buffer.from(serialize(value));

export const CONFIG = Object.freeze({ width: 640, height: 360, dpr: 1 });
export const MOCK_CONFIG = Object.freeze({ ...CONFIG, acceptEvidence: Object.freeze(['mock']) });

export function baselineInput() {
  return {
    version: 1,
    tick: 42,
    worldId: 'synthetic-world',
    entities: [
      { id: 1, kind: 'unit', x: 0, y: 0, z: 0, yaw: 0, scale: 1 },
      { id: 2, kind: 'tree', x: 1.5, y: 0, z: -2.25, yaw: 0.5, scale: 2 },
      { id: 7, kind: 'unit', x: -3, y: 4, z: 5, yaw: -1, scale: 0.5 },
    ],
    events: [
      { seq: 0, type: 'spark', entityId: 2, x: 1.5, y: 0, z: -2.25, seed: 2678 },
      { seq: 1, type: 'despawn', entityId: 0, x: 9, y: 9, z: 9, seed: 0 },
    ],
  };
}

export function frameOf(input = baselineInput()) {
  const r = createRenderFrame(input);
  if (!r.ok) throw new Error(`fixture frame rejected: ${r.error.reason}`);
  return r.value;
}

export function frameWith(entityCount, eventCount = 0, kinds = ['unit']) {
  const entities = [];
  for (let i = 1; i <= entityCount; i++) entities.push({ id: i, kind: kinds[i % kinds.length], x: i, y: 0, z: -i, yaw: 0, scale: 1 });
  const events = [];
  for (let i = 0; i < eventCount; i++) events.push({ seq: i, type: 'spark', entityId: 0, x: 0, y: 0, z: 0, seed: i });
  return frameOf({ version: 1, tick: 1, worldId: 'w', entities, events });
}

const allFeatures = (value) => Object.fromEntries(KNOWN_FEATURES.map((f) => [f, value]));

/** Minimal well-behaved driver with overridable parts, for building broken variants. */
export function stubDriver(overrides = {}) {
  return {
    kind: 'stub',
    baseFeatures: [],
    probe: () => ({ evidence: Evidence.NONE, features: allFeatures(Support.UNSUPPORTED) }),
    open() {},
    resize() {},
    draw: () => ({}),
    close() {},
    ...overrides,
  };
}

export const backendOf = (overrides) => new RendererBackend(stubDriver(overrides));

/** Driver that allocates in open() and never frees: the leak detector must notice it. */
export function leakyDriver() {
  return stubDriver({
    kind: 'leaky',
    open(ctx) {
      ctx.alloc('leak', 100);
      ctx.alloc('leak', 200);
    },
  });
}

export { allFeatures };

/** Asserts (by throwing) that a value is plain immutable data all the way down. */
export function assertDeepFrozenData(value, path = 'value') {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function' || typeof value === 'symbol') throw new Error(`${path} is a ${typeof value}`);
    return;
  }
  if (!Object.isFrozen(value)) throw new Error(`${path} is not frozen`);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) throw new Error(`${path} is not plain data`);
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === 'length') continue;
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!('value' in d)) throw new Error(`${path}.${String(key)} is an accessor`);
    assertDeepFrozenData(d.value, `${path}.${String(key)}`);
  }
}

/** Shape check for every contract Result. */
export function isResult(r) {
  if (r === null || typeof r !== 'object' || !Object.isFrozen(r)) return false;
  if (r.ok === true) return 'value' in r;
  return r.ok === false && typeof r.error?.code === 'string' && typeof r.error.reason === 'string' && typeof r.error.message === 'string';
}

/** Small deterministic generator for scripted soak tests (test side only). */
export function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s;
  };
}
