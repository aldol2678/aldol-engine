/* 고정 카메라. 세로 화면은 게임과 같은 방식(fovForAspect)으로 시야각을 넓히고, 집과 탑이 다 들어오게 뒤로 물러난다. */
const W = 960, H = 540; // 화면 비교용 기준 크기
function viewFor(a) {
  const k = Math.max(0, Math.min(1, (a - 0.45) / 0.55)), mix = (p, q) => p + (q - p) * k;
  const fov = a >= 1 ? 74 : Math.max(74, Math.min(90, 2 * Math.atan(Math.tan(25 * Math.PI / 180) / a) * 180 / Math.PI));
  return { eye: [1, mix(16, 7), mix(28, 4)], target: [1, 3, -16], fov, near: 0.1, far: 400 };
}
export { viewFor, W, H };
