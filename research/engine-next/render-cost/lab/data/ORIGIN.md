# 비교 장면 자료 출처

- 저장소: https://github.com/aldol2678/wizard-sandbox (공개), 커밋 `8e23a94be379ab0557c364604ea2f0cb6989ced1`. 읽기만 했다.
- three.js r186은 그 저장소의 `index.html`에 들어 있던 것을 그대로 꺼냈다. MIT License, Copyright 2010-2026 Three.js Authors.
- `../src/`의 `sim.mjs`, `view.mjs`, `pose-hash.mjs`, `scene.mjs`, `r-three.mjs`, `r-engine.mjs`, `app.mjs`, `page.html`도 같은 커밋의 `lab/engine-render/src/`에서 가져와 고쳤다. three.js 쪽(`r-three.mjs`)은 바꾸지 않았다.

| SHA-256 | 파일 | 원래 자리 |
|---|---|---|
| `a3289ed62fb797915cbf87df009266e0eeab909975b6d2d0da22d00e458c1e2e` | `house.wasm` | `house.wasm` |
| `780f2838d18587f650878f75f06391b37c332073e3600ee951d6a8586c7c4b58` | `wasm-core.js` | `wasm-core.js` |
| `1f943079b234be0905125d7c556ed31a8f300bfc5c59628d38c71a6f64dea333` | `collapse.json.br` | `lab/engine-render/trace/collapse.json.br` |
| `9ff3d7a095dfd46012bbb01c48589fa0158e264d16c5a9ae262819def898df1b` | `three.r186.js` | `index.html` 안의 첫 스크립트 |
