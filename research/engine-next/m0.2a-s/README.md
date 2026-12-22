# M0.2A-S — Supuli on the Gate A renderer contract, software WebGL2 (SwiftShader)

> Branch `research/render-cost` changes `src/webgl2-driver.mjs` here and `../renderer/src/frame.mjs`
> (see `../render-cost/README.md`). The M0.2A-S candidate under review stays
> `7c88929c3be185396b40745c21ddc6c9af74ec3b`; the text below describes that candidate.

WORKING / NON-CANONICAL. Research candidate on `research/m0.2a-s`, branched from
`research/next-renderer` @ `545e7e015e2042404efa001a67f0ecf7fc495e74` (M0.1F-G01). Self-tested by
the implementer only: not independent verification, not adoption, no main merge, no PR, no deploy.
M0.2A-G (real GPU), the official M0.2A verdict, M0.2B, Gate B and every earlier HOLD stay HOLD.
The best this stage can be called, even with S01–S05 green, is "M0.2A-S 소프트웨어 검증 통과".

## What is here

Everything lives under `research/engine-next/m0.2a-s/`. Nothing outside it is changed: the baseline
`games/supuli/index.html` (three.js) is the comparison reference and stays byte-identical, as do
`src/`, `games/`, `tools/`, `.github/`, `research/engine-next/renderer/` and
`research/engine-next/verification/`.

| file | role |
|---|---|
| `src/webgl2-driver.mjs` | driver SPI for `RendererBackend`: raw WebGL2 (no three.js), instanced primitives, real GL objects behind the ledger's device hooks, `isLost()` = `gl.isContextLost()` |
| `src/mesh-arena.mjs` | (added on `research/render-cost`) shared vertex storage used by the driver, no GL |
| `src/supuli-scene.mjs` | pure: kind table (look of the baseline) and sim state → RenderFrame v1 input |
| `src/supuli-loop.mjs` | pure copy of the baseline's per-tick loop body (bark rng consumption order, effects), save v4 payload |
| `src/shapes.mjs`, `src/mat4.mjs` | unit meshes, camera matrices |
| `supuli/index.html` | isolated boot: WebGL2 or explicit refusal (no WebGL1 fallback) → `RenderHost.select('webgl2')` → fixed-step loop → `host.present(frame)`; device-loss policy |
| `tests/node/m02as.test.mjs` | Node unit tests (frames valid, contract fit on mock/null backends, camera rig, save format) |
| `tests/m02as-suite.mjs` | S01–S05 in Chrome headless + SwiftShader, isolated profiles, evidence to an out dir |
| `tests/reference.mjs` | Node replay of recorded inputs (JS sim + same bark rng consumption) |
| `tools/run-evidence.sh` | one-shot local evidence run (check:all, renderer self tests, read-only independent tests, unit tests, suite, isolation diff) |

## Run

```sh
# from the repository root, Node >= 20, Playwright's Chromium (no install step in this checkout)
node --test research/engine-next/m0.2a-s/tests/node/m02as.test.mjs
npm pack three@0.187.0 && tar xzf three-0.187.0.tgz   # baseline page's three.js, served locally
research/engine-next/m0.2a-s/tools/run-evidence.sh /tmp/m02as-evidence "$PWD/package/build"
```

Browser flags requested: `--use-angle=swiftshader --enable-unsafe-swiftshader --ignore-gpu-blocklist`,
`channel: 'chromium'` (new headless). Chrome's effective command line (chrome://version, kept in the
evidence) shows `--use-angle=swiftshader-webgl` in place of the requested `--use-angle` value; the
renderer is confirmed from the page (`WEBGL_debug_renderer_info`) and chrome://gpu
(`Display type: ANGLE_SWIFTSHADER`), not from the flags. Preview server: `127.0.0.1` only, read-only. The baseline's
unpkg import of three@0.187.0 is answered from the local copy; every other external request is
aborted and logged.

## Device-loss policy (S04)

Loss (`webglcontextlost` or `E_DEVICE_LOST` from the contract): the simulation pauses (no tick), held
input is cleared and input events are dropped (not queued, not replayed), nothing is submitted, an
overlay says so; the single RAF loop keeps running. Restore (`webglcontextrestored`): one explicit
`host.requestRecovery({ confirm, lostGeneration })`; on success the sim resumes from the exact paused
state (no catch-up burst), the first presented frame is recorded, a fresh key press is needed to move.
Failure (recovery refused, or no restore within `recoveryTimeoutFrames`, default 300): safe stop —
RAF cancelled, every game listener removed (one AbortController), autosave stopped, game saved,
backend shut down, explicit message with a reload button.

## Determinism method (S03)

The baseline's loop is wall-clock driven (RAF + `performance.now()` accumulator) and cannot be
changed here, so both pages are driven by Playwright's fake clock with the same 16 ms frame schedule
and the same frame-indexed keyboard script. Boot time leaks a few ms of jitter into
`performance.now()`, so the first frame after boot is aligned to the same performance time in every
page (≥ 200 ms after boot, so its dt is clamped to 0.1 s everywhere). Compared per frame: sim tick and
state hash; bark sequence (sim rng); a Node replay of the candidate's recorded inputs (JS sim) gives
per-tick hashes, the bark sequence and a 16-value rng tail. Pixels and FPS are not compared.

## HOLD (new in M0.2A-S)

- H-S01 Capability evidence: `VERIFIED_REAL_DRIVERS` stays empty (unchanged), so the driver's
  "real" claim is reported as evidence `none` / `UNVERIFIED_REAL_EVIDENCE`, every feature `unknown`,
  and the driver declares `baseFeatures: []`. The contract does not gate WebGL2 here; the adapter does
  (WebGL2 context or refusal). Whether and how real evidence is accepted is for M0.2A-G / Gate B.
- H-S02 RenderFrame v1 has no camera field: the look-at target is passed as the reserved entity kind
  `camera`; the rig (eye = target + (0, 9, 9), fov 50) lives in the driver. Needs a frame v2 decision.
- H-S03 Fake-clock alignment is a harness method; the baseline has no fixed-tick test hook and was
  not changed to get one.
- H-S04 `src/supuli-loop.mjs` duplicates the baseline's per-tick logic (the baseline is untouched).
  A later baseline change must be mirrored; S03 detects drift but does not prevent it.
- H-S05 Context loss is simulated with `WEBGL_lose_context`. GPU process crash, driver reset, real
  device removal, and resize/DPR changes during loss are not covered (M0.2A-G).
- H-S06 Both pages ran the WASM sim backend in S03; the in-browser JS fallback was not exercised.
  The Node reference (JS sim) matched the WASM pages tick for tick, which is a cross-check, not a test
  of the fallback path in the browser.
- H-S07 The baseline's three.js came from the npm tarball three@0.187.0 (sha256 in the evidence),
  not from unpkg (not reachable from the test machine).
- H-S08 Shared HUD-kit listeners (`bindMute` keydown, buttons, document contextmenu/dragstart) have
  no teardown in `src/render/hud.js` and stay after a safe stop; game listeners are removed.
- H-S09 The candidate's look approximates three.js lighting/geometry; visual parity is not a
  criterion here and was not judged.
- H-S10 Fault injection `?faultRecoveryOpen=1` and `?recoveryTimeoutFrames=N` are test-only query
  switches in a research page.
- H-S11 Self-test only. Independent verification is pending; nothing here is adoption.

Only on a real GPU (M0.2A-G): real hardware/driver compatibility, physical device and driver reset
recovery, FPS, frame time, VRAM and long-run performance.
