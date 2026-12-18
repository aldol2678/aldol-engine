// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — deterministic open-addressing hash map keyed by an undirected edge.
// Keys are exact doubles lo * 2^26 + hi (lo < hi < 2^26). Values are int32. No iteration-order dependence:
// callers never iterate the table; they only look up keys they already hold in a deterministic order.
import { EDGE_KEY_SHIFT } from './limits.mjs';
import { ErrorCode, fail } from './errors.mjs';

export const nextPow2 = (n) => {
  let p = 1;
  while (p < n) p *= 2;
  return p;
};

export const edgeKey = (a, b) => (a < b ? a * EDGE_KEY_SHIFT + b : b * EDGE_KEY_SHIFT + a);

const hash2 = (lo, hi) => {
  let h = Math.imul(lo, 0x9e3779b1) ^ Math.imul(hi, 0x85ebca6b);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  return h >>> 0;
};

export class EdgeMap {
  constructor(expectedEntries) {
    this.capacity = Math.max(16, nextPow2(Math.ceil(expectedEntries / 0.6) + 1));
    this.mask = this.capacity - 1;
    this.keys = new Float64Array(this.capacity).fill(-1);
    this.vals = new Int32Array(this.capacity);
    this.size = 0;
  }

  clear() {
    this.keys.fill(-1);
    this.size = 0;
  }

  // Returns the slot of the key, or (-1 - slot) of the empty slot where it would be inserted.
  find(a, b) {
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    const key = lo * EDGE_KEY_SHIFT + hi;
    const keys = this.keys;
    const mask = this.mask;
    let i = hash2(lo, hi) & mask;
    for (;;) {
      const k = keys[i];
      if (k === key) return i;
      if (k === -1) return -1 - i;
      i = (i + 1) & mask;
    }
  }

  // Inserts at an empty slot returned (encoded) by find(). Grows when the load factor passes 0.7.
  insertAt(encodedSlot, a, b, value) {
    if (this.size + 1 > this.capacity * 0.7) {
      this.#grow();
      encodedSlot = this.find(a, b);
      if (encodedSlot >= 0) fail(ErrorCode.INTERNAL, 'EDGEMAP_DUP', 'insertAt called for an existing key');
    }
    const slot = -1 - encodedSlot;
    this.keys[slot] = edgeKey(a, b);
    this.vals[slot] = value;
    this.size++;
    return slot;
  }

  #grow() {
    const oldKeys = this.keys;
    const oldVals = this.vals;
    this.capacity *= 2;
    this.mask = this.capacity - 1;
    this.keys = new Float64Array(this.capacity).fill(-1);
    this.vals = new Int32Array(this.capacity);
    const mask = this.mask;
    for (let i = 0; i < oldKeys.length; i++) {
      const key = oldKeys[i];
      if (key === -1) continue;
      const lo = Math.floor(key / EDGE_KEY_SHIFT);
      const hi = key - lo * EDGE_KEY_SHIFT;
      let j = hash2(lo, hi) & mask;
      while (this.keys[j] !== -1) j = (j + 1) & mask;
      this.keys[j] = key;
      this.vals[j] = oldVals[i];
    }
  }
}
