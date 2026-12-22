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
    const d = Object.getOwnPropertyDescriptor(arr, i);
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

// ---- entities: same rules, same order, same error codes and messages as readRecord + token/uint32/
// finite, written out by hand because this loop runs for every entity of every frame. What is saved:
//   * error paths are only built when something is refused;
//   * no temporary record and no id Set (ids must ascend, so a duplicate is found by binary search);
//   * a value that is identical to the one accepted for the same entity in the previous accepted
//     frame is not range-checked again, and an entity with no changed value keeps its frozen object;
//   * an input entity that IS that frozen object (this module made it, nothing can change it) needs no
//     second look, only its place in the id order is checked.
// Everything else is read and checked every time: the input is mutable, so having seen the same object
// before proves nothing. Any difference from the plain validator is a bug (render-cost/tests).

let accepted = Object.freeze([]); // entities of the last accepted frame; only ever compared against

const entityPath = (i, key) => (key === undefined ? `frame.entities[${i}]` : `frame.entities[${i}].${key}`);

// Exactly the seven known keys, nothing hidden: getOwnPropertyNames sees non-enumerable names too.
function checkEntityKeys(obj, i) {
  const names = Object.getOwnPropertyNames(obj);
  const symbols = Object.getOwnPropertySymbols(obj).length;
  if (names.length + symbols > ENTITY_KEYS.length) bad('F_UNKNOWN_KEY', entityPath(i), 'unexpected extra keys');
  if (symbols !== 0) bad('F_UNKNOWN_KEY', entityPath(i), 'unexpected key');
  for (let k = 0; k < names.length; k++) {
    if (names[k] !== ENTITY_KEYS[k] && !ENTITY_KEYS.includes(names[k])) bad('F_UNKNOWN_KEY', entityPath(i), 'unexpected key');
  }
}

function badField(d, i, key) {
  if (d === undefined) bad('F_MISSING_KEY', entityPath(i, key), 'required key is missing');
  bad('F_ACCESSOR', entityPath(i, key), 'accessor properties are not allowed');
}

function hasEntity(entities, count, id) {
  let lo = 0;
  let hi = count - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const at = entities[mid].id;
    if (at === id) return true;
    if (at < id) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

function entityKind(v, i) {
  if (typeof v !== 'string' || v.length > FRAME_LIMITS.maxTokenLength || !TOKEN.test(v)) token(v, entityPath(i, 'kind'));
}

const inRange = (v, limit) => typeof v === 'number' && v >= -limit && v <= limit; // false for NaN and Infinity

function readEntities(raw) {
  const count = raw.length;
  const entities = new Array(count);
  const before = accepted;
  const describe = Object.getOwnPropertyDescriptor;
  const limit = FRAME_LIMITS.coordLimit;
  let cursor = 0; // walks `before` along with the ascending ids
  let prevId = 0;
  for (let i = 0; i < count; i++) {
    const obj = raw[i];
    const known = cursor < before.length ? before[cursor] : undefined;
    if (known !== undefined && obj === known && known.id > prevId) {
      entities[i] = known;
      prevId = known.id;
      cursor++;
      continue;
    }

    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) bad('F_TYPE', entityPath(i), 'expected a plain object');
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) bad('F_NOT_PLAIN', entityPath(i), 'object has a custom prototype');
    checkEntityKeys(obj, i);
    const dId = describe(obj, 'id');
    if (dId === undefined || !('value' in dId)) badField(dId, i, 'id');
    const dKind = describe(obj, 'kind');
    if (dKind === undefined || !('value' in dKind)) badField(dKind, i, 'kind');
    const dX = describe(obj, 'x');
    if (dX === undefined || !('value' in dX)) badField(dX, i, 'x');
    const dY = describe(obj, 'y');
    if (dY === undefined || !('value' in dY)) badField(dY, i, 'y');
    const dZ = describe(obj, 'z');
    if (dZ === undefined || !('value' in dZ)) badField(dZ, i, 'z');
    const dYaw = describe(obj, 'yaw');
    if (dYaw === undefined || !('value' in dYaw)) badField(dYaw, i, 'yaw');
    const dScale = describe(obj, 'scale');
    if (dScale === undefined || !('value' in dScale)) badField(dScale, i, 'scale');
    const id = dId.value;
    const kind = dKind.value;
    const x = dX.value;
    const y = dY.value;
    const z = dZ.value;
    const yaw = dYaw.value;
    const scale = dScale.value;

    if (typeof id !== 'number' || !Number.isInteger(id) || id < 1 || id > FRAME_LIMITS.maxId) uint32(id, entityPath(i, 'id'), 1);
    if (id <= prevId) {
      if (hasEntity(entities, i, id)) bad('F_DUP_ID', entityPath(i, 'id'), `duplicate entity id ${id}`);
      bad('F_ORDER', entityPath(i, 'id'), 'entities must be sorted by ascending id');
    }
    prevId = id;

    while (cursor < before.length && before[cursor].id < id) cursor++;
    const old = cursor < before.length && before[cursor].id === id ? before[cursor++] : undefined;
    if (old !== undefined && old.kind === kind && Object.is(old.x, x) && Object.is(old.y, y) && Object.is(old.z, z)
      && Object.is(old.yaw, yaw) && Object.is(old.scale, scale)) {
      entities[i] = old;
      continue;
    }

    if (!inRange(scale, FRAME_LIMITS.scaleMax)) finite(scale, entityPath(i, 'scale'), FRAME_LIMITS.scaleMax);
    if (!(scale > 0)) bad('F_RANGE', entityPath(i, 'scale'), 'scale must be > 0');
    if (old === undefined || old.kind !== kind) entityKind(kind, i);
    if (!inRange(x, limit)) finite(x, entityPath(i, 'x'), limit);
    if (!inRange(y, limit)) finite(y, entityPath(i, 'y'), limit);
    if (!inRange(z, limit)) finite(z, entityPath(i, 'z'), limit);
    if (!inRange(yaw, limit)) finite(yaw, entityPath(i, 'yaw'), limit);
    entities[i] = Object.freeze({ id, kind, x, y, z, yaw, scale });
  }
  return entities;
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
  const entities = readEntities(rawEntities);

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
    if (entityId !== 0 && !hasEntity(entities, entities.length, entityId)) bad('F_EVENT_REF', `${p}.entityId`, 'event references an entity that is not in this frame');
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
    accepted = frame.entities; // only a frame that passed as a whole is compared against later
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

const FNV_BASIS = 0x811c9dc5 | 0;
const FNV_PRIME = 0x01000193;
const FNV_PRIME_4 = Math.imul(Math.imul(FNV_PRIME, FNV_PRIME), Math.imul(FNV_PRIME, FNV_PRIME)); // four zero bytes in one step
const hex8 = (h) => (h >>> 0).toString(16).padStart(8, '0');

/** FNV-1a 32-bit over arbitrary bytes, as 8 lowercase hex digits. Integrity aid only, not cryptographic. */
export function fnv1a32(bytes) {
  let h = FNV_BASIS; // kept as int32: the unsigned form costs several times more in browsers
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], FNV_PRIME);
  return hex8(h);
}

const fields = new Float64Array(5); // the numbers of the record being hashed
const words = new Uint32Array(fields.buffer);
fields[0] = 1;
const HIGH = words[1] !== 0 ? 1 : 0; // word order of this machine
const LOW = 1 - HIGH;

function hashU32(h, w) {
  h = Math.imul(h ^ (w >>> 24), FNV_PRIME);
  h = Math.imul(h ^ ((w >>> 16) & 255), FNV_PRIME);
  h = Math.imul(h ^ ((w >>> 8) & 255), FNV_PRIME);
  return Math.imul(h ^ (w & 255), FNV_PRIME);
}

// The first `count` numbers of `fields`, big-endian. Written as one loop on purpose: it runs over
// every number of every frame, and split into small calls it takes twice as long in Chrome.
function hashFields(h, count) {
  for (let i = 0; i < count; i++) {
    const hi = words[2 * i + HIGH];
    const lo = words[2 * i + LOW];
    h = Math.imul(h ^ (hi >>> 24), FNV_PRIME);
    h = Math.imul(h ^ ((hi >>> 16) & 255), FNV_PRIME);
    h = Math.imul(h ^ ((hi >>> 8) & 255), FNV_PRIME);
    h = Math.imul(h ^ (hi & 255), FNV_PRIME);
    if (lo === 0) {
      h = Math.imul(h, FNV_PRIME_4);
    } else {
      h = Math.imul(h ^ (lo >>> 24), FNV_PRIME);
      h = Math.imul(h ^ ((lo >>> 16) & 255), FNV_PRIME);
      h = Math.imul(h ^ ((lo >>> 8) & 255), FNV_PRIME);
      h = Math.imul(h ^ (lo & 255), FNV_PRIME);
    }
  }
  return h;
}

function hashToken(h, s) {
  h = Math.imul(h ^ s.length, FNV_PRIME);
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), FNV_PRIME);
  return h;
}

/** fnv1a32(encodeFrame(frame)), folded field by field without building the bytes. */
export function frameChecksum(frame) {
  assertFrame(frame);
  let h = hashU32(FNV_BASIS, 0x41524631); // "ARF1"
  h = hashU32(h, frame.version);
  h = hashU32(h, Math.floor(frame.tick / 0x100000000));
  h = hashU32(h, frame.tick % 0x100000000);
  h = hashToken(h, frame.worldId);
  const { entities, events } = frame;
  h = hashU32(h, entities.length);
  for (let i = 0; i < entities.length; i++) {
    const e = entities[i];
    h = hashToken(hashU32(h, e.id), e.kind);
    fields[0] = e.x;
    fields[1] = e.y;
    fields[2] = e.z;
    fields[3] = e.yaw;
    fields[4] = e.scale;
    h = hashFields(h, 5);
  }
  h = hashU32(h, events.length);
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    h = hashU32(hashToken(hashU32(h, e.seq), e.type), e.entityId);
    fields[0] = e.x;
    fields[1] = e.y;
    fields[2] = e.z;
    h = hashU32(hashFields(h, 3), e.seed);
  }
  return hex8(h);
}
