/* 자세 배열(조각마다 위치 3 + 쿼터니언 4, f64)의 해시. 비트가 하나라도 다르면 값이 달라진다. -0은 0으로 본다.
   기록기가 이 함수의 소스를 게임 페이지에 넣어 쓰므로 바깥 이름을 참조하지 않는다. */
function poseHash(a) {
  const n = new Float64Array(a.length);
  for (let i = 0; i < a.length; i++) n[i] = a[i] + 0;
  const u = new Uint32Array(n.buffer);
  let h = 0x811c9dc5, g = 0x9e3779b9;
  for (let i = 0; i < u.length; i++) { h = Math.imul(h ^ u[i], 0x01000193); g = Math.imul(g ^ u[i] ^ (h >>> 15), 0x85ebca6b); g ^= g >>> 13; }
  return (h >>> 0).toString(16).padStart(8, '0') + (g >>> 0).toString(16).padStart(8, '0');
}
export { poseHash };
