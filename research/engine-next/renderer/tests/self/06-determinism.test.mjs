// SELF-TEST (same author as the implementation). Not independent verification.
// Synthetic scene only: SyntheticSim is a fixture, not the ALDOL engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  RendererBackend, RenderHost, createNullRenderer, createMockBackend, createRenderFrame, encodeFrame,
  ErrorCode, State, RECOVERY_CONFIRMATION, FRAME_LIMITS,
} from '../../src/index.mjs';
import { CONFIG, MOCK_CONFIG, stubDriver, rawBytes, sha256, frameOf, baselineInput } from '../fixtures/helpers.mjs';
import { SyntheticSim, runSim, inputAt } from '../fixtures/synthetic-sim.mjs';

const SEED = 2678;
const TICKS = 600;
const baseline = runSim({ seed: SEED, ticks: TICKS });

// Attaches a renderer the way a host would: snapshot -> createRenderFrame -> render. Also checks,
// on every tick, that neither the raw input nor the snapshot changes by a single byte.
function attach(render, log = {}) {
  log.codes = {};
  log.frames = 0;
  return (sim, tick) => {
    const raw = sim.frameInput();
    const rawBefore = rawBytes(raw);
    const made = createRenderFrame(raw);
    assert.equal(made.ok, true, made.ok ? '' : made.error.message);
    const frame = made.value;
    const frameBefore = sha256(encodeFrame(frame));
    const result = render(frame, tick, sim);
    assert.equal(Buffer.compare(rawBytes(raw), rawBefore), 0, `tick ${tick}: raw input bytes changed`);
    assert.equal(sha256(encodeFrame(frame)), frameBefore, `tick ${tick}: snapshot bytes changed`);
    const key = result.ok ? 'ok' : result.error.code;
    log.codes[key] = (log.codes[key] ?? 0) + 1;
    log.frames++;
  };
}

test('D-01 the synthetic simulation is deterministic for a given seed and input track', () => {
  const again = runSim({ seed: SEED, ticks: TICKS });
  assert.deepEqual(again.hashes, baseline.hashes);
  assert.equal(new Set(baseline.hashes).size, TICKS, 'every tick has a distinct state hash');
  assert.ok(baseline.sim.state.rngCalls > 1000, 'the scene really consumes its RNG stream');
  assert.equal(baseline.final, 'a12f1df57c2f965d8294617b63ae7833f510151281be6736fd05a4e4bfa13d77', 'pinned regression anchor for seed 2678 / 600 ticks');
});

test('D-02 negative control: the hash comparison notices a different seed and a single changed input', () => {
  assert.notEqual(runSim({ seed: SEED + 1, ticks: TICKS }).final, baseline.final);
  const oneOff = runSim({ seed: SEED, ticks: TICKS, inputs: (t) => (t === 300 ? -inputAt(t) || 1 : inputAt(t)) });
  assert.deepEqual(oneOff.hashes.slice(0, 299), baseline.hashes.slice(0, 299), 'identical before the change');
  assert.notEqual(oneOff.hashes[299], baseline.hashes[299], 'different from the changed tick on');
  assert.notEqual(oneOff.final, baseline.final);
});

test('D-03 negative control: an integration that writes into simulation state IS detected by the same comparison', () => {
  const badRenderer = (sim, tick) => { if (tick === 100) sim.state.entities[0].x += 1; }; // what a renderer must never do
  const tainted = runSim({ seed: SEED, ticks: TICKS, afterStep: badRenderer });
  assert.deepEqual(tainted.hashes.slice(0, 99), baseline.hashes.slice(0, 99));
  assert.notEqual(tainted.hashes[99], baseline.hashes[99]);
  const differing = tainted.hashes.filter((h, i) => h !== baseline.hashes[i]).length;
  assert.ok(differing > 0 && differing < TICKS - 99, `the write is visible on ${differing} ticks`);
  // Finding from the first run of this control: the touched entity is despawned later, after which
  // the state converges again and the FINAL hash equals the baseline. A final-hash-only comparison
  // would have missed this write. That is why every invariance test here compares all per-tick hashes.
  assert.equal(tainted.final, baseline.final, 'final-hash-only comparison is blind to this transient write');
  const rngThief = (sim, tick) => { if (tick === 100) sim.state.rngCalls += 1; }; // nor consume or count RNG draws
  assert.notEqual(runSim({ seed: SEED, ticks: TICKS, afterStep: rngThief }).final, baseline.final);
  const tickThief = (sim, tick) => { if (tick === 100) sim.state.tick += 1; };
  assert.notEqual(runSim({ seed: SEED, ticks: TICKS, afterStep: tickThief }).final, baseline.final);
});

test('D-04 simulation hashes are identical with the null renderer attached', () => {
  const backend = createNullRenderer();
  backend.init(CONFIG);
  const log = {};
  const run = runSim({ seed: SEED, ticks: TICKS, afterStep: attach((frame) => backend.render(frame), log) });
  assert.deepEqual(run.hashes, baseline.hashes);
  assert.deepEqual(log.codes, { ok: TICKS });
  assert.equal(backend.inspect().value.counters.framesRendered, TICKS);
  assert.equal(backend.inspect().value.lastFrame.tick, TICKS);
});

test('D-05 simulation hashes are identical with the mock device backend attached', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  backend.init(MOCK_CONFIG);
  const log = {};
  const run = runSim({ seed: SEED, ticks: TICKS, afterStep: attach((frame) => backend.render(frame), log) });
  assert.deepEqual(run.hashes, baseline.hashes);
  assert.deepEqual(log.codes, { ok: TICKS });
  assert.equal(control.stats().draws, TICKS);
  backend.dispose();
  assert.equal(control.stats().liveCount, 0);
});

test('D-06 faults, loss, recovery, resize storms and disposal on the render side never change simulation hashes', () => {
  let control;
  const host = new RenderHost({ gl: () => { const m = createMockBackend('mock-webgl2'); control = m.control; return m.backend; } });
  host.select('gl', { ...MOCK_CONFIG, maxResizesPerFrame: 4 });
  const log = {};
  const script = (frame, tick) => {
    if (tick === 50) control.failAllocs({ count: 1 });
    if (tick === 100) control.loseDevice();
    if (tick === 120) host.requestRecovery({ confirm: RECOVERY_CONFIRMATION, lostGeneration: 1 }); // device still gone: refused
    if (tick === 150) { control.restoreDevice(); assert.equal(host.requestRecovery({ confirm: RECOVERY_CONFIRMATION, lostGeneration: 1 }).ok, true); }
    if (tick === 200) control.throwOnNextDraw(new Error('scripted driver fault'));
    if (tick === 230) assert.equal(host.requestRecovery({ confirm: RECOVERY_CONFIRMATION, lostGeneration: 2 }).ok, true);
    if (tick === 260) control.loseDuringNextDraw();
    if (tick === 300) { control.restoreDevice(); assert.equal(host.requestRecovery({ confirm: RECOVERY_CONFIRMATION, lostGeneration: 3 }).ok, true); }
    if (tick % 40 === 0) for (let i = 0; i < 12; i++) host.resize(200 + i + tick, 200 + i, i % 2 ? 1 : NaN);
    if (tick === 500) host.shutdown();
    return host.present(frame);
  };
  const run = runSim({ seed: SEED, ticks: TICKS, afterStep: attach(script, log) });
  assert.deepEqual(run.hashes, baseline.hashes);
  assert.equal(log.frames, TICKS);
  assert.equal(log.codes.E_ALLOC_FAILED, 1);
  assert.equal(log.codes.E_DEVICE_LOST, 50 + 29 + 40, 'ticks 100-149, 201-229 and 260-299 were not submitted');
  assert.equal(log.codes.E_INTERNAL, 1);
  assert.equal(log.codes.E_BAD_STATE, 101, 'after shutdown the host has no backend and says so');
  assert.equal(log.codes.ok, TICKS - 1 - 119 - 1 - 101);
  assert.equal(control.stats().liveCount, 0);
});

test('D-07 buggy and hostile drivers cannot change the snapshot or the simulation', () => {
  const tried = { mutations: 0 };
  const attempts = [
    (f) => { f.tick = -1; }, (f) => { f.entities.length = 0; }, (f) => { f.entities[0].x = 1e9; }, (f) => { f.events.push({}); },
    (f) => { delete f.worldId; }, (f) => { Object.setPrototypeOf(f, null); }, (f) => { f.entities.sort(() => 1); }, (f) => { f.save = {}; },
  ];
  const sneaky = new RendererBackend(stubDriver({
    kind: 'sneaky',
    draw(_ctx, frame) { // swallows its own errors, so the frame "succeeds"
      for (const a of attempts) { try { a(frame); } catch { tried.mutations++; } }
      return { tried: attempts.length };
    },
  }));
  sneaky.init(CONFIG);
  const logSneaky = {};
  const a = runSim({ seed: SEED, ticks: 200, afterStep: attach((frame) => sneaky.render(frame), logSneaky) });
  assert.deepEqual(a.hashes, baseline.hashes.slice(0, 200));
  assert.deepEqual(logSneaky.codes, { ok: 200 });
  assert.ok(tried.mutations >= 199 * (attempts.length - 1), 'every mutation attempt threw inside the driver');

  const blunt = new RendererBackend(stubDriver({ kind: 'blunt', draw(_ctx, frame) { frame.entities[0].x = 0; return {}; } }));
  blunt.init(CONFIG);
  const logBlunt = {};
  const b = runSim({ seed: SEED, ticks: 200, afterStep: attach((frame) => blunt.render(frame), logBlunt) });
  assert.deepEqual(b.hashes, baseline.hashes.slice(0, 200));
  assert.deepEqual(logBlunt.codes, { E_INTERNAL: 1, E_DEVICE_LOST: 199 }, 'the first fault parks the backend; nothing restarts it');
  assert.equal(blunt.inspect().value.state, State.LOST);
});

test('D-08 negative control: the byte comparison does detect a one-bit change', () => {
  const raw = baselineInput();
  const before = rawBytes(raw);
  raw.entities[1].x = 1.5000000000000002; // one ulp
  assert.notEqual(Buffer.compare(rawBytes(raw), before), 0);
  const a = sha256(encodeFrame(frameOf(baselineInput())));
  const b = sha256(encodeFrame(frameOf(raw)));
  assert.notEqual(a, b);
  const bytes = encodeFrame(frameOf());
  const flipped = Uint8Array.from(bytes);
  flipped[flipped.length - 1] ^= 1;
  assert.notEqual(sha256(flipped), sha256(bytes));
});

test('D-09 the render path uses no clock, timer, randomness or network (poisoned globals are never touched)', () => {
  const calls = [];
  const poison = (obj, name) => {
    const original = Object.getOwnPropertyDescriptor(obj, name);
    Object.defineProperty(obj, name, { configurable: true, writable: true, value: (...args) => { calls.push(name); return typeof original?.value === 'function' ? original.value.apply(obj, args) : undefined; } });
    return () => { if (original) Object.defineProperty(obj, name, original); else delete obj[name]; };
  };
  const restore = [
    poison(Math, 'random'), poison(Date, 'now'), poison(performance, 'now'),
    poison(globalThis, 'setTimeout'), poison(globalThis, 'setInterval'), poison(globalThis, 'setImmediate'), poison(globalThis, 'queueMicrotask'),
    poison(globalThis, 'fetch'), poison(globalThis, 'structuredClone'),
  ];
  let hashes;
  try {
    const nullBackend = createNullRenderer();
    nullBackend.init(CONFIG);
    const { backend, control } = createMockBackend('mock-webgpu');
    backend.init(MOCK_CONFIG);
    const sim = new SyntheticSim({ seed: SEED });
    hashes = [];
    for (let t = 1; t <= 120; t++) {
      sim.step(inputAt(t));
      const frame = createRenderFrame(sim.frameInput()).value;
      nullBackend.render(frame);
      backend.render(frame);
      if (t === 30) backend.resize(300, 300, 2);
      if (t === 40) control.failAllocs({ count: 1 });
      if (t === 60) control.loseDevice();
      if (t === 70) { control.restoreDevice(); backend.init({ recovery: { explicit: true, lostGeneration: 1 } }); }
      backend.inspect();
      backend.capabilities();
      encodeFrame(frame);
      hashes.push(sim.stateHash());
    }
    nullBackend.dispose();
    backend.dispose();
  } finally {
    for (const undo of restore.reverse()) undo();
  }
  assert.deepEqual(calls, [], `render path touched: ${[...new Set(calls)]}`);
  assert.deepEqual(hashes, baseline.hashes.slice(0, 120));
  Math.random();
  assert.equal(calls.length, 0, 'globals were restored');
});

test('D-10 two independent backends fed the same frames report identical receipts and identical inspection data', () => {
  for (const make of [() => { const b = createNullRenderer(); b.init(CONFIG); return b; }, () => { const m = createMockBackend('mock-webgl2'); m.backend.init(MOCK_CONFIG); return m.backend; }]) {
    const one = make();
    const two = make();
    const receiptsOne = [];
    const receiptsTwo = [];
    runSim({ seed: SEED, ticks: 150, afterStep: (sim) => { receiptsOne.push(one.render(createRenderFrame(sim.frameInput()).value)); } });
    runSim({ seed: SEED, ticks: 150, afterStep: (sim) => { receiptsTwo.push(two.render(createRenderFrame(sim.frameInput()).value)); } });
    assert.deepEqual(receiptsOne, receiptsTwo);
    // M0.1B: inspect() now lists device ids. They carry a per-backend table number (t<N>.), which
    // is the only thing allowed to differ between two backends that saw the same frames.
    const comparable = (view) => ({ ...view, ledger: view.ledger.map((e) => ({ ...e, id: e.id.replace(/^t\d+\./, 't#.') })) });
    assert.deepEqual(comparable(one.inspect().value), comparable(two.inspect().value));
    assert.equal(new Set(receiptsOne.map((r) => r.value.frameChecksum)).size, 150);
  }
});

test('D-11 same seed and tick give byte-identical frames; the renderer accepts replayed and rewound ticks', () => {
  const frames = (seed) => { const out = []; runSim({ seed, ticks: 60, afterStep: (sim) => out.push(createRenderFrame(sim.frameInput()).value) }); return out; };
  const a = frames(SEED);
  const b = frames(SEED);
  assert.deepEqual(a.map((f) => sha256(encodeFrame(f))), b.map((f) => sha256(encodeFrame(f))));
  assert.notDeepEqual(a.map((f) => sha256(encodeFrame(f))), frames(SEED + 1).map((f) => sha256(encodeFrame(f))));
  const backend = createNullRenderer();
  backend.init(CONFIG);
  const order = [59, 0, 30, 30, 1, 58, 0];
  const ticks = order.map((i) => backend.render(a[i]).value.tick);
  assert.deepEqual(ticks, order.map((i) => i + 1), 'ticks are echoed, never generated or reordered');
});

test('D-12 oversized synthetic scenes are refused at the boundary; the maximum scene is rendered; the simulation is unaffected either way', () => {
  const big = new SyntheticSim({ seed: SEED, entities: FRAME_LIMITS.maxEntities + 1, cap: FRAME_LIMITS.maxEntities + 1 });
  const before = big.stateHash();
  const refused = createRenderFrame(big.frameInput());
  assert.equal(refused.error.code, ErrorCode.BAD_FRAME);
  assert.equal(refused.error.reason, 'F_SIZE');
  assert.equal(big.stateHash(), before);

  const max = new SyntheticSim({ seed: SEED, entities: FRAME_LIMITS.maxEntities, cap: FRAME_LIMITS.maxEntities });
  const twin = new SyntheticSim({ seed: SEED, entities: FRAME_LIMITS.maxEntities, cap: FRAME_LIMITS.maxEntities });
  const nullBackend = createNullRenderer();
  nullBackend.init(CONFIG);
  const { backend } = createMockBackend('mock-webgl2');
  backend.init(MOCK_CONFIG);
  for (let t = 1; t <= 20; t++) {
    max.step(inputAt(t));
    twin.step(inputAt(t));
    const frame = createRenderFrame(max.frameInput());
    assert.equal(frame.ok, true);
    assert.equal(nullBackend.render(frame.value).ok, true);
    assert.equal(backend.render(frame.value).ok, true);
    assert.equal(max.stateHash(), twin.stateHash(), `tick ${t}`);
  }
  assert.ok(max.state.entities.length >= FRAME_LIMITS.maxEntities - 2);
});
