// SELF-TEST (same author as the implementation). Not independent verification.
// MOCK DEVICE ONLY: these tests say nothing about real WebGL2/WebGPU context loss.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RendererBackend, RenderHost, createMockBackend, ErrorCode, State, ContractError, RECOVERY_CONFIRMATION } from '../../src/index.mjs';
import { CONFIG, MOCK_CONFIG, frameOf, frameWith, stubDriver, isResult } from '../fixtures/helpers.mjs';

const view = (b) => b.inspect().value;
const recover = (b, lostGeneration) => b.init({ recovery: { explicit: true, lostGeneration } });
function ready() {
  const m = createMockBackend('mock-webgl2');
  assert.equal(m.backend.init(MOCK_CONFIG).ok, true);
  assert.equal(m.backend.render(frameOf()).ok, true);
  return m;
}
const assertNothingLive = (backend, control) => {
  const v = view(backend);
  assert.equal(v.resources.liveCount, 0);
  assert.equal(v.resources.liveBytes, 0);
  assert.equal(v.transientsOutstanding, 0);
  assert.equal(control.stats().liveCount, 0);
  assert.equal(control.stats().liveBytes, 0);
};

test('L-01 a loss between calls is reported by the next render: E_DEVICE_LOST, state lost, everything released', () => {
  const { backend, control } = ready();
  assert.ok(view(backend).resources.liveCount > 0);
  control.loseDevice();
  const r = backend.render(frameOf());
  assert.equal(r.error.code, ErrorCode.DEVICE_LOST);
  const v = view(backend);
  assert.equal(v.state, State.LOST);
  assert.equal(v.generation, 1);
  assert.equal(v.lostGeneration, 1);
  assert.equal(v.lossReason, 'DEVICE_REPORTED_LOSS');
  assert.equal(v.counters.deviceLosses, 1);
  assertNothingLive(backend, control);
});

test('L-02 inspect, capabilities and resize also notice a pending loss', () => {
  for (const probe of [(b) => b.inspect(), (b) => b.capabilities(), (b) => b.resize(100, 100, 1)]) {
    const { backend, control } = ready();
    control.loseDevice();
    probe(backend);
    assert.equal(view(backend).state, State.LOST);
    assertNothingLive(backend, control);
  }
  const { backend, control } = ready();
  control.loseDevice();
  assert.equal(backend.resize(100, 100, 1).error.code, ErrorCode.DEVICE_LOST);
  assert.equal(backend.capabilities().value.features.surface, 'unknown', 'a lost device answers unknown');
});

test('L-03 a loss in the middle of a draw drops the frame and leaves no transient resource behind', () => {
  const { backend, control } = ready();
  control.loseDuringNextDraw();
  const r = backend.render(frameWith(100));
  assert.equal(r.error.code, ErrorCode.DEVICE_LOST);
  assert.equal(r.error.reason, 'LOST_DURING_DRAW');
  const v = view(backend);
  assert.equal(v.state, State.LOST);
  assert.equal(v.counters.framesDropped, 1);
  assert.equal(v.counters.framesRendered, 1);
  assertNothingLive(backend, control);
});

test('L-04 while lost nothing is submitted and nothing recovers by itself, even after the device is available again', () => {
  const { backend, control } = ready();
  control.loseDevice();
  backend.inspect();
  const draws = control.stats().draws;
  const opens = control.stats().opens;
  control.restoreDevice(); // the platform has a device again, but nobody asked for recovery
  for (let i = 0; i < 200; i++) {
    assert.equal(backend.render(frameOf()).error.code, ErrorCode.DEVICE_LOST);
    assert.equal(backend.resize(100 + i, 100, 1).error.code, ErrorCode.DEVICE_LOST);
    backend.inspect();
    backend.capabilities();
  }
  const v = view(backend);
  assert.equal(v.state, State.LOST);
  assert.equal(v.counters.recoveries, 0);
  assert.equal(control.stats().draws, draws, 'no draw reached the device');
  assert.equal(control.stats().opens, opens, 'the device was not reopened');
  assertNothingLive(backend, control);
});

test('L-05 recovery requests that are not explicit, complete and for the right generation are denied', () => {
  const { backend, control } = ready();
  control.loseDevice();
  backend.inspect();
  control.restoreDevice();
  const opens = control.stats().opens;
  const denied = [
    [undefined, 'RECOVERY_REQUIRED'], [null, 'RECOVERY_REQUIRED'], ['recover', 'RECOVERY_REQUIRED'], [{}, 'RECOVERY_REQUIRED'],
    [MOCK_CONFIG, 'RECOVERY_REQUIRED'],
    [{ ...MOCK_CONFIG, recovery: { explicit: true, lostGeneration: 1 } }, 'RECOVERY_CONFIG_MIXED'],
    [{ recovery: true }, 'RECOVERY_MALFORMED'], [{ recovery: null }, 'RECOVERY_MALFORMED'], [{ recovery: [] }, 'RECOVERY_MALFORMED'],
    [{ recovery: { explicit: true, lostGeneration: 1, force: true } }, 'RECOVERY_MALFORMED'],
    [{ recovery: {} }, 'NOT_EXPLICIT'],
    [{ recovery: { lostGeneration: 1 } }, 'NOT_EXPLICIT'],
    [{ recovery: { explicit: false, lostGeneration: 1 } }, 'NOT_EXPLICIT'],
    [{ recovery: { explicit: 'true', lostGeneration: 1 } }, 'NOT_EXPLICIT'],
    [{ recovery: { explicit: 1, lostGeneration: 1 } }, 'NOT_EXPLICIT'],
    [{ recovery: { explicit: true } }, 'GENERATION_MISMATCH'],
    [{ recovery: { explicit: true, lostGeneration: 0 } }, 'GENERATION_MISMATCH'],
    [{ recovery: { explicit: true, lostGeneration: 2 } }, 'GENERATION_MISMATCH'],
    [{ recovery: { explicit: true, lostGeneration: '1' } }, 'GENERATION_MISMATCH'],
    [{ recovery: { explicit: true, lostGeneration: null } }, 'GENERATION_MISMATCH'],
  ];
  for (const [request, reason] of denied) {
    const r = backend.init(request);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, ErrorCode.RECOVERY_DENIED, reason);
    assert.equal(r.error.reason, reason);
    assert.equal(view(backend).state, State.LOST);
  }
  assert.equal(control.stats().opens, opens, 'denied requests never touch the device');
  assert.equal(recover(backend, 1).ok, true, 'the matching explicit request is accepted');
});

test('L-06 recovery while the device is still unavailable fails closed and stays lost', () => {
  const { backend, control } = ready();
  control.loseDevice();
  backend.inspect();
  for (let i = 0; i < 3; i++) {
    const r = recover(backend, 1);
    assert.equal(r.error.code, ErrorCode.CAPABILITY_UNKNOWN);
    assert.equal(view(backend).state, State.LOST);
    assert.equal(view(backend).lostGeneration, 1);
  }
  assertNothingLive(backend, control);
  control.restoreDevice();
  control.setProbe(() => { throw new Error('probe still broken'); });
  assert.equal(recover(backend, 1).error.code, ErrorCode.CAPABILITY_UNKNOWN);
  control.setProbe(null);
  assert.equal(recover(backend, 1).ok, true);
});

test('L-07 an explicit recovery restores the accepted configuration under a new generation', () => {
  const m = createMockBackend('mock-webgl2');
  m.backend.init({ ...MOCK_CONFIG, width: 320, height: 200, dpr: 2, budget: { maxEntities: 50 } });
  m.backend.resize(400, 300, 1); // recovery returns to the configuration accepted by init, not to this
  m.control.loseDevice();
  m.backend.inspect();
  m.control.restoreDevice();
  const r = recover(m.backend, 1);
  assert.equal(r.ok, true);
  assert.deepEqual({ ...r.value }, { state: 'ready', backendKind: 'mock-webgl2', generation: 2, surface: r.value.surface, recovered: true });
  assert.deepEqual({ ...r.value.surface }, { width: 320, height: 200, dpr: 2, pixelWidth: 640, pixelHeight: 400 });
  const v = view(m.backend);
  assert.equal(v.generation, 2);
  assert.equal(v.lostGeneration, null);
  assert.equal(v.counters.recoveries, 1);
  assert.equal(v.resources.liveBytes, 640 * 400 * 4);
  assert.equal(m.control.stats().liveBytes, 640 * 400 * 4);
  assert.equal(m.backend.render(frameWith(50)).ok, true);
  assert.equal(m.backend.render(frameWith(51)).error.code, ErrorCode.BUDGET_EXCEEDED, 'the original budget still applies');
  assert.equal(recover(m.backend, 1).error.code, ErrorCode.BAD_STATE, 'a second recovery on a ready backend is refused');
  assert.equal(view(m.backend).generation, 2);
});

test('L-08 repeated loss/recovery cycles advance the generation and never leak', () => {
  const { backend, control } = ready();
  for (let cycle = 1; cycle <= 8; cycle++) {
    assert.equal(view(backend).generation, cycle);
    assert.equal(backend.render(frameWith(10 * cycle, 3, ['a', 'b', 'c'])).ok, true);
    assert.equal(view(backend).resources.liveCount, control.stats().liveCount);
    if (cycle % 2 === 0) control.loseDuringNextDraw();
    else control.loseDevice();
    assert.equal(backend.render(frameOf()).error.code, ErrorCode.DEVICE_LOST);
    assertNothingLive(backend, control);
    assert.equal(recover(backend, cycle - 1).error.reason, 'GENERATION_MISMATCH', 'an older generation cannot authorise recovery');
    control.restoreDevice();
    assert.equal(recover(backend, cycle).ok, true);
  }
  assert.equal(view(backend).counters.deviceLosses, 8);
  assert.equal(view(backend).counters.recoveries, 8);
  assert.equal(backend.dispose().value.leakedByDriver, 0);
  assertNothingLive(backend, control);
});

test('L-09 handles and driver contexts from a lost generation are unusable after recovery', () => {
  const captured = [];
  let lost = false;
  const driver = stubDriver({
    kind: 'spy',
    isLost: () => lost,
    open(ctx) { captured.push({ ctx, handle: ctx.alloc('probe', 64) }); },
    close() {},
  });
  const backend = new RendererBackend(driver);
  backend.init(CONFIG);
  lost = true;
  assert.equal(backend.render(frameOf()).error.code, ErrorCode.DEVICE_LOST);
  lost = false;
  assert.equal(recover(backend, 1).ok, true);
  const [old, fresh] = captured;
  assert.equal(old.handle.generation, 1);
  assert.equal(fresh.handle.generation, 2);
  const codeOf = (fn) => { try { fn(); return 'no error'; } catch (e) { return e instanceof ContractError ? `${e.code}:${e.reason}` : String(e); } };
  assert.equal(codeOf(() => old.ctx.alloc('probe', 1)), 'E_DEVICE_LOST:CONTEXT_REVOKED');
  assert.equal(codeOf(() => old.ctx.free(old.handle)), 'E_DEVICE_LOST:CONTEXT_REVOKED');
  assert.equal(codeOf(() => old.ctx.transient('probe', 1)), 'E_DEVICE_LOST:CONTEXT_REVOKED');
  assert.equal(codeOf(() => fresh.ctx.check(old.handle)), 'E_GENERATION_MISMATCH:DEVICE_GENERATION');
  assert.equal(codeOf(() => fresh.ctx.free(old.handle)), 'E_GENERATION_MISMATCH:DEVICE_GENERATION');
  assert.equal(codeOf(() => fresh.ctx.replace(old.handle, 10)), 'E_GENERATION_MISMATCH:DEVICE_GENERATION');
  assert.equal(codeOf(() => fresh.ctx.check(fresh.handle)), 'no error');
  assert.equal(view(backend).resources.liveCount, 1, 'the stale handle did not free the new resource');
});

test('L-10 an unexpected driver exception is isolated: E_INTERNAL, fail-closed to lost, device memory released, explicit recovery works', () => {
  const { backend, control } = ready();
  control.throwOnNextDraw(new RangeError('shader compiler exploded'));
  let r;
  assert.doesNotThrow(() => { r = backend.render(frameWith(20)); });
  assert.equal(r.error.code, ErrorCode.INTERNAL);
  assert.equal(r.error.reason, 'DRIVER_THREW');
  const v = view(backend);
  assert.equal(v.state, State.LOST);
  assert.equal(v.lossReason, 'DRIVER_FAULT');
  assert.equal(v.counters.framesDropped, 1);
  assertNothingLive(backend, control);
  assert.equal(control.stats().unknownFrees, 0);
  assert.equal(backend.render(frameOf()).error.code, ErrorCode.DEVICE_LOST, 'no silent restart');
  assert.equal(recover(backend, 1).ok, true);
  assert.equal(backend.render(frameOf()).ok, true);
});

test('L-11 whatever a driver throws (null, strings, hostile objects) still comes back as a Result', () => {
  const hostile = [null, undefined, 0, 'boom', Symbol('x'), {}, { toString() { throw new Error('nested'); } },
    new Proxy({}, { get() { throw new Error('trap'); }, getPrototypeOf() { throw new Error('trap'); } }),
    Object.create(null), new ContractError('E_NOT_A_REAL_CODE', 'X'), new ContractError(ErrorCode.STALE_HANDLE, 'DRIVER_BUG'), new ContractError(ErrorCode.DISPOSED, 'LIES')];
  for (const [i, thrown] of hostile.entries()) {
    for (const where of ['open', 'resize', 'draw', 'close', 'isLost']) {
      const backend = new RendererBackend(stubDriver({ [where]() { throw thrown; } }));
      const results = [];
      assert.doesNotThrow(() => {
        results.push(backend.init(CONFIG), backend.resize(10, 10, 1), backend.render(frameOf()), backend.inspect(), backend.capabilities(), backend.dispose(), backend.dispose());
      }, `throw #${i} in ${where}`);
      for (const r of results) assert.equal(isResult(r), true);
      assert.equal(view(backend).state, State.DISPOSED);
    }
  }
});

test('L-12 a driver that cannot tell whether its device is alive is treated as lost', () => {
  let broken = false;
  const backend = new RendererBackend(stubDriver({ isLost() { if (broken) throw new Error('cannot query device'); return false; } }));
  backend.init(CONFIG);
  assert.equal(backend.render(frameOf()).ok, true);
  broken = true;
  assert.equal(backend.render(frameOf()).error.code, ErrorCode.DEVICE_LOST);
  assert.equal(view(backend).state, State.LOST);
});

test('L-13 disposing a lost backend is final: no recovery afterwards', () => {
  const { backend, control } = ready();
  control.loseDevice();
  backend.inspect();
  assert.equal(backend.dispose().ok, true);
  control.restoreDevice();
  assert.equal(recover(backend, 1).error.code, ErrorCode.DISPOSED);
  assert.equal(view(backend).state, State.DISPOSED);
  assertNothingLive(backend, control);
});

test('L-14 host: frames are suppressed during loss and only the confirmed, generation-matched request recovers', () => {
  let control;
  const host = new RenderHost({ gl: () => { const m = createMockBackend('mock-webgl2'); control = m.control; return m.backend; } });
  host.select('gl', MOCK_CONFIG);
  assert.equal(host.present(frameOf()).ok, true);
  control.loseDevice();
  for (let i = 0; i < 25; i++) assert.equal(host.present(frameOf()).error.code, ErrorCode.DEVICE_LOST);
  control.restoreDevice();
  for (let i = 0; i < 25; i++) assert.equal(host.present(frameOf()).error.code, ErrorCode.DEVICE_LOST);
  let s = host.status();
  assert.equal(s.state, State.LOST);
  assert.equal(s.submitting, false);
  assert.equal(s.suppressedFrames, 50);
  assert.equal(s.lostGeneration, 1);
  assert.equal(control.stats().opens, 1, 'the host did not reopen the device on its own');
  for (const request of [undefined, null, {}, { lostGeneration: 1 }, { confirm: true, lostGeneration: 1 }, { confirm: 'yes', lostGeneration: 1 }]) {
    const r = host.requestRecovery(request);
    assert.equal(r.error.code, ErrorCode.RECOVERY_DENIED);
    assert.equal(r.error.reason, 'NOT_CONFIRMED');
  }
  assert.equal(host.requestRecovery({ confirm: RECOVERY_CONFIRMATION, lostGeneration: 7 }).error.reason, 'GENERATION_MISMATCH');
  assert.equal(host.status().state, State.LOST);
  const ok = host.requestRecovery({ confirm: RECOVERY_CONFIRMATION, lostGeneration: 1 });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.generation, 2);
  s = host.status();
  assert.equal(s.submitting, true);
  assert.equal(s.suppressedFrames, 0);
  assert.equal(host.present(frameOf()).ok, true);
  assert.equal(s.errors.length <= 32, true, 'the host error log is bounded');
  assert.equal(host.shutdown().value.leakedByDriver, 0);
  assert.equal(control.stats().liveCount, 0);
});
