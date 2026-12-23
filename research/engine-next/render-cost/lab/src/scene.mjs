// 네 렌더러가 함께 쓰는 장면 자료: 땅·길, 색, 같은 조건용 조명 식
export { viewFor } from './view.mjs';
export { FS } from '../before/lab-driver.mjs'; // '같은 조건'의 조명 식 = 엔진 드라이버의 프래그먼트 셰이더 그대로
export const BACKGROUND = 0x88c7f0, FOG_COLOR = 0xb6dcf5, FOG = [78, 225]; // 게임 값
export const GROUND_COLOR = 0x6fae4c, PATH_COLOR = 0xcba66e;               // 게임 값
export const GROUND = { r: 90, seg: 48 };
export const rgb = (h) => [(h >> 16 & 255) / 255, (h >> 8 & 255) / 255, (h & 255) / 255];

// 메시의 [겉, 단면]을 [px,py,pz,nx,ny,nz] 배열 둘로
export function partsOf(mesh) {
  if (mesh.split) return mesh.split;
  const n = mesh.pos.length / 3, all = new Float32Array(n * 6);
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { all[i * 6 + k] = mesh.pos[i * 3 + k]; all[i * 6 + 3 + k] = mesh.nor[i * 3 + k]; }
  return mesh.split = [all.slice(0, mesh.skin * 6), all.slice(mesh.skin * 6)];
}
// THREE.CircleGeometry(90, 48)을 눕힌 것과 같은 땅
export function groundMesh() {
  const out = [], { r, seg } = GROUND, v = (i) => { const a = i / seg * Math.PI * 2; return [Math.cos(a) * r, 0, -Math.sin(a) * r]; };
  for (let i = 0; i < seg; i++) for (const p of [v(i), v(i + 1), [0, 0, 0]]) out.push(...p, 0, 1, 0);
  return new Float32Array(out);
}
