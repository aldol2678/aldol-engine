// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — error codes.
// Research lab code (Gate A, NON-CANONICAL). Pure ESM: no node: imports, no clock, no randomness.

export const ErrorCode = Object.freeze({
  BAD_ARGUMENT: 'E_BAD_ARGUMENT', // options / parameters of the wrong shape or range
  BAD_MESH: 'E_BAD_MESH', // indexed triangle mesh rejected by validation
  LIMIT_EXCEEDED: 'E_LIMIT_EXCEEDED', // size caps
  BAD_HIERARCHY: 'E_BAD_HIERARCHY', // cluster LOD hierarchy rejected by the structural verifier / decoder
  BAD_PAGE: 'E_BAD_PAGE', // streaming page bytes rejected
  BAD_CAMERA: 'E_BAD_CAMERA', // camera / view / instance transform rejected
  BAD_REQUEST: 'E_BAD_REQUEST', // streaming cache request rejected
  INTERNAL: 'E_INTERNAL', // an internal invariant failed: a bug in this lab, never an input problem
});

export class GeoError extends Error {
  constructor(code, reason, message) {
    super(`${code}:${reason}${message ? ` — ${message}` : ''}`);
    this.name = 'GeoError';
    this.code = code;
    this.reason = reason;
  }
}

export const fail = (code, reason, message) => {
  throw new GeoError(code, reason, message);
};

export const ok = (value) => Object.freeze({ ok: true, value });
export const err = (code, reason, message) =>
  Object.freeze({ ok: false, error: Object.freeze({ code, reason, message: message ?? '' }) });

// Runs fn and turns a GeoError into a frozen Result. Anything else is a bug and is re-thrown.
export function toResult(fn) {
  try {
    return ok(fn());
  } catch (e) {
    if (e instanceof GeoError) return err(e.code, e.reason, e.message);
    throw e;
  }
}

// ---- small shared argument helpers ---------------------------------------------------------------
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// Reads a plain options object: own data properties only, known keys only. Returns a fresh null-proto copy.
export function readOptions(value, known, what = 'options') {
  if (value === undefined) return Object.create(null);
  if (value === null || typeof value !== 'object') fail(ErrorCode.BAD_ARGUMENT, 'A_TYPE', `${what} must be a plain object`);
  let proto;
  let keys;
  try {
    proto = Object.getPrototypeOf(value);
    keys = Reflect.ownKeys(value);
  } catch {
    fail(ErrorCode.BAD_ARGUMENT, 'A_HOSTILE', `${what} could not be inspected`);
  }
  if (proto !== Object.prototype && proto !== null) fail(ErrorCode.BAD_ARGUMENT, 'A_NOT_PLAIN', `${what} must be a plain object`);
  const out = Object.create(null);
  for (const k of keys) {
    if (typeof k !== 'string' || !known.includes(k)) fail(ErrorCode.BAD_ARGUMENT, 'A_UNKNOWN_KEY', `${what}: unknown key ${String(k)}`);
    let d;
    try {
      d = Object.getOwnPropertyDescriptor(value, k);
    } catch {
      fail(ErrorCode.BAD_ARGUMENT, 'A_HOSTILE', `${what}.${k} could not be inspected`);
    }
    if (!d || !hasOwn(d, 'value')) fail(ErrorCode.BAD_ARGUMENT, 'A_ACCESSOR', `${what}.${k} must be a data property`);
    out[k] = d.value;
  }
  return out;
}

// Length of a real array, or -1. Reads the own `length` data property; no getter of the caller's runs.
// (A Proxy can still run its traps here and below: that cannot be prevented from the inside.)
export function listLength(value) {
  try {
    if (!Array.isArray(value)) return -1;
    const d = Object.getOwnPropertyDescriptor(value, 'length');
    return d !== undefined && hasOwn(d, 'value') && Number.isInteger(d.value) && d.value >= 0 ? d.value : -1;
  } catch {
    return -1;
  }
}

// A fresh plain copy of an array of `length` elements, read as own data properties only (a hole reads as
// undefined). Returns null when an element is an accessor or the array cannot be inspected.
export function readList(value, length) {
  try {
    if (listLength(value) !== length) return null;
    const out = new Array(length);
    for (let i = 0; i < length; i++) {
      const d = Object.getOwnPropertyDescriptor(value, i);
      if (d === undefined) out[i] = undefined;
      else if (hasOwn(d, 'value')) out[i] = d.value;
      else return null;
    }
    return out;
  } catch {
    return null;
  }
}

// An own data property of an object (undefined when absent). `onAccessor` is called for a getter/setter.
export function ownData(object, key, onAccessor) {
  const d = Object.getOwnPropertyDescriptor(object, key);
  if (d === undefined) return undefined;
  if (!hasOwn(d, 'value')) return onAccessor(key);
  return d.value;
}

export function intOption(o, key, def, min, max) {
  const v = o[key] === undefined ? def : o[key];
  if (typeof v !== 'number' || !Number.isInteger(v)) fail(ErrorCode.BAD_ARGUMENT, 'A_NOT_INTEGER', `${key} must be an integer`);
  if (v < min || v > max) fail(ErrorCode.BAD_ARGUMENT, 'A_RANGE', `${key} must be in [${min}, ${max}]`);
  return v;
}

export function numOption(o, key, def, min, max) {
  const v = o[key] === undefined ? def : o[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(ErrorCode.BAD_ARGUMENT, 'A_NONFINITE', `${key} must be a finite number`);
  if (v < min || v > max) fail(ErrorCode.BAD_ARGUMENT, 'A_RANGE', `${key} must be in [${min}, ${max}]`);
  return v;
}

export function boolOption(o, key, def) {
  const v = o[key] === undefined ? def : o[key];
  if (typeof v !== 'boolean') fail(ErrorCode.BAD_ARGUMENT, 'A_TYPE', `${key} must be a boolean`);
  return v;
}

// ---- genuine typed-array checks (no own-property or subclass tricks, no shared memory) -------------
const TA_PROTO = Object.getPrototypeOf(Uint8Array.prototype);
const taTag = Object.getOwnPropertyDescriptor(TA_PROTO, Symbol.toStringTag).get;
const taLength = Object.getOwnPropertyDescriptor(TA_PROTO, 'length').get;
const taBuffer = Object.getOwnPropertyDescriptor(TA_PROTO, 'buffer').get;
const taByteOffset = Object.getOwnPropertyDescriptor(TA_PROTO, 'byteOffset').get;
const abByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;
const abResizable = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'resizable')?.get;
const abDetached = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;

// Length of a genuine typed array of any element type, read with the intrinsic getter (a subclass that
// overrides `length` is not asked), or -1 for anything else.
export function typedArrayLength(value) {
  if (value === null || typeof value !== 'object') return -1;
  try {
    return taTag.call(value) === undefined ? -1 : taLength.call(value);
  } catch {
    return -1;
  }
}

// Returns a clean view (exact prototype, no own properties) over the same memory, or throws via `bad`.
// Rejects: non typed arrays, proxies, other element types, SharedArrayBuffer, resizable and detached buffers.
export function cleanTypedArray(value, Ctor, bad) {
  if (value === null || typeof value !== 'object') bad('TYPE');
  let tag;
  try {
    tag = taTag.call(value);
  } catch {
    bad('TYPE');
  }
  if (tag !== Ctor.name) bad('TYPE');
  const buffer = taBuffer.call(value);
  let byteLength;
  try {
    byteLength = abByteLength.call(buffer); // throws for SharedArrayBuffer
  } catch {
    bad('SHARED');
  }
  if (abResizable && abResizable.call(buffer)) bad('RESIZABLE');
  const length = taLength.call(value);
  const byteOffset = taByteOffset.call(value);
  if (abDetached && abDetached.call(buffer)) bad('DETACHED');
  if (byteOffset + length * Ctor.BYTES_PER_ELEMENT > byteLength) bad('DETACHED');
  let view;
  try {
    view = new Ctor(buffer, byteOffset, length); // a detached buffer throws here on engines without `detached`
  } catch {
    bad('DETACHED');
  }
  return view;
}
