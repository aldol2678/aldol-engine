// render-cost/lab/src/sim.mjs에서 가져와 '자세를 읽어 오는 시간(readMs)'을 따로 재게 고쳤다.
//   보통 방식: 게임과 같은 창구(eachChanged)로 조각마다 pose에 옮긴다.
//   readers에 든 렌더러: Rust가 낸 목록을 그 렌더러가 메모리에서 바로 읽는다. 이때 pose 사본은 검사용으로만, 재는 시간 밖에서 만든다.
//   어느 쪽이든 목록을 만드는 Rust 쪽 시간(tw_snapshot)은 readMs에 들어간다.
// 물리: 지금의 Rust 코어(house.wasm) 하나. 게임이 기록해 둔 호출을 같은 순서로 넣어 매 틱 '라이브로' 계산한다.
// 렌더러는 여기서 나온 자세(pose)와 보기(views)만 읽는다. 어느 렌더러가 읽는지 이 파일은 모른다.
import { poseHash } from '../../render-cost/lab/src/pose-hash.mjs';
const CAP = 800; // 조각 상한(게임의 가르기 상한 760보다 넉넉히)

export class Sim {
  constructor(trace, module, makeFacade) {
    this.trace = trace; this.module = module; this.makeFacade = makeFacade;
    this.pose = new Float64Array(CAP * 7);  // 조각마다 위치 3 + 쿼터니언 4
    this.views = [];                        // 번호 → { mesh, mats } (이 장면에서 그리는 조각만)
    this.changed = []; this.viewChanged = []; this.placed = []; // placed: 목록 밖에서 놓인 조각(가르기)
    this.readers = []; this.readMs = 0;
    this.tick = 0; this.n = 0; this.stepMs = 0;
  }
  get length() { return this.trace.ticks.length; }
  async #instance() { return (await WebAssembly.instantiate(this.module, {})).exports; }
  async prepare() {
    this.exports = await this.#instance();
    this.core = this.makeFacade(this.exports);
    for (const c of this.trace.settle) this.#apply(c); // readers가 비어 있을 때 부른다
    this.start = { memory: new Uint8Array(this.exports.memory.buffer).slice(), pose: this.pose.slice(), n: this.n };
    await this.reset();
  }
  // 되풀이: 새 인스턴스에 처음 상태의 메모리를 통째로 되돌린다. 앞 판의 흔적이 남을 수 없다
  async reset() {
    const ex = await this.#instance(), core = this.makeFacade(ex), need = this.start.memory.length - ex.memory.buffer.byteLength;
    if (need > 0) ex.memory.grow(need / 65536);
    new Uint8Array(ex.memory.buffer).set(this.start.memory);
    this.exports = ex; this.core = core;
    this.pose.set(this.start.pose); this.n = this.start.n; this.tick = 0;
    this.views.length = 0; this.changed.length = 0; this.viewChanged.length = 0; this.placed.length = 0;
    this.#view(this.trace.start.v); this.viewChanged.length = 0;
  }
  #apply(c) {
    const [name, ...a] = c, core = this.core, P = this.pose;
    if (name === 'eachChanged') {
      const t0 = performance.now();
      if (!this.readers.length) core.eachChanged((m, at) => {
        const i = m[at], o = i * 7;
        for (let k = 0; k < 7; k++) P[o + k] = m[at + 1 + k];
        this.changed.push(i);
      });
      else {
        const at = this.exports.tw_snapshot() / 8, buf = this.exports.memory.buffer;
        if (this.f64?.buffer !== buf) this.f64 = new Float64Array(buf); // 메모리가 늘면 옛 보기는 끊긴다
        for (const r of this.readers) r.read(this.f64, at);
        this.readMs += performance.now() - t0;
        const m = this.f64;
        for (let k = 0, q = at + 1; k < m[at]; k++, q += 13) { P.set(m.subarray(q + 1, q + 8), m[q] * 7); this.changed.push(m[q]); }
        return;
      }
      this.readMs += performance.now() - t0;
    }
    else if (name === 'releaseChunk') { let k = 0; core.releaseChunk(a[0], a[1], a[2], () => a[3][k++]); }
    else {
      if (name === 'setPiece') { const i = a[0], o = i * 7; for (let k = 0; k < 7; k++) P[o + k] = a[1][14 + k]; this.changed.push(i); this.placed.push(i); if (i >= this.n) this.n = i + 1; }
      else if (name === 'clearPieces') this.n = 0;
      core[name](...a);
    }
  }
  #view(list) { for (const [i, mesh, mats, , struct] of list) { this.views[i] = { mesh, mats, struct }; this.viewChanged.push(i); } }
  step() {
    if (this.tick >= this.length) return false;
    const t = this.trace.ticks[this.tick], t0 = performance.now(); this.readMs = 0;
    for (const c of t.c) this.#apply(c);
    this.#view(t.v);
    this.stepMs = performance.now() - t0 - this.readMs;
    this.tick++;
    return true;
  }
  consumed() { this.changed.length = 0; this.viewChanged.length = 0; this.placed.length = 0; }
  hash() { return poseHash(this.pose.subarray(0, this.n * 7)); }
  // 게임이 같은 틱에 낸 자세와 비트까지 같은가
  matchesGame() { return this.tick === 0 || this.hash() === this.trace.hashes[this.tick - 1]; }
}
