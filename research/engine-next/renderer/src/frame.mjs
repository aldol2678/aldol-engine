// ALDOL ENGINE NEXT M0.1 — RenderFrame v1: versioned, validated, deep-frozen snapshot.
// The renderer side only ever sees a detached copy. It owns no game state, save data, RNG or tick.
// No clock, no randomness, no I/O in this module (runtime-neutral ESM, no node: imports).

import { ContractError, ErrorCode, ok, fail, describeThrown } from './errors.mjs';

export const FRAME_VERSION = 1;

export const FRAME_LIMITS = Object.freeze({
  maxEntities: 4096,
  maxEvents: 1024,
  maxTokenLength: 64,
  coordLimit: 1e9, // |x|,|y|,|z|,|yaw| must be <= coordLimit
  scaleMax: 1e6, // 0 < scale <= scaleMax
  maxId: 0xffffffff, // entity ids and event seq are uint32; entity id 0 is reserved for "none"
});

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const FRAME_KEYS = Object.freeze(['version', 'tick', 'worldId', 'entities', 'events']);
const ENTITY_KEYS = Object.freeze(['id', 'kind', 'x', 'y', 'z', 'yaw', 'scale']);
const EVENT_KEYS = Object.freeze(['seq', 'type', 'entityId', 'x', 'y', 'z', 'seed']);

const brand = new WeakSet();

function bad(reason, path, message) {
  throw new ContractError(ErrorCode.BAD_FRAME, reason, `${reason} at ${path}: ${message}`);
}

// Reads own data properties exactly once each through descriptors: accessors are never invoked,
// unknown and missing keys are rejected, only plain objects are accepted.
function readRecord(obj, path, keys) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) bad('F_TYPE', path, 'expected a plain object');
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) bad('F_NOT_PLAIN', path, 'object has a custom prototype');
  const own = Reflect.ownKeys(obj);
  if (own.length > keys.length) bad('F_UNKNOWN_KEY', path, 'unexpected extra keys');
  for (const k of own) {
    if (typeof k !== 'string' || !keys.includes(k)) bad('F_UNKNOWN_KEY', path, 'unexpected key');
  }
  const out = {};
  for (const k of keys) {
    const d = Object.getOwnPropertyDescriptor(obj, k);
    if (d === undefined) bad('F_MISSING_KEY', `${path}.${k}`, 'required key is missing');
    if (!('value' in d)) bad('F_ACCESSOR', `${path}.${k}`, 'accessor properties are not allowed');
    out[k] = d.value;
  }
  return out;
}

// Length is checked before any element is touched, so oversized or sparse giant arrays are cheap to reject.
function readArray(arr, path, max) {
  if (!Array.isArray(arr)) bad('F_TYPE', path, 'expected an array');
  if (Object.getPrototypeOf(arr) !== Array.prototype) bad('F_NOT_PLAIN', path, 'array has a custom prototype');
  const lenDesc = Object.getOwnPropertyDescriptor(arr, 'length');
  const len = lenDesc && 'value' in lenDesc ? lenDesc.value : undefined;
  if (!Number.isSafeInteger(len) || len < 0) bad('F_HOSTILE', path, 'array length is not readable');
  if (len > max) bad('F_SIZE', path, `length ${len} exceeds limit ${max}`);
  const out = new Array(len);
  for (let i = 0; i < len; i++) {
    const d = Object.getOwnPropertyDescriptor(arr, String(i));
    if (d === undefined) bad('F_SPARSE', `${path}[${i}]`, 'array hole');
    if (!('value' in d)) bad('F_ACCESSOR', `${path}[${i}]`, 'accessor elements are not allowed');
    out[i] = d.value;
  }
  if (Reflect.ownKeys(arr).length !== len + 1) bad('F_UNKNOWN_KEY', path, 'array carries extra properties');
  return out;
}

function token(v, path) {
  if (typeof v !== 'string') bad('F_TYPE', path, 'expected a string token');
  if (v.length > FRAME_LIMITS.maxTokenLength) bad('F_SIZE', path, 'token too long');
  if (!TOKEN.test(v)) bad('F_TOKEN', path, 'token must match [A-Za-z0-9][A-Za-z0-9._:-]{0,63}');
  return v;
}

function uint32(v, path, min) {
  if (typeof v !== 'number') bad('F_TYPE', path, 'expected a number');
  if (!Number.isInteger(v)) bad('F_NOT_INTEGER', path, 'expected an integer');
  if (v < min || v > FRAME_LIMITS.maxId) bad('F_RANGE', path, `expected ${min}..${FRAME_LIMITS.maxId}`);
  return v;
}

function finite(v, path, limit) {
  if (typeof v !== 'number') bad('F_TYPE', path, 'expected a number');
  if (!Number.isFinite(v)) bad('F_NONFINITE', path, 'NaN and Infinity are not allowed');
  if (Math.abs(v) > limit) bad('F_RANGE', path, `magnitude exceeds ${limit}`);
  return v;
}

function validateAndCopy(input) {
  const f = readRecord(input, 'frame', FRAME_KEYS);

  if (typeof f.version !== 'number' || !Number.isInteger(f.version)) bad('F_VERSION', 'frame.version', 'version must be an integer');
  if (f.version !== FRAME_VERSION) bad('F_VERSION', 'frame.version', `unsupported version (supported: ${FRAME_VERSION})`);

  if (typeof f.tick !== 'number') bad('F_TYPE', 'frame.tick', 'expected a number');
  if (!Number.isSafeInteger(f.tick)) bad('F_NOT_INTEGER', 'frame.tick', 'tick must be a safe integer');
  if (f.tick < 0) bad('F_RANGE', 'frame.tick', 'tick must be >= 0');

  const worldId = token(f.worldId, 'frame.worldId');

  const rawEntities = readArray(f.entities, 'frame.entities', FRAME_LIMITS.maxEntities);
  const entities = new Array(rawEntities.length);
  const seenIds = new Set();
  let prevId = 0;
  for (let i = 0; i < rawEntities.length; i++) {
    const p = `frame.entities[${i}]`;
    const e = readRecord(rawEntities[i], p, ENTITY_KEYS);
    const id = uint32(e.id, `${p}.id`, 1);
    if (seenIds.has(id)) bad('F_DUP_ID', `${p}.id`, `duplicate entity id ${id}`);
    if (id < prevId) bad('F_ORDER', `${p}.id`, 'entities must be sorted by ascending id');
    seenIds.add(id);
    prevId = id;
    const scale = finite(e.scale, `${p}.scale`, FRAME_LIMITS.scaleMax);
    if (!(scale > 0)) bad('F_RANGE', `${p}.scale`, 'scale must be > 0');
    entities[i] = Object.freeze({
      id,
      kind: token(e.kind, `${p}.kind`),
      x: finite(e.x, `${p}.x`, FRAME_LIMITS.coordLimit),
      y: finite(e.y, `${p}.y`, FRAME_LIMITS.coordLimit),
      z: finite(e.z, `${p}.z`, FRAME_LIMITS.coordLimit),
      yaw: finite(e.yaw, `${p}.yaw`, FRAME_LIMITS.coordLimit),
      scale,
    });
  }

  const rawEvents = readArray(f.events, 'frame.events', FRAME_LIMITS.maxEvents);
  const events = new Array(rawEvents.length);
  const seenSeq = new Set();
  let prevSeq = -1;
  for (let i = 0; i < rawEvents.length; i++) {
    const p = `frame.events[${i}]`;
    const e = readRecord(rawEvents[i], p, EVENT_KEYS);
    const seq = uint32(e.seq, `${p}.seq`, 0);
    if (seenSeq.has(seq)) bad('F_DUP_ID', `${p}.seq`, `duplicate event seq ${seq}`);
    if (seq < prevSeq) bad('F_ORDER', `${p}.seq`, 'events must be sorted by ascending seq');
    seenSeq.add(seq);
    prevSeq = seq;
    const entityId = uint32(e.entityId, `${p}.entityId`, 0);
    if (entityId !== 0 && !seenIds.has(entityId)) bad('F_EVENT_REF', `${p}.entityId`, 'event references an entity that is not in this frame');
    events[i] = Object.freeze({
      seq,
      type: token(e.type, `${p}.type`),
      entityId,
      x: finite(e.x, `${p}.x`, FRAME_LIMITS.coordLimit),
      y: finite(e.y, `${p}.y`, FRAME_LIMITS.coordLimit),
      z: finite(e.z, `${p}.z`, FRAME_LIMITS.coordLimit),
      seed: uint32(e.seed, `${p}.seed`, 0),
    });
  }

  return Object.freeze({
    version: FRAME_VERSION,
    tick: f.tick,
    worldId,
    entities: Object.freeze(entities),
    events: Object.freeze(events),
  });
}

/**
 * Validates untrusted input and returns a detached, deep-frozen RenderFrame snapshot.
 * Never throws and never mutates or retains `input`.
 * @returns {{ok:true,value:object}|{ok:false,error:{code:string,reason:string,message:string}}}
 */
export function createRenderFrame(input) {
  try {
    const frame = validateAndCopy(input);
    brand.add(frame);
    return ok(frame);
  } catch (e) {
    if (e instanceof ContractError) return fail(e.code, e.reason, e.message);
    // A hostile input (throwing Proxy trap, revoked Proxy, ...) lands here.
    return fail(ErrorCode.BAD_FRAME, 'F_HOSTILE', `input could not be read safely: ${describeThrown(e)}`);
  }
}

/** True only for objects produced by createRenderFrame in this module instance. Cannot be forged. */
export function isRenderFrame(value) {
  return typeof value === 'object' && value !== null && brand.has(value);
}

function assertFrame(frame) {
  if (!isRenderFrame(frame)) {
    throw new ContractError(ErrorCode.FRAME_NOT_SNAPSHOT, 'NOT_A_SNAPSHOT', 'value was not produced by createRenderFrame');
  }
}

const ASCII = (s, view, offset) => {
  for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  return offset + s.length;
};

/**
 * Canonical big-endian byte encoding of a snapshot ("ARF1"). Deterministic: same frame -> same bytes.
 * Returns a fresh Uint8Array on every call. Throws ContractError(E_FRAME_NOT_SNAPSHOT) for non-snapshots.
 */
export function encodeFrame(frame) {
  assertFrame(frame);
  let size = 4 + 4 + 8 + 1 + frame.worldId.length + 4 + 4;
  for (const e of frame.entities) size += 4 + 1 + e.kind.length + 8 * 5;
  for (const e of frame.events) size += 4 + 1 + e.type.length + 4 + 8 * 3 + 4;
  const bytes = new Uint8Array(size);
  const v = new DataView(bytes.buffer);
  let o = ASCII('ARF1', v, 0);
  v.setUint32(o, frame.version); o += 4;
  v.setUint32(o, Math.floor(frame.tick / 0x100000000)); o += 4;
  v.setUint32(o, frame.tick % 0x100000000); o += 4;
  v.setUint8(o, frame.worldId.length); o += 1;
  o = ASCII(frame.worldId, v, o);
  v.setUint32(o, frame.entities.length); o += 4;
  for (const e of frame.entities) {
    v.setUint32(o, e.id); o += 4;
    v.setUint8(o, e.kind.length); o += 1;
    o = ASCII(e.kind, v, o);
    v.setFloat64(o, e.x); o += 8;
    v.setFloat64(o, e.y); o += 8;
    v.setFloat64(o, e.z); o += 8;
    v.setFloat64(o, e.yaw); o += 8;
    v.setFloat64(o, e.scale); o += 8;
  }
  v.setUint32(o, frame.events.length); o += 4;
  for (const e of frame.events) {
    v.setUint32(o, e.seq); o += 4;
    v.setUint8(o, e.type.length); o += 1;
    o = ASCII(e.type, v, o);
    v.setUint32(o, e.entityId); o += 4;
    v.setFloat64(o, e.x); o += 8;
    v.setFloat64(o, e.y); o += 8;
    v.setFloat64(o, e.z); o += 8;
    v.setUint32(o, e.seed); o += 4;
  }
  return bytes;
}

/** FNV-1a 32-bit over arbitrary bytes, as 8 lowercase hex digits. Integrity aid only, not cryptographic. */
export function fnv1a32(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function frameChecksum(frame) {
  return fnv1a32(encodeFrame(frame));
}
