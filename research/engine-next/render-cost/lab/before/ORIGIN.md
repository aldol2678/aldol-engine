# 고치기 전 엔진 코드 출처

- 저장소: https://github.com/aldol2678/aldol-engine, 브랜치 `research/m0.2a-s`
- 커밋: `7c88929c3be185396b40745c21ddc6c9af74ec3b`, 폴더 `research/engine-next/` (LICENSE는 저장소 맨 위)
- 라이선스: MIT, Copyright (c) 2026 CHOI JISEOK (`LICENSE`에 전문). 엔진의 `DEPENDENCIES.md`에는 LICENSE 파일이 없다는 옛 문장이 남아 있으나, LICENSE와 README는 MIT라고 적는다.
- 표의 파일은 바이트 그대로 복사했고 고치지 않는다. '고치기 전 엔진'으로서 견줄 때만 쓴다.
- `lab-driver.mjs`는 https://github.com/aldol2678/wizard-sandbox 커밋 `8e23a94be379ab0557c364604ea2f0cb6989ced1`의 `lab/engine-render/src/lab-driver.mjs`이고, import 경로 네 줄만 이 폴더에 맞게 바꿨다. 엔진에서 고친 곳은 그 파일 머리말의 [LAB-1]~[LAB-4]에 있다.

| SHA-256 | 파일 |
|---|---|
| `0eae07cfbb21eae7d56c5630850c9902d7879456e49e3b3d48cee10bba59a6fa` | `LICENSE` |
| `c219d38f2077d1799d90e280a3246c27842ad9aa3bef7645d02f7eb48c1f0f2f` | `m0.2a-s/src/mat4.mjs` |
| `fcf43567294032067f3ad00284ce3936ef86df67258d8264ae75852c8ad5d41d` | `m0.2a-s/src/shapes.mjs` |
| `1dc4414277d4eb11ab76b660bf0dbb908f5790b8b6e601d0ca93fa8be0b357fc` | `m0.2a-s/src/webgl2-driver.mjs` |
| `b38c33b5c0c7f6b80f594ef47b629da543cb0969c6d22e74a789c9f70ca5f055` | `renderer/src/backend.mjs` |
| `774aa9a84eea126d80549707b541414522dcb085d286ddbcc84dab0a39a069e2` | `renderer/src/capabilities.mjs` |
| `56408a95c14ad093d6721d62896e57f88d483e8edd0bac0f0a96ec79858d35fd` | `renderer/src/errors.mjs` |
| `e7f050a215075cf6eb637dd17b370e9c20e2a450e5898a147ea0deba84a6cb75` | `renderer/src/frame.mjs` |
| `e0c41a037aeaa4a2151d5439a4cf887d2829777b9a436d0f28a8ada2cbea149a` | `renderer/src/host.mjs` |
| `540a2e9551e203eccbdfc8ab5e7834323f41adc8587d1692a7af3848b0c4547e` | `renderer/src/resources.mjs` |
