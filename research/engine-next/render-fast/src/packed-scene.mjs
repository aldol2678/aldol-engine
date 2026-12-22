// 시제품: 장면의 모든 조각을 한 정점 버퍼에 '크기와 색까지 구워서' 담는다. 움직임은 자세 표만 바꾼다.
// 정점 32바이트: 위치 f32×3, 법선 f32×3, 색 u8×4, 조각 번호 u32. 원시 WebGL판(E)과 three.js판(C3)이 함께 쓴다.
import { partsOf, groundMesh, GROUND_COLOR, PATH_COLOR } from '../../render-cost/lab/src/scene.mjs';
import { PoseTable } from './pose-stream.mjs';
export const WORDS = 8, PIECES = 800;

const BOX = (() => { // 면마다 법선, 바깥에서 볼 때 반시계
  const out = [];
  for (let axis = 0; axis < 3; axis++) for (const s of [1, -1]) {
    const u = (axis + 1) % 3, v = (axis + 2) % 3, at = (a, b) => { const p = [0, 0, 0]; p[axis] = s / 2; p[u] = a / 2; p[v] = b / 2; return p; }, n = [0, 0, 0]; n[axis] = s;
    const q = [at(-1, -1), at(1, -1), at(1, 1), at(-1, 1)];
    for (const k of s > 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2]) out.push(...q[k], ...n);
  }
  return Float32Array.from(out);
})();

export class PackedScene {
  /** trace: 비교 장면 기록 */
  constructor(trace, wholeUploads) {
    this.trace = trace;
    this.poses = new PoseTable(PIECES + 1 + trace.road.length, wholeUploads);
    this.#room(1 << 14);
    const still = (id, data, size, color, pos, quat) => { this.poses.put(id, [...pos, ...quat], 0); this.#write(this.end, id, data, size, color); this.end += data.length / 6; };
    this.end = 0;
    still(PIECES, groundMesh(), null, GROUND_COLOR, [0, 0, 0], [0, 0, 0, 1]);
    trace.road.forEach((r, i) => still(PIECES + 1 + i, BOX, r.box, PATH_COLOR, r.pos, r.quat));
    this.still = this.end; // [0, still) = 땅과 길, [still, end) = 조각
    this.at = [];
  }
  #room(vertices) {
    if (this.f32 && this.f32.length >= vertices * WORDS) return;
    const old = this.u32, size = Math.max(vertices, this.f32 ? this.f32.length / WORDS * 2 : 0) * WORDS;
    this.f32 = new Float32Array(size); this.u32 = new Uint32Array(this.f32.buffer);
    if (old) this.u32.set(old);
    this.grown = true; this.lo = Infinity; this.hi = 0;
  }
  #dirty(a, b) { if (a < this.lo) this.lo = a; if (b > this.hi) this.hi = b; }
  #write(first, id, data, size, color) {
    const n = data.length / 6; this.#room(first + n);
    const f = this.f32, u = this.u32, rgba = (color >> 16 & 255) | (color & 0xff00) | (color & 255) << 16 | 0xff000000;
    for (let i = 0, s = 0, o = first * WORDS; i < n; i++, s += 6, o += WORDS) {
      if (size) { f[o] = Math.fround(size[0]) * data[s]; f[o + 1] = Math.fround(size[1]) * data[s + 1]; f[o + 2] = Math.fround(size[2]) * data[s + 2]; }
      else { f[o] = data[s]; f[o + 1] = data[s + 1]; f[o + 2] = data[s + 2]; }
      f[o + 3] = data[s + 3]; f[o + 4] = data[s + 4]; f[o + 5] = data[s + 5];
      u[o + 6] = rgba; u[o + 7] = id;
    }
    this.#dirty(first, first + n);
  }
  reset(sim) { this.end = this.still; this.at = []; sim.views.forEach((v, i) => { this.set(sim, i); this.poses.put(i, sim.pose, i * 7); }); }
  /** 조각의 모양이나 색이 바뀌었을 때만. 자리가 모자라면 끝에 새로 담고 옛 자리는 넓이 0으로 비운다 */
  set(sim, i) {
    const v = sim.views[i], m = this.trace.meshes[v.mesh], col = v.mats.map((k) => this.trace.mats[k].color);
    const parts = m.box ? [BOX] : partsOf(m), n = parts.reduce((a, d) => a + d.length / 6, 0);
    let slot = this.at[i];
    if (slot && slot.n < n) { this.u32.fill(0, slot.first * WORDS, (slot.first + slot.n) * WORDS); this.#dirty(slot.first, slot.first + slot.n); slot = null; }
    if (!slot) { slot = this.at[i] = { first: this.end, n }; this.end += n; }
    let first = slot.first;
    parts.forEach((d, k) => { this.#write(first, i, d, m.box, col[k] ?? col[0]); first += d.length / 6; });
    if (n < slot.n) { this.u32.fill(0, first * WORDS, (slot.first + slot.n) * WORDS); this.#dirty(first, slot.first + slot.n); }
  }
  /** 그리기 전에: 새로 놓인 조각과 모양이 바뀐 조각을 반영한다. 움직인 조각은 이미 poses.read가 받았다 */
  sync(sim) {
    for (const i of sim.placed) this.poses.put(i, sim.pose, i * 7);
    for (const i of sim.viewChanged) this.set(sim, i);
  }
  /** 올릴 정점 범위 [시작, 끝) 또는 null */
  takeVertices() { if (this.lo >= this.hi) return null; const r = [this.lo, this.hi]; this.lo = Infinity; this.hi = 0; return r; }
  sameInput(sim) {
    let bad = 0; const d = this.poses.data, P = sim.pose;
    sim.views.forEach((v, i) => { for (let k = 0; k < 7; k++) if (d[i * 8 + (k < 3 ? k : k + 1)] !== Math.fround(P[i * 7 + k])) { bad++; break; } });
    return bad;
  }
}
