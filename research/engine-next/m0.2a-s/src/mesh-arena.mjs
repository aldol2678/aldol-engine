// Shared vertex storage for the WebGL2 driver: every mesh lives in one vertex buffer, so meshes added
// while the game runs (cut fragments) can be drawn together instead of one buffer + one call each.
// Pure bookkeeping plus a CPU mirror of the buffer: no GL, no clock, no randomness (tested in Node).
//
// Vertex layout (28 bytes): position f32x3, normal f32x3, slot u32. The slot number travels in the
// vertices, so one draw call can cover many meshes and the shader still finds each mesh's own data
// (no gl_DrawID needed). Unused space is all zeros: a zeroed triangle has no area and draws nothing.
//
// The mirror is also what a restored context is refilled from.

export const VERTEX_FLOATS = 7;
export const VERTEX_BYTES = VERTEX_FLOATS * 4;
export const SOURCE_FLOATS = 6; // what a mesh is given as: [px, py, pz, nx, ny, nz] per vertex

export class MeshArena {
  #free = []; // [first, count] holes below #end, ascending, never adjacent
  #slots = []; // slot -> { slot, first, count } | null
  #freeSlots = [];
  #end = 0;
  #lo = 0;
  #hi = 0;

  constructor(vertices = 4096) {
    this.capacity = vertices;
    this.f32 = new Float32Array(vertices * VERTEX_FLOATS);
    this.u32 = new Uint32Array(this.f32.buffer);
  }

  /** Slots ever handed out (the size a table indexed by slot needs). */
  get slotCount() { return this.#slots.length; }

  /** Vertices up to the last one in use. */
  get end() { return this.#end; }

  get(slot) { return this.#slots[slot] ?? null; }

  #touch(first, count) {
    if (this.#lo === this.#hi) { this.#lo = first; this.#hi = first + count; return; }
    if (first < this.#lo) this.#lo = first;
    if (first + count > this.#hi) this.#hi = first + count;
  }

  /** Vertex range changed since the last call, as { first, count }, or null. */
  takeDirty() {
    if (this.#lo === this.#hi) return null;
    const r = { first: this.#lo, count: this.#hi - this.#lo };
    this.#lo = this.#hi = 0;
    return r;
  }

  #place(count) {
    for (let i = 0; i < this.#free.length; i++) {
      const hole = this.#free[i];
      if (hole[1] < count) continue;
      const first = hole[0];
      if (hole[1] === count) this.#free.splice(i, 1);
      else { hole[0] += count; hole[1] -= count; }
      return first;
    }
    const first = this.#end;
    if (first + count > this.capacity) {
      while (this.capacity < first + count) this.capacity *= 2;
      const f32 = new Float32Array(this.capacity * VERTEX_FLOATS);
      f32.set(this.f32.subarray(0, first * VERTEX_FLOATS));
      this.f32 = f32;
      this.u32 = new Uint32Array(f32.buffer);
    }
    this.#end = first + count;
    return first;
  }

  /** Copies a triangle list in. @param {Float32Array} data @returns {{slot:number,first:number,count:number}} */
  add(data) {
    const count = data.length / SOURCE_FLOATS;
    const first = this.#place(count);
    const slot = this.#freeSlots.length > 0 ? this.#freeSlots.pop() : this.#slots.length;
    const { f32, u32 } = this;
    for (let v = 0, s = 0, o = first * VERTEX_FLOATS; v < count; v++) {
      for (let k = 0; k < SOURCE_FLOATS; k++) f32[o++] = data[s++];
      u32[o++] = slot;
    }
    this.#touch(first, count);
    const rec = Object.freeze({ slot, first, count });
    this.#slots[slot] = rec;
    return rec;
  }

  /** Gives a mesh's space back and zeroes it, so a call that runs across the hole draws nothing there. */
  remove(slot) {
    const rec = this.#slots[slot];
    if (rec === undefined || rec === null) return false;
    const { first, count } = rec;
    this.#slots[slot] = null;
    this.#freeSlots.push(slot);
    this.f32.fill(0, first * VERTEX_FLOATS, (first + count) * VERTEX_FLOATS);
    this.#touch(first, count);
    let i = 0;
    while (i < this.#free.length && this.#free[i][0] < first) i++;
    this.#free.splice(i, 0, [first, count]);
    if (i + 1 < this.#free.length && first + count === this.#free[i + 1][0]) {
      this.#free[i][1] += this.#free[i + 1][1];
      this.#free.splice(i + 1, 1);
    }
    if (i > 0 && this.#free[i - 1][0] + this.#free[i - 1][1] === first) {
      this.#free[i - 1][1] += this.#free[i][1];
      this.#free.splice(i, 1);
    }
    const last = this.#free[this.#free.length - 1];
    if (last[0] + last[1] === this.#end) {
      this.#end = last[0];
      this.#free.pop();
    }
    return true;
  }
}

/**
 * Joins vertex ranges into fewer ranges WITHOUT changing the order they are drawn in: of two surfaces at the
 * same depth the one drawn first is seen (G-RC02). A range grows only by the mesh that comes next in the
 * list, lies after it in the buffer at most `maxGap` vertices away, and has no other mesh of `drawn` in
 * between. Whatever else lies in the gap must draw nothing (zeroed, or a mesh whose table entry has size 0).
 * @param {Array<{first:number,count:number}>} recs in drawing order @param {number} maxGap
 * @param {Array<{first:number}>} [drawn] every mesh whose table entry is not empty, `recs` among them
 * @returns {{firsts:Int32Array,counts:Int32Array,length:number}}
 */
export function joinRanges(recs, maxGap, drawn = recs) {
  const firsts = new Int32Array(recs.length);
  const counts = new Int32Array(recs.length);
  const starts = maxGap > 0 ? Float64Array.from(drawn, (r) => r.first).sort() : null;
  const nextStart = (from) => { // the first drawn mesh at or after `from`
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (starts[mid] < from) lo = mid + 1; else hi = mid; }
    return starts[lo];
  };
  let n = 0;
  for (const r of recs) {
    const end = n > 0 ? firsts[n - 1] + counts[n - 1] : 0;
    const gap = r.first - end;
    if (n > 0 && gap >= 0 && gap <= maxGap && (gap === 0 || nextStart(end) === r.first)) counts[n - 1] = r.first + r.count - firsts[n - 1];
    else { firsts[n] = r.first; counts[n] = r.count; n++; }
  }
  return { firsts, counts, length: n };
}
