// 시제품: 엔티티 객체 대신 물리가 낸 숫자 목록을 그대로 받는 입력(계약 v2 후보). 정식 계약이 아니다.
//
// 입력은 Rust 코어의 '바뀐 조각' 목록이다. f64로 [개수, (번호, 위치 3, 쿼터니언 4, 그 밖 5) × 개수].
// 한 묶음을 먼저 끝까지 검사하고, 하나라도 틀리면 통째로 거부한다. 거부하면 지난 상태가 그대로 남는다.
// 검사: 개수·버퍼 범위, 번호(정수, 범위, 오름차순이라 겹침 없음), 모든 값 유한·|값| <= 1e9(v1과 같은 한도),
//       쿼터니언 길이(v1에는 없던 검사).
export const STRIDE = 13, COORD_LIMIT = 1e9, UNIT_SLACK = 1e-3;
export const POSE_FLOATS = 8; // 위치 3 + 빈칸, 쿼터니언 4 = 텍셀 2개
export const TEX_WIDTH = 256, ROW_FLOATS = TEX_WIDTH * 4, POSES_PER_ROW = ROW_FLOATS / POSE_FLOATS;

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

export class PoseTable {
  constructor(capacity, wholeUploads = false) {
    this.capacity = capacity; this.whole = wholeUploads;
    this.rows = Math.ceil(capacity / POSES_PER_ROW);
    this.data = new Float32Array(this.rows * ROW_FLOATS); // GPU에 있는 것과 같은 사본
    this.lo = 0; this.hi = this.rows; // 올려야 할 줄
  }
  touch(i) { const r = i / POSES_PER_ROW | 0; if (r < this.lo) this.lo = r; if (r >= this.hi) this.hi = r + 1; }
  /** m: 물리 메모리의 Float64Array, at: 목록이 시작하는 자리. 돌려주는 값은 받은 개수 */
  read(m, at) {
    if (!(m instanceof Float64Array)) refuse('P_TYPE', '자세 목록은 Float64Array여야 한다');
    const n = m[at], cap = this.capacity;
    if (!(n >= 0 && n <= cap) || n !== Math.floor(n) || at + 1 + n * STRIDE > m.length) refuse('P_SIZE', `개수 ${n}`);
    const end = at + 1 + n * STRIDE, L = COORD_LIMIT;
    let last = -1;
    for (let o = at + 1; o < end; o += STRIDE) {
      const i = m[o];
      if (!(i > last && i < cap) || i !== Math.floor(i)) refuse(i <= last ? 'P_ORDER' : 'P_RANGE', `번호 ${i} (앞 번호 ${last})`);
      last = i;
      const x = m[o + 1], y = m[o + 2], z = m[o + 3], a = m[o + 4], b = m[o + 5], c = m[o + 6], d = m[o + 7];
      if (!(x >= -L && x <= L && y >= -L && y <= L && z >= -L && z <= L)) refuse('P_VALUE', `조각 ${i}의 위치`); // NaN도 여기서 걸린다
      const unit = a * a + b * b + c * c + d * d;
      if (!(unit > 1 - UNIT_SLACK && unit < 1 + UNIT_SLACK)) refuse('P_VALUE', `조각 ${i}의 회전`);
    }
    if (n === 0) return 0;
    const p = this.data; // 여기부터는 실패할 수 없다
    for (let o = at + 1; o < end; o += STRIDE) {
      const t = m[o] * POSE_FLOATS;
      p[t] = m[o + 1]; p[t + 1] = m[o + 2]; p[t + 2] = m[o + 3];
      p[t + 4] = m[o + 4]; p[t + 5] = m[o + 5]; p[t + 6] = m[o + 6]; p[t + 7] = m[o + 7];
    }
    this.touch(m[at + 1]); this.touch(last);
    return n;
  }
  /** 목록 밖에서 놓은 조각 하나(가르기로 새로 생긴 조각, 땅, 길). P[o..o+6] = 위치 3 + 쿼터니언 4 */
  put(i, P, o) { one[0] = 1; one[1] = i; for (let k = 0; k < 7; k++) one[2 + k] = P[o + k]; this.read(one, 0); }
  /** 올릴 줄 범위를 [시작, 끝)으로 주고 비운다. 없으면 null */
  take() {
    if (this.lo >= this.hi) return null;
    const r = this.whole ? [0, this.rows] : [this.lo, this.hi];
    this.lo = this.rows; this.hi = 0;
    return r;
  }
  all() { this.lo = 0; this.hi = this.rows; }
}
const one = new Float64Array(1 + STRIDE);
