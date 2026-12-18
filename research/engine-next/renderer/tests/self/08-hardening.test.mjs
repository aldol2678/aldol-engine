// SELF-TEST (same author as the implementation). Not independent verification.
// M0.1B RESOURCE & CONTRACT HARDENING. B-01..B-11 restate the six causes found by the independent
// review (F01..F07) in the author's own words; the reviewer's own tests are run separately and
// unmodified by tools/run-all.sh. B-12.. are further failure boundaries.
// Wherever a device is involved the test compares the ledger with the device object by object.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RendererBackend, RenderHost, ResourceTable, createMockBackend, createNullRenderer, createRenderFrame, encodeFrame,
  ErrorCode, State, ContractError, MOCK_PROFILES, RECOVERY_CONFIRMATION, ABANDON_CONFIRMATION, Scope, LEDGER_LIST_MAX, isErrorCode,
} from '../../src/index.mjs';
import { CONFIG, MOCK_CONFIG, frameOf, frameWith, baselineInput, stubDriver, isResult, assertDeepFrozenData, lcg, rawBytes, sha256 } from '../fixtures/helpers.mjs';
import { scriptedDevice, assertLedgerMatchesDevice, assertSettled } from '../fixtures/ledger.mjs';
import { runSim } from '../fixtures/synthetic-sim.mjs';

const view = (b) => b.inspect().value;
const errOf = (r) => (r.ok ? 'ok' : `${r.error.code}:${r.error.reason}`);
const codeOf = (fn) => { try { fn(); return 'no error'; } catch (e) { return e instanceof ContractError ? `${e.code}:${e.reason}` : `threw ${e}`; } };
const softFail = (code) => new ContractError(code, 'SCRIPTED', 'scripted driver failure');
const recover = (backend) => backend.init({ recovery: { explicit: true, lostGeneration: view(backend).lostGeneration } });

function stubWithDevice(overrides = {}) {
  const device = scriptedDevice();
  const backend = new RendererBackend(stubDriver({ deviceHooks: device.hooks, ...overrides }));
  return { backend, device };
}
// inspect() polls the device first, so the comparison is made on the state the host would see.
function reconcile(backend, device, label) {
  const v = view(backend);
  assertLedgerMatchesDevice(v.ledger, v.resources, device.objects(), label);
  assertSettled(v.resources, label);
  return v;
}
function reconcileMock(backend, control, label) {
  const v = view(backend);
  assertLedgerMatchesDevice(v.ledger, v.resources, control.liveObjects(), label);
  assertSettled(v.resources, label);
  return v;
}

// ---- F01 -------------------------------------------------------------------------------------

test('B-01 (F01) an unanswered liveness query is not a confirmed loss: cleanup goes through the device and is recorded', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  backend.init(MOCK_CONFIG);
  assert.equal(backend.render(frameOf()).ok, true);
  const before = control.stats();
  assert.equal(before.liveCount, 3, 'backbuffer and two meshes');
  control.failLivenessQueries(1);
  const v = reconcileMock(backend, control, 'uncertain loss');
  assert.equal(v.state, State.LOST);
  assert.equal(v.lossReason, 'DEVICE_STATE_UNKNOWN');
  assert.equal(v.lossConfirmed, false);
  assert.equal(control.stats().liveCount, 0, 'the device was asked to release everything, and did');
  assert.equal(control.stats().totalFrees - before.totalFrees, 3);
  assert.deepEqual({ ...v.lastCleanup }, { trigger: 'loss', deviceConfirmedGone: false, closeError: null, forcedCount: 3, forcedBytes: before.liveBytes, unreleasedCount: 0, unreleasedBytes: 0 });

  // contrast: the device itself reports the loss, so nothing is released through it
  const c = createMockBackend('mock-webgl2');
  c.backend.init(MOCK_CONFIG);
  c.backend.render(frameOf());
  const frees = c.control.stats().totalFrees;
  c.control.loseDevice();
  const cv = reconcileMock(c.backend, c.control, 'confirmed loss');
  assert.equal(cv.lossReason, 'DEVICE_REPORTED_LOSS');
  assert.equal(cv.lossConfirmed, true);
  assert.equal(cv.lastCleanup.deviceConfirmedGone, true);
  assert.equal(c.control.stats().totalFrees, frees);

  // only an exact boolean is an answer
  for (const answer of [undefined, null, 0, 1, 'false', {}, [], Promise.resolve(false)]) {
    const { backend: b, device } = stubWithDevice({ open(ctx) { ctx.alloc('buf', 64); }, isLost: () => answer });
    assert.equal(b.init(CONFIG).ok, true);
    assert.equal(device.live.size, 1);
    const sv = reconcile(b, device, `isLost() -> ${String(answer)}`);
    assert.equal(sv.state, State.LOST);
    assert.equal(sv.lossConfirmed, false);
    assert.equal(device.live.size, 0);
  }
  const alive = stubWithDevice({ open(ctx) { ctx.alloc('buf', 64); }, isLost: () => false });
  alive.backend.init(CONFIG);
  assert.equal(reconcile(alive.backend, alive.device, 'alive').state, State.READY);

  // a driver that throws E_DEVICE_LOST but has no way to confirm it: the device is still cleaned up
  const claim = stubWithDevice({ open(ctx) { ctx.alloc('buf', 64); }, draw() { throw new ContractError(ErrorCode.DEVICE_LOST, 'CLAIMED', 'driver says lost'); } });
  claim.backend.init(CONFIG);
  assert.equal(errOf(claim.backend.render(frameOf())), 'E_DEVICE_LOST:CLAIMED');
  const lv = reconcile(claim.backend, claim.device, 'claimed loss');
  assert.equal(lv.lossConfirmed, false);
  assert.equal(claim.device.live.size, 0);
});

test('B-02 (F01) after an uncertain loss a recovery is refused until the device positively reports being alive', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  backend.init(MOCK_CONFIG);
  control.failLivenessQueries(3);
  assert.equal(view(backend).state, State.LOST);
  const opens = control.stats().opens;
  for (let i = 0; i < 2; i++) {
    assert.equal(errOf(recover(backend)), 'E_RECOVERY_DENIED:DEVICE_STATE_UNKNOWN');
    const v = reconcileMock(backend, control, 'still unknown');
    assert.equal(v.state, State.LOST);
    assert.equal(control.stats().opens, opens, 'open() was not called');
    assert.equal(control.stats().liveCount, 0);
  }
  const ok = recover(backend);
  assert.equal(ok.ok, true);
  assert.equal(ok.value.generation, 2);
  assert.equal(reconcileMock(backend, control, 'recovered').lossConfirmed, null);

  // a device that says "lost" is not opened either, even if its probe claims support
  control.failLivenessQueries(1);
  assert.equal(view(backend).state, State.LOST);
  control.loseDevice();
  control.setProbe(() => ({ evidence: 'mock', features: MOCK_PROFILES['mock-webgl2'] }));
  assert.equal(errOf(recover(backend)), 'E_DEVICE_LOST:DEVICE_UNAVAILABLE');
  assert.equal(view(backend).state, State.LOST);
  control.restoreDevice();
  assert.equal(recover(backend).ok, true);
  assert.equal(backend.dispose().ok, true);
  assert.equal(control.stats().liveCount, 0);

  // the wrapper itself refuses: it does not rely on the driver noticing that its device is lost
  let lost = false;
  let stubOpens = 0;
  const stub = new RendererBackend(stubDriver({ open() { stubOpens++; }, isLost: () => lost }));
  assert.equal(stub.init(CONFIG).ok, true);
  lost = true;
  assert.equal(view(stub).state, State.LOST);
  assert.equal(view(stub).lossConfirmed, true);
  assert.equal(errOf(recover(stub)), 'E_DEVICE_LOST:DEVICE_UNAVAILABLE');
  assert.equal(stubOpens, 1, 'open() was not called on a device that reports lost');
  lost = false;
  assert.equal(recover(stub).ok, true);
  assert.equal(stubOpens, 2);
});

// ---- F02 / F07 -------------------------------------------------------------------------------

test('B-03 (F02) a release the device refuses is reported by dispose, stays in the ledger, can be retried, and the result can be asked for again', () => {
  const { backend, device } = stubWithDevice({ open(ctx) { ctx.alloc('mesh', 64); } }); // never freed by the driver
  backend.init(CONFIG);
  device.failFrees({ count: 2 });
  const first = backend.dispose();
  assert.equal(errOf(first), 'E_RELEASE_FAILED:UNRELEASED_DEVICE_RESOURCES');
  let v = reconcile(backend, device, 'after failed dispose');
  assert.equal(v.state, State.DISPOSED, 'dispose still completes');
  assert.deepEqual({ ...v.disposeReport }, { leakedByDriver: 1, leakedBytes: 64, closeError: null, unreleasedCount: 1, unreleasedBytes: 64, releaseRetries: 0 });
  assert.equal(v.ledger.length, 1);
  assert.equal(v.ledger[0].status, 'orphan');
  assert.equal(v.ledger[0].attempts, 1);
  assert.equal(device.live.size, 1, 'the device really still holds it');

  const second = backend.dispose(); // one retry, the device still refuses
  assert.equal(errOf(second), 'E_RELEASE_FAILED:UNRELEASED_DEVICE_RESOURCES');
  v = reconcile(backend, device, 'after failed retry');
  assert.equal(v.disposeReport.releaseRetries, 1);
  assert.equal(v.ledger[0].attempts, 2);

  const third = backend.dispose(); // the device lets go
  assert.equal(third.ok, true);
  assert.deepEqual({ ...third.value }, { alreadyDisposed: true, leakedByDriver: 1, leakedBytes: 64, closeError: null, unreleasedCount: 0, unreleasedBytes: 0, releaseRetries: 2 });
  assert.equal(device.live.size, 0);
  reconcile(backend, device, 'released');

  const calls = device.log.freeCalls;
  for (let i = 0; i < 3; i++) assert.deepEqual(backend.dispose().value, third.value, 'same result on every later call');
  assert.equal(device.log.freeCalls, calls, 'and no further device call once everything is released');
  assert.equal(device.log.unknownFrees, 0);
  assert.equal(backend.render(frameOf()).error.code, ErrorCode.DISPOSED);
  for (const r of [first, second, third]) { assert.ok(isResult(r)); assertDeepFrozenData(r); }
});

test('B-04 (F07) a release that fails inside close() is neither swallowed nor reported as a clean close', () => {
  for (const mode of ['throw', 'refuse']) {
    const { backend, control } = createMockBackend('mock-webgl2');
    backend.init(MOCK_CONFIG);
    backend.render(frameOf());
    control.failFrees({ skip: 1, count: 1, mode }); // the second release in close() fails
    const d = backend.dispose();
    assert.equal(errOf(d), 'E_RELEASE_FAILED:UNRELEASED_DEVICE_RESOURCES', mode);
    const v = reconcileMock(backend, control, `close with ${mode}`);
    assert.deepEqual({ ...v.disposeReport }, { leakedByDriver: 0, leakedBytes: 0, closeError: 'E_RELEASE_FAILED:DEVICE_FREE_FAILED', unreleasedCount: 1, unreleasedBytes: 1024, releaseRetries: 0 });
    assert.equal(control.stats().liveCount, 1, 'the driver went on releasing the rest');
    assert.equal(control.stats().failedFrees, 1);
    assert.equal(v.lastCleanup.trigger, 'dispose');
    assert.equal(v.counters.cleanupFaults, 1);
    assert.equal(backend.dispose().ok, true);
    assert.equal(control.stats().liveCount, 0);
    assert.equal(control.stats().totalAllocs, control.stats().totalFrees);
    assert.equal(control.stats().unknownFrees, 0);
  }
});

// ---- F03 -------------------------------------------------------------------------------------

test('B-05 (F03) replace: the device never holds more than the budget, for every old/new size in a small budget', () => {
  const BUDGET = 12;
  let swaps = 0;
  let peakRefusals = 0;
  for (const other of [0, 3]) {
    for (let old = 1; old <= BUDGET - other; old++) {
      for (let next = 1; next <= BUDGET + 2; next++) {
        const device = scriptedDevice();
        const table = new ResourceTable({ maxBytes: BUDGET, maxResources: 3 }, device.hooks);
        if (other > 0) table.alloc('buf', other);
        const h = table.alloc('buf', old);
        const expected = other + next > BUDGET ? 'E_BUDGET_EXCEEDED:RESOURCE_BYTES' : other + old + next > BUDGET ? 'E_BUDGET_EXCEEDED:RESOURCE_BYTES_PEAK' : 'no error';
        const label = `other=${other} old=${old} new=${next}`;
        assert.equal(codeOf(() => table.replace(h, next)), expected, label);
        assert.ok(device.peak() <= BUDGET, `${label}: device peak ${device.peak()}`);
        assert.equal(table.stats().peakBytes, device.peak(), `${label}: the ledger's peak is the device's peak`);
        if (expected === 'no error') {
          swaps++;
          assert.equal(device.held(), other + next, label);
          assert.equal(codeOf(() => table.check(h)), 'E_DOUBLE_FREE:ALREADY_FREED');
        } else {
          if (expected.endsWith('PEAK')) peakRefusals++;
          assert.equal(table.check(h).bytes, old, `${label}: the old resource is untouched`);
          assert.equal(device.held(), other + old, label);
        }
        assertLedgerMatchesDevice(table.ledger(), table.stats(), device.objects(), label);
      }
    }
  }
  assert.ok(swaps > 30 && peakRefusals > 30, `both outcomes exercised (${swaps} swaps, ${peakRefusals} peak refusals)`);

  // the object count has the same overlap
  const full = new ResourceTable({ maxBytes: 100, maxResources: 1 });
  const only = full.alloc('buf', 10);
  assert.equal(codeOf(() => full.replace(only, 20)), 'E_BUDGET_EXCEEDED:RESOURCE_COUNT_PEAK');
  assert.equal(full.check(only).bytes, 10);

  // negative control: the device-side tracker does see an overlap when one is forced on it
  const raw = scriptedDevice();
  raw.hooks.alloc('a', 'buf', 8);
  raw.hooks.alloc('b', 'buf', 8);
  raw.hooks.free('a');
  assert.equal(raw.peak(), 16);
});

test('B-06 (F03) backend: a resize whose old and new backing store do not fit together is refused and keeps the surface', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  const BUDGET = 2047;
  assert.equal(backend.init({ width: 16, height: 16, dpr: 1, acceptEvidence: ['mock'], budget: { maxBytes: BUDGET } }).ok, true); // 1024 bytes
  assert.equal(backend.resize(16, 15, 1).ok, true, '1024 + 960 fits');
  assert.equal(errOf(backend.resize(17, 16, 1)), 'E_BUDGET_EXCEEDED:RESOURCE_BYTES_PEAK', '960 + 1088 is one byte too many, although 1088 alone would fit');
  let v = reconcileMock(backend, control, 'after refused resize');
  assert.equal(v.state, State.READY);
  assert.deepEqual({ width: v.surface.width, height: v.surface.height }, { width: 16, height: 15 });
  assert.equal(v.resources.liveBytes, 960);
  assert.equal(errOf(backend.resize(16, 32, 1)), 'E_BUDGET_EXCEEDED:RESOURCE_BYTES', '2048 does not fit at all');
  assert.equal(backend.render(frameWith(0)).ok, true, 'the backend keeps working on the old surface');
  v = reconcileMock(backend, control, 'after render');
  assert.equal(v.counters.resizesRejected, 2);
  assert.ok(control.stats().peakBytes <= BUDGET, `device peak ${control.stats().peakBytes}`);
  assert.equal(v.resources.peakBytes, control.stats().peakBytes);
  assert.equal(backend.dispose().ok, true);
  assert.equal(control.stats().liveCount, 0);
});

test('B-07 (F03) host: no second backend while the previous one holds unreleased device objects; abandoning them is explicit and recorded', () => {
  const make = () => {
    const ref = { mock: null, nullStarts: 0 };
    const host = new RenderHost({
      gl: () => { ref.mock = createMockBackend('mock-webgl2'); return ref.mock.backend; },
      none: () => { ref.nullStarts++; return createNullRenderer(); },
    });
    assert.equal(host.select('gl', MOCK_CONFIG).ok, true);
    assert.equal(host.present(frameOf()).ok, true);
    return { host, ref };
  };

  // retry path
  {
    const { host, ref } = make();
    ref.mock.control.failFrees({ count: 99 });
    assert.equal(errOf(host.shutdown()), 'E_RELEASE_FAILED:UNRELEASED_DEVICE_RESOURCES');
    let s = host.status();
    assert.equal(s.backend, 'gl');
    assert.equal(s.state, State.DISPOSED);
    assert.equal(s.submitting, false);
    assert.equal(s.unreleasedCount, 3);
    assert.equal(s.unreleasedBytes, ref.mock.control.stats().liveBytes);
    assert.equal(errOf(host.select('none', CONFIG)), 'E_BAD_STATE:UNRELEASED_BACKEND');
    assert.equal(ref.nullStarts, 0, 'the other factory was not even called');
    assert.equal(host.present(frameOf()).error.code, ErrorCode.DISPOSED);
    assert.equal(host.shutdown().ok, false, 'a retry that fails again is still a failure');
    let hits = 0;
    for (const request of [{ abandonUnreleased: true }, { abandonUnreleased: 'yes' }, { get abandonUnreleased() { hits++; return ABANDON_CONFIRMATION; } }, [ABANDON_CONFIRMATION], ABANDON_CONFIRMATION, { abandonUnreleased: ABANDON_CONFIRMATION, extra: 1 }]) {
      assert.equal(host.shutdown(request).ok, false);
      assert.equal(host.status().backend, 'gl');
    }
    assert.equal(hits, 0, 'an accessor on the request is not run');
    ref.mock.control.failFrees({ count: 0 });
    const done = host.shutdown();
    assert.equal(done.ok, true);
    assert.equal(done.value.unreleasedCount, 0);
    assert.equal(ref.mock.control.stats().liveCount, 0);
    s = host.status();
    assert.equal(s.backend, null);
    assert.deepEqual([...s.abandoned], []);
    assert.equal(host.select('none', CONFIG).ok, true);
    assert.equal(ref.nullStarts, 1);
  }

  // explicit abandon
  {
    const { host, ref } = make();
    ref.mock.control.failFrees({ count: 99 });
    assert.equal(host.shutdown().ok, false);
    const bytes = ref.mock.control.stats().liveBytes;
    const gone = host.shutdown({ abandonUnreleased: ABANDON_CONFIRMATION });
    assert.equal(gone.ok, true);
    assert.deepEqual({ ...gone.value }, { abandoned: true, backend: 'gl', unreleasedCount: 3, unreleasedBytes: bytes });
    const s = host.status();
    assert.equal(s.backend, null);
    assert.deepEqual(s.abandoned.map((e) => ({ ...e })), [{ backend: 'gl', unreleasedCount: 3, unreleasedBytes: bytes }]);
    assert.equal(s.abandonedBytes, bytes);
    assert.equal(s.errors.at(-1).reason, 'ABANDONED_UNRELEASED');
    assert.equal(ref.mock.control.stats().liveCount, 3, 'abandoning releases nothing: the device still holds them');
    assert.equal(host.select('none', CONFIG).ok, true);
  }

  // a clean swap never overlaps: the first device is empty before the second one is asked for anything
  {
    const devices = [];
    const host = new RenderHost({ gl: () => { const m = createMockBackend('mock-webgl2'); devices.push(m.control); return m.backend; } });
    host.select('gl', MOCK_CONFIG);
    host.present(frameOf());
    assert.equal(errOf(host.select('gl', MOCK_CONFIG)), 'E_BAD_STATE:BACKEND_ACTIVE');
    assert.equal(devices.length, 1);
    assert.equal(host.shutdown().ok, true);
    assert.equal(devices[0].stats().liveCount, 0);
    host.select('gl', MOCK_CONFIG);
    assert.equal(devices.length, 2);
    assert.equal(devices[0].stats().liveBytes, 0);
    assert.equal(host.shutdown().ok, true);
  }

  // a failed start that leaves device objects behind is kept visible instead of being dropped
  {
    const device = scriptedDevice();
    const host = new RenderHost({
      bad: () => new RendererBackend(stubDriver({ deviceHooks: device.hooks, open(ctx) { ctx.alloc('buf', 64); throw new Error('open failed'); } })),
      none: () => createNullRenderer(),
    });
    device.failFrees({ count: 99 });
    assert.equal(errOf(host.select('bad', CONFIG)), 'E_RELEASE_FAILED:DEVICE_RELEASE_UNCONFIRMED');
    const s = host.status();
    assert.equal(s.backend, 'bad');
    assert.equal(s.unreleasedCount, 1);
    assert.equal(s.unreleasedBytes, 64);
    assert.ok(s.errors.some((e) => e.op === 'select.cleanup' && e.code === ErrorCode.RELEASE_FAILED));
    assert.equal(device.live.size, 1);
    assert.equal(errOf(host.select('none', CONFIG)), 'E_BAD_STATE:UNRELEASED_BACKEND');
    device.failFrees({ count: 0 });
    assert.equal(host.shutdown().ok, true);
    assert.equal(device.live.size, 0);
    assert.equal(host.select('none', CONFIG).ok, true);
  }
});

// ---- F04 -------------------------------------------------------------------------------------

test('B-08 (F04) only a frame that was really drawn renews the resize allowance; no kind of dropped frame does', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  backend.init({ ...MOCK_CONFIG, maxResizesPerFrame: 2, budget: { maxEntities: 4, maxEvents: 1 } });
  assert.equal(backend.resize(100, 100, 1).ok, true);
  assert.equal(backend.resize(101, 100, 1).ok, true);
  assert.equal(backend.resize(102, 100, 1).error.code, ErrorCode.RESIZE_STORM);
  const drops = [
    ['not a snapshot', () => backend.render({}), 'E_FRAME_NOT_SNAPSHOT:NOT_A_SNAPSHOT'],
    ['raw input instead of a snapshot', () => backend.render(baselineInput()), 'E_FRAME_NOT_SNAPSHOT:NOT_A_SNAPSHOT'],
    ['no argument', () => backend.render(), 'E_FRAME_NOT_SNAPSHOT:NOT_A_SNAPSHOT'],
    ['too many entities', () => backend.render(frameWith(5)), 'E_BUDGET_EXCEEDED:FRAME_ENTITIES'],
    ['too many events', () => backend.render(frameWith(1, 2)), 'E_BUDGET_EXCEEDED:FRAME_EVENTS'],
    ['device refuses an allocation', () => { control.failAllocs({ count: 1 }); return backend.render(frameWith(1)); }, 'E_ALLOC_FAILED:DEVICE_ALLOC_FAILED'],
  ];
  let since = 3;
  for (const [name, drop, expected] of drops) {
    assert.equal(errOf(drop()), expected, name);
    assert.equal(view(backend).state, State.READY, name);
    assert.equal(backend.resize(103, 100, 1).error.code, ErrorCode.RESIZE_STORM, `${name}: the storm is still in force`);
    since++;
    assert.equal(view(backend).resizesSinceLastFrame, since, name);
  }
  assert.deepEqual({ width: view(backend).surface.width }, { width: 101 });
  assert.equal(backend.render(frameWith(1)).ok, true);
  assert.equal(view(backend).resizesSinceLastFrame, 0);
  assert.equal(backend.resize(103, 100, 1).ok, true);
  assert.equal(backend.resize(104, 100, 1).ok, true);
  assert.equal(backend.resize(105, 100, 1).error.code, ErrorCode.RESIZE_STORM);

  // a recovered device starts with a fresh allowance (new device, surface restored from the config)
  control.loseDevice();
  assert.equal(view(backend).state, State.LOST);
  control.restoreDevice();
  assert.equal(recover(backend).ok, true);
  assert.equal(view(backend).resizesSinceLastFrame, 0);
  assert.equal(backend.resize(105, 100, 1).ok, true);
  reconcileMock(backend, control, 'end');
  assert.equal(backend.dispose().ok, true);

  const nul = createNullRenderer();
  nul.init({ ...CONFIG, maxResizesPerFrame: 1 });
  assert.equal(nul.resize(17, 16, 1).ok, true);
  assert.equal(nul.resize(18, 16, 1).error.code, ErrorCode.RESIZE_STORM);
  assert.equal(nul.render({}).ok, false);
  assert.equal(nul.resize(19, 16, 1).error.code, ErrorCode.RESIZE_STORM);
  assert.equal(nul.render(frameOf()).ok, true);
  assert.equal(nul.resize(19, 16, 1).ok, true);
});

// ---- F05 -------------------------------------------------------------------------------------

test('B-09 (F05) host-supplied data is read through property descriptors: no accessor is ever run', () => {
  let hits = 0;
  const withGetter = (base, index, value) => { const a = [...base]; Object.defineProperty(a, index, { get() { hits++; return value; }, enumerable: true, configurable: true }); return a; };
  class Sub extends Array {}
  const extra = ['mock']; extra.note = 1;
  const symbolic = ['mock']; symbolic[Symbol('s')] = 1;
  const lists = [
    [withGetter([], 0, 'mock'), 'ACCESSOR'],
    [withGetter(['mock'], 1, 'real'), 'ACCESSOR'],
    [extra, 'SHAPE'],
    [symbolic, 'SHAPE'],
    [[, 'mock'], 'SHAPE'], // eslint-disable-line no-sparse-arrays
    [new Array(2), 'SHAPE'],
    [Sub.from(['mock']), 'TYPE'],
    [{ 0: 'mock', length: 1 }, 'TYPE'],
    [['mock', 'mock', 'mock', 'mock'], 'TYPE'],
    ['mock', 'TYPE'],
    [['mock', 7], 'VALUE'],
    [['MOCK'], 'VALUE'],
  ];
  const { backend, control } = createMockBackend('mock-webgl2');
  for (const [list, reason] of lists) {
    assert.equal(errOf(backend.init({ ...MOCK_CONFIG, acceptEvidence: list })), `E_BAD_CONFIG:ACCEPT_EVIDENCE_${reason}`);
    assert.equal(view(backend).state, State.CREATED);
  }
  assert.equal(errOf(backend.init({ ...MOCK_CONFIG, requiredFeatures: withGetter([], 0, 'webgl2') })), 'E_BAD_CONFIG:REQUIRED_FEATURES_ACCESSOR');
  assert.equal(errOf(backend.init({ ...MOCK_CONFIG, requiredFeatures: withGetter(['webgl2'], 1, 'instancing') })), 'E_BAD_CONFIG:REQUIRED_FEATURES_ACCESSOR');
  assert.equal(control.stats().totalAllocs, 0);
  assert.equal(hits, 0, 'no element accessor was run');
  // positive control: ordinary arrays are accepted, duplicates included
  assert.equal(backend.init({ ...MOCK_CONFIG, acceptEvidence: ['mock', 'real', 'mock'], requiredFeatures: ['webgl2', 'webgl2'] }).ok, true);

  // recovery request, at the backend and at the host
  control.loseDevice();
  assert.equal(view(backend).state, State.LOST);
  control.restoreDevice();
  assert.equal(errOf(backend.init({ recovery: { get explicit() { hits++; return true; }, lostGeneration: 1 } })), 'E_RECOVERY_DENIED:RECOVERY_MALFORMED');
  let mock;
  const host = new RenderHost({ gl: () => { mock = createMockBackend('mock-webgl2'); return mock.backend; } });
  host.select('gl', MOCK_CONFIG);
  mock.control.loseDevice();
  host.present(frameOf());
  mock.control.restoreDevice();
  class Request { constructor() { this.confirm = RECOVERY_CONFIRMATION; this.lostGeneration = 1; } }
  for (const request of [{ get confirm() { hits++; return RECOVERY_CONFIRMATION; }, lostGeneration: 1 }, { confirm: RECOVERY_CONFIRMATION, get lostGeneration() { hits++; return 1; } }, new Request(), [RECOVERY_CONFIRMATION, 1], { confirm: RECOVERY_CONFIRMATION, lostGeneration: 1, more: true }]) {
    assert.equal(errOf(host.requestRecovery(request)), 'E_RECOVERY_DENIED:NOT_CONFIRMED');
    assert.equal(host.status().state, State.LOST);
  }
  assert.equal(host.requestRecovery({ confirm: RECOVERY_CONFIRMATION, lostGeneration: 1 }).ok, true, 'positive control');
  assert.throws(() => new RenderHost({ get gl() { hits++; return () => createNullRenderer(); } }), TypeError);

  // what a driver returns, and what a driver passes back as a handle
  const stats = { a: 1 };
  Object.defineProperty(stats, 'b', { get() { hits++; return 2; }, enumerable: true });
  const stub = new RendererBackend(stubDriver({ draw: () => stats }));
  stub.init(CONFIG);
  assert.deepEqual({ ...stub.render(frameOf()).value.stats }, { a: 1 });
  const table = new ResourceTable({ maxBytes: 10, maxResources: 1 });
  const real = table.alloc('buf', 1);
  const forged = { generation: real.generation, slot: real.slot, serial: real.serial };
  Object.defineProperty(forged, 'table', { get() { hits++; return real.table; }, enumerable: true });
  assert.equal(codeOf(() => table.free(forged)), 'E_STALE_HANDLE:FOREIGN_TABLE');
  assert.equal(table.stats().liveCount, 1);
  assert.equal(hits, 0, 'no accessor was run anywhere');
});

// ---- F06 -------------------------------------------------------------------------------------

test('B-10 (F06) a driver call is a transaction for allocations: uncommitted ones are rolled back when the call fails', () => {
  let mode = 'idle';
  let kept = null;
  let owned = [];
  const { backend, device } = stubWithDevice({
    draw(ctx) {
      if (mode === 'fail3') { ctx.alloc('mesh', 32); ctx.alloc('mesh', 32); ctx.alloc('mesh', 32); throw softFail(ErrorCode.ALLOC_FAILED); }
      if (mode === 'keep1') { ctx.alloc('mesh', 32); kept = ctx.commit(ctx.alloc('mesh', 48)); ctx.alloc('mesh', 32); throw softFail(ErrorCode.BUDGET_EXCEEDED); }
      if (mode === 'ok2') owned = [ctx.alloc('mesh', 8), ctx.alloc('mesh', 8)];
      if (mode === 'usekept') return { bytes: ctx.check(kept).bytes };
      if (mode === 'freeThenFail') { ctx.free(owned[0]); throw softFail(ErrorCode.ALLOC_FAILED); }
      if (mode === 'replaceOwnedThenFail') { owned[1] = ctx.replace(owned[1], 16); throw softFail(ErrorCode.ALLOC_FAILED); }
      if (mode === 'replacePendingThenFail') { ctx.replace(ctx.alloc('mesh', 8), 24); throw softFail(ErrorCode.ALLOC_FAILED); }
      return {};
    },
    resize(ctx) { ctx.alloc('scratch', 10); ctx.transient('tmp', 5); throw softFail(ErrorCode.ALLOC_FAILED); },
  });
  backend.init(CONFIG);

  mode = 'fail3';
  for (let i = 0; i < 3; i++) assert.equal(errOf(backend.render(frameOf())), 'E_ALLOC_FAILED:SCRIPTED');
  let v = reconcile(backend, device, 'fail3');
  assert.equal(device.live.size, 0, 'nine allocations of three failed frames are gone');
  assert.equal(v.state, State.READY, 'a refused allocation drops the frame, nothing more');
  assert.equal(v.resources.rolledBack, 9);
  assert.equal(v.counters.framesDropped, 3);

  mode = 'keep1';
  assert.equal(errOf(backend.render(frameOf())), 'E_BUDGET_EXCEEDED:SCRIPTED');
  v = reconcile(backend, device, 'keep1');
  assert.deepEqual(v.ledger.map((e) => [e.bytes, e.status]), [[48, 'committed']], 'only the allocation the driver committed survives');

  mode = 'ok2';
  assert.equal(backend.render(frameOf()).ok, true);
  v = reconcile(backend, device, 'ok2');
  assert.deepEqual(v.ledger.map((e) => e.status), ['committed', 'committed', 'committed'], 'a successful call commits its allocations');

  mode = 'usekept';
  assert.equal(backend.render(frameOf()).value.stats.bytes, 48, 'the committed handle is valid in later calls');

  mode = 'freeThenFail';
  assert.equal(errOf(backend.render(frameOf())), 'E_ALLOC_FAILED:SCRIPTED');
  v = reconcile(backend, device, 'freeThenFail');
  assert.equal(v.ledger.length, 2, 'a release made during a failed call is final');

  mode = 'replaceOwnedThenFail';
  assert.equal(errOf(backend.render(frameOf())), 'E_ALLOC_FAILED:SCRIPTED');
  v = reconcile(backend, device, 'replaceOwnedThenFail');
  assert.deepEqual(v.ledger.map((e) => [e.bytes, e.status]).sort((a, b) => a[0] - b[0]), [[16, 'committed'], [48, 'committed']], 'a swap of an owned resource is final too');

  mode = 'replacePendingThenFail';
  assert.equal(errOf(backend.render(frameOf())), 'E_ALLOC_FAILED:SCRIPTED');
  v = reconcile(backend, device, 'replacePendingThenFail');
  assert.equal(v.ledger.length, 2, 'a swapped pending allocation is still pending and is rolled back');

  const surface = v.surface;
  assert.equal(errOf(backend.resize(10, 10, 1)), 'E_ALLOC_FAILED:SCRIPTED');
  v = reconcile(backend, device, 'resize');
  assert.equal(v.ledger.length, 2, 'resize follows the same rule');
  assert.equal(v.surface, surface);
  assert.equal(v.state, State.READY);

  const d = backend.dispose();
  assert.equal(d.value.leakedByDriver, 2, 'what the stub committed and never freed is reported as its leak');
  assert.equal(device.live.size, 0);
  assert.equal(device.log.unknownFrees, 0);

  // a handle that was rolled back is dead: using it later is a driver fault and fails closed
  let ghost = null;
  let use = false;
  const g = stubWithDevice({ draw(ctx) { if (use) return { b: ctx.check(ghost).bytes }; ghost = ctx.alloc('mesh', 8); throw softFail(ErrorCode.ALLOC_FAILED); } });
  g.backend.init(CONFIG);
  g.backend.render(frameOf());
  use = true;
  assert.equal(errOf(g.backend.render(frameOf())), 'E_INTERNAL:DRIVER_FAULT:E_DOUBLE_FREE');
  assert.equal(reconcile(g.backend, g.device, 'ghost').state, State.LOST);

  // a transient cannot be turned into a kept allocation
  const t = stubWithDevice({ draw(ctx) { ctx.commit(ctx.transient('tmp', 4)); return {}; } });
  t.backend.init(CONFIG);
  assert.equal(errOf(t.backend.render(frameOf())), 'E_INTERNAL:DRIVER_FAULT:E_BAD_CONFIG');
  assert.equal(reconcile(t.backend, t.device, 'transient commit').state, State.LOST);
  assert.equal(t.device.live.size, 0);
});

test('B-11 (F06) mock mesh cache: entries committed before a refused allocation stay valid, owned and are released at close', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  backend.init(MOCK_CONFIG);
  const three = frameWith(3, 0, ['ka', 'kb', 'kc']);
  control.failAllocs({ skip: 2, count: 1 }); // instances ok, first mesh ok, second mesh refused
  assert.equal(errOf(backend.render(three)), 'E_ALLOC_FAILED:DEVICE_ALLOC_FAILED');
  let v = reconcileMock(backend, control, 'after refused mesh');
  assert.equal(v.state, State.READY);
  assert.deepEqual(v.ledger.map((e) => [e.kind, e.status]), [['backbuffer', 'committed'], ['mesh', 'committed']]);
  assert.equal(v.resources.rolledBack, 0);
  const allocs = control.stats().totalAllocs;
  const again = backend.render(three);
  assert.equal(again.ok, true);
  assert.equal(again.value.stats.meshesCached, 3);
  assert.equal(control.stats().totalAllocs - allocs, 3, 'instances plus the two missing meshes: the cached one was reused');
  v = reconcileMock(backend, control, 'after second frame');
  assert.equal(v.resources.liveCount, 4);
  const d = backend.dispose();
  assert.equal(d.ok, true);
  assert.equal(d.value.leakedByDriver, 0);
  assert.equal(control.stats().liveCount, 0);
  assert.equal(control.stats().totalAllocs, control.stats().totalFrees);
  assert.equal(control.stats().unknownFrees, 0);
});

// ---- further failure boundaries ----------------------------------------------------------------

test('B-12 a call-scoped release the device refuses turns a drawn frame into a reported failure, and blocks recovery until it is released', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  backend.init(MOCK_CONFIG);
  control.failFrees({ count: 1 });
  const r = backend.render(frameOf());
  assert.equal(errOf(r), 'E_RELEASE_FAILED:DEVICE_RELEASE_UNCONFIRMED');
  let v = reconcileMock(backend, control, 'after transient release failure');
  assert.equal(v.state, State.LOST);
  assert.equal(v.lossReason, 'RELEASE_FAILED');
  assert.equal(v.lossConfirmed, false);
  assert.deepEqual(v.ledger.map((e) => [e.kind, e.bytes, e.status]), [['instances', 96, 'orphan']]);
  assert.equal(v.counters.framesRendered, 0);
  assert.equal(v.counters.framesDropped, 1);
  assert.equal(v.lastFrame, null, 'no receipt is kept for a frame whose cleanup failed');
  assert.equal(control.stats().liveCount, 1);

  const opens = control.stats().opens;
  control.failFrees({ count: 2 });
  for (let i = 0; i < 2; i++) {
    assert.equal(errOf(recover(backend)), 'E_RECOVERY_DENIED:UNRELEASED_DEVICE_RESOURCES');
    v = reconcileMock(backend, control, 'recovery denied');
    assert.equal(v.state, State.LOST);
    assert.equal(control.stats().opens, opens);
  }
  assert.equal(v.ledger[0].attempts, 3);
  const d = stubDisposeProbe(backend, control);
  assert.equal(d, 'recovered');
});
// Split out so that B-12 reads top to bottom: the third attempt finds a device that lets go.
function stubDisposeProbe(backend, control) {
  const ok = recover(backend);
  assert.equal(ok.ok, true);
  const v = reconcileMock(backend, control, 'recovered');
  assert.equal(v.resources.orphanCount, 0);
  assert.equal(v.resources.orphansRecovered, 1);
  assert.equal(v.generation, 2);
  assert.equal(backend.render(frameOf()).ok, true);
  // the same failure while disposing a lost backend
  control.failFrees({ count: 1 });
  assert.equal(backend.render(frameOf()).ok, false);
  control.failFrees({ count: 1 });
  assert.equal(errOf(backend.dispose()), 'E_RELEASE_FAILED:UNRELEASED_DEVICE_RESOURCES');
  reconcileMock(backend, control, 'disposed with an orphan');
  assert.equal(backend.dispose().ok, true);
  assert.equal(control.stats().liveCount, 0);
  assert.equal(control.stats().unknownFrees, 0);
  return 'recovered';
}

test('B-13 a rollback the device refuses is reported as a release failure, not as the allocation failure that caused it', () => {
  const { backend, device } = stubWithDevice({ draw(ctx) { ctx.alloc('mesh', 32); throw softFail(ErrorCode.ALLOC_FAILED); } });
  backend.init(CONFIG);
  device.failFrees({ count: 1 });
  assert.equal(errOf(backend.render(frameOf())), 'E_RELEASE_FAILED:DEVICE_RELEASE_UNCONFIRMED');
  const v = reconcile(backend, device, 'rollback refused');
  assert.equal(v.state, State.LOST);
  assert.equal(v.lossReason, 'RELEASE_FAILED');
  assert.deepEqual(v.ledger.map((e) => [e.bytes, e.status]), [[32, 'orphan']]);
  assert.equal(device.live.size, 1);
  // a release failure the driver catches and hides is still noticed
  let h = null;
  const quiet = stubWithDevice({ open(ctx) { h = ctx.alloc('buf', 8); }, draw(ctx) { try { ctx.free(h); } catch { /* the driver swallows it */ } return {}; } });
  quiet.backend.init(CONFIG);
  quiet.device.failFrees({ count: 1 });
  assert.equal(errOf(quiet.backend.render(frameOf())), 'E_RELEASE_FAILED:DEVICE_RELEASE_UNCONFIRMED');
  assert.equal(reconcile(quiet.backend, quiet.device, 'swallowed by the driver').state, State.LOST);
});

test('B-14 ledger: one failed release does not stop the others; orphans are listed, counted against both budgets and retried', () => {
  const device = scriptedDevice();
  const table = new ResourceTable({ maxBytes: 100, maxResources: 6 }, device.hooks);
  const sizes = [10, 20, 30, 5, 5];
  for (const b of sizes) table.alloc('buf', b);
  device.failFrees({ skip: 1, count: 2 });
  assert.equal(table.releaseAll(), 5);
  assert.equal(device.log.freeCalls, 5, 'every release was attempted');
  let s = table.stats();
  assert.deepEqual([s.liveCount, s.orphanCount, s.orphanBytes, s.heldBytes, s.releaseFailures], [0, 2, 50, 50, 2]);
  assertLedgerMatchesDevice(table.ledger(), s, device.objects(), 'after releaseAll');
  assert.deepEqual(table.ledger().map((e) => [e.bytes, e.status, e.attempts]), [[20, 'orphan', 1], [30, 'orphan', 1]]);

  assert.equal(codeOf(() => table.alloc('buf', 51)), 'E_BUDGET_EXCEEDED:RESOURCE_BYTES', 'orphaned bytes are still device memory');
  const keep = [table.alloc('buf', 47)];
  for (let i = 0; i < 3; i++) keep.push(table.alloc('buf', 1));
  assert.equal(codeOf(() => table.alloc('buf', 1)), 'E_BUDGET_EXCEEDED:RESOURCE_COUNT', 'orphaned objects are still device objects');
  assert.ok(device.peak() <= 100);
  assertLedgerMatchesDevice(table.ledger(), table.stats(), device.objects(), 'budget with orphans');

  device.failFrees({ count: 1 });
  assert.deepEqual({ ...table.retryOrphans() }, { attempted: 2, released: 1, remaining: 1 });
  assert.deepEqual(table.ledger().filter((e) => e.status === 'orphan').map((e) => [e.bytes, e.attempts]), [[20, 2]]);
  assert.deepEqual({ ...table.retryOrphans() }, { attempted: 1, released: 1, remaining: 0 });
  assert.deepEqual({ ...table.retryOrphans() }, { attempted: 0, released: 0, remaining: 0 });
  s = table.stats();
  assert.deepEqual([s.orphanCount, s.orphanBytes, s.orphansRecovered, s.releaseRetries, s.retryFailures], [0, 0, 2, 3, 1]);
  assertLedgerMatchesDevice(table.ledger(), s, device.objects(), 'after retries');

  // free(): a refusal (exact false) is the same as a throw; the handle is retired exactly once
  for (const mode of ['throw', 'refuse']) {
    device.failFrees({ count: 1, mode });
    const h = keep.pop();
    assert.equal(codeOf(() => table.free(h)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED', mode);
    assert.equal(codeOf(() => table.free(h)), 'E_DOUBLE_FREE:ALREADY_FREED');
    assert.equal(codeOf(() => table.check(h)), 'E_DOUBLE_FREE:ALREADY_FREED');
    assertLedgerMatchesDevice(table.ledger(), table.stats(), device.objects(), `free ${mode}`);
  }
  assert.equal(table.stats().orphanCount, 2);
  // anything but an exact false confirms
  for (const answer of [undefined, null, 0, '', NaN, true, 'no']) {
    const t = new ResourceTable({ maxBytes: 10, maxResources: 1 }, { free: () => answer });
    t.free(t.alloc('buf', 1));
    assert.equal(t.stats().orphanCount, 0, String(answer));
  }
  const refusing = new ResourceTable({ maxBytes: 10, maxResources: 1 }, { free: () => false });
  assert.equal(codeOf(() => refusing.free(refusing.alloc('buf', 1))), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
  assert.equal(codeOf(() => refusing.alloc('buf', 1)), 'E_BUDGET_EXCEEDED:RESOURCE_COUNT');
  for (const hooks of [{ free: 1 }, { alloc: 'x' }, { free: null, alloc: {} }]) assert.equal(codeOf(() => new ResourceTable({ maxBytes: 1, maxResources: 1 }, hooks)), 'E_BAD_CONFIG:DEVICE_HOOKS');

  // replace(): the old object could not be released -> it is an orphan, the new one is live
  device.failFrees({ count: 1 });
  const before = keep[0];
  assert.equal(codeOf(() => table.replace(before, 3)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
  assert.equal(codeOf(() => table.check(before)), 'E_DOUBLE_FREE:ALREADY_FREED');
  assertLedgerMatchesDevice(table.ledger(), table.stats(), device.objects(), 'replace with a refused release');
  assert.equal(table.stats().orphanCount, 3);

  // orphans survive a generation bump and stay retryable under their old ids
  assert.equal(table.releaseAll() > 0, true);
  table.bumpGeneration();
  assertLedgerMatchesDevice(table.ledger(), table.stats(), device.objects(), 'after generation bump');
  assert.ok(table.ledger().every((e) => e.status === 'orphan' && e.id.includes('.g1.')));
  assert.equal(table.retryOrphans().remaining, 0);
  assert.equal(device.live.size, 0);
  assert.equal(device.log.unknownFrees, 0);

  // a device that confirmed its own loss holds nothing: orphans are dropped without a device call
  const d2 = scriptedDevice();
  const t2 = new ResourceTable({ maxBytes: 100, maxResources: 4 }, d2.hooks);
  t2.alloc('buf', 7);
  const gone = t2.alloc('buf', 9);
  d2.failFrees({ count: 1 });
  assert.equal(codeOf(() => t2.free(gone)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
  const calls = d2.log.freeCalls;
  assert.equal(t2.releaseAll({ deviceGone: true }), 1);
  assert.equal(d2.log.freeCalls, calls);
  assert.deepEqual([t2.stats().liveCount, t2.stats().orphanCount, t2.stats().orphansDroppedWithDevice], [0, 0, 1]);
  assert.deepEqual([...t2.ledger()], []);
});

test('B-15 ledger: scopes, settle and commit behave as documented, call by call', () => {
  const device = scriptedDevice();
  const table = new ResourceTable({ maxBytes: 1000, maxResources: 16 }, device.hooks);
  const kept = table.alloc('buf', 1); // default scope
  const p1 = table.alloc('buf', 2, Scope.PENDING);
  const p2 = table.alloc('buf', 3, Scope.PENDING);
  const t1 = table.alloc('buf', 4, Scope.TRANSIENT);
  assert.equal(codeOf(() => table.alloc('buf', 1, 'forever')), 'E_BAD_CONFIG:RESOURCE_SCOPE');
  assert.deepEqual([table.stats().pendingCount, table.stats().transientCount], [2, 1]);
  assert.deepEqual(table.ledger().map((e) => e.status), ['committed', 'pending', 'pending', 'transient']);
  assert.equal(table.commit(p1), p1);
  assert.equal(table.commit(kept), kept, 'committing an owned resource is a no-op');
  assert.equal(codeOf(() => table.commit(t1)), 'E_BAD_CONFIG:TRANSIENT_NOT_COMMITTABLE');
  assert.equal(table.check(p2).scope, 'pending');
  assert.deepEqual({ ...table.settle(true) }, { transientsFreed: 1, rolledBack: 1, committed: 0, unconfirmed: 0 });
  assert.deepEqual(table.ledger().map((e) => [e.bytes, e.status]), [[1, 'committed'], [2, 'committed']]);
  assert.equal(codeOf(() => table.commit(p2)), 'E_DOUBLE_FREE:ALREADY_FREED');
  assertLedgerMatchesDevice(table.ledger(), table.stats(), device.objects(), 'after failed settle');
  const p3 = table.alloc('buf', 5, Scope.PENDING);
  table.alloc('buf', 6, Scope.TRANSIENT);
  assert.deepEqual({ ...table.settle(false) }, { transientsFreed: 1, rolledBack: 0, committed: 1, unconfirmed: 0 });
  assert.equal(table.check(p3).scope, 'committed');
  assert.deepEqual({ ...table.settle(true) }, { transientsFreed: 0, rolledBack: 0, committed: 0, unconfirmed: 0 }, 'nothing call-scoped is left');
  // settle reports what the device refused and never throws
  table.alloc('buf', 7, Scope.TRANSIENT);
  table.alloc('buf', 8, Scope.PENDING);
  device.failFrees({ count: 2 });
  assert.deepEqual({ ...table.settle(true) }, { transientsFreed: 1, rolledBack: 1, committed: 0, unconfirmed: 2 });
  assert.deepEqual([table.stats().orphanCount, table.stats().orphanBytes, table.stats().pendingCount, table.stats().transientCount], [2, 15, 0, 0]);
  assertLedgerMatchesDevice(table.ledger(), table.stats(), device.objects(), 'after refused settle');
  // the list has a cap; the counts do not
  const big = new ResourceTable({ maxBytes: 5000, maxResources: 2000 });
  for (let i = 0; i < LEDGER_LIST_MAX; i++) big.alloc('buf', 1);
  assert.equal(big.ledger().length, LEDGER_LIST_MAX);
  big.alloc('buf', 1);
  assert.equal(big.ledger(), null);
  assert.equal(big.stats().liveCount, LEDGER_LIST_MAX + 1);
});

test('B-16 a failed open releases everything; what the device refuses blocks the next init until it is released', () => {
  let fail = true;
  let closeThrows = false;
  let opens = 0;
  const { backend, device } = stubWithDevice({
    open(ctx) { opens++; ctx.alloc('buf', 64); ctx.transient('tmp', 8); if (fail) throw new Error('open failed'); },
    close() { if (closeThrows) throw new Error('close failed'); },
  });
  assert.equal(errOf(backend.init(CONFIG)), 'E_INTERNAL:DRIVER_THREW');
  let v = reconcile(backend, device, 'clean failed open');
  assert.equal(v.state, State.CREATED);
  assert.equal(device.live.size, 0);
  assert.deepEqual({ ...v.lastCleanup }, { trigger: 'init-failure', deviceConfirmedGone: false, closeError: null, forcedCount: 2, forcedBytes: 72, unreleasedCount: 0, unreleasedBytes: 0 });

  device.failFrees({ count: 1 });
  closeThrows = true;
  assert.equal(errOf(backend.init(CONFIG)), 'E_RELEASE_FAILED:DEVICE_RELEASE_UNCONFIRMED');
  v = reconcile(backend, device, 'failed open with a refused release');
  assert.equal(v.state, State.CREATED);
  assert.deepEqual(v.ledger.map((e) => [e.bytes, e.status]), [[64, 'orphan']]);
  assert.equal(v.lastCleanup.closeError, 'Error: close failed', 'the close failure during cleanup is recorded too');
  assert.equal(v.counters.cleanupFaults, 1);
  closeThrows = false;

  device.failFrees({ count: 1 });
  const before = opens;
  assert.equal(errOf(backend.init(CONFIG)), 'E_RELEASE_FAILED:UNRELEASED_DEVICE_RESOURCES');
  assert.equal(opens, before, 'the driver is not opened while an earlier object is unreleased');
  reconcile(backend, device, 'init blocked');

  fail = false;
  assert.equal(backend.init(CONFIG).ok, true, 'the retry inside init released it');
  v = reconcile(backend, device, 'started');
  assert.deepEqual(v.ledger.map((e) => [e.bytes, e.status]), [[64, 'committed']]);
  assert.equal(backend.dispose().value.leakedByDriver, 1);
  assert.equal(device.live.size, 0);
  assert.equal(device.log.unknownFrees, 0);
});

test('B-17 a close() that throws while the backend goes lost is recorded, not dropped', () => {
  const { backend, device } = stubWithDevice({
    open(ctx) { ctx.alloc('buf', 16); },
    draw() { throw new Error('driver bug'); },
    close(_ctx, info) { if (info.deviceLost) throw new Error('close failed'); },
  });
  backend.init(CONFIG);
  assert.equal(errOf(backend.render(frameOf())), 'E_INTERNAL:DRIVER_THREW');
  const v = reconcile(backend, device, 'lost with a failing close');
  assert.equal(v.state, State.LOST);
  assert.deepEqual({ ...v.lastCleanup }, { trigger: 'loss', deviceConfirmedGone: false, closeError: 'Error: close failed', forcedCount: 1, forcedBytes: 16, unreleasedCount: 0, unreleasedBytes: 0 });
  assert.equal(v.counters.cleanupFaults, 1);
  assert.equal(device.live.size, 0, 'the forced release still happened');
});

test('B-18 the contract is synchronous: a driver that returns a thenable is refused, and its rejection cannot escape', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    for (const make of [() => Promise.resolve({ drawCalls: 1 }), () => Promise.reject(new Error('late failure')), () => ({ then(ok) { ok({}); } })]) {
      const drawn = stubWithDevice({ open(ctx) { ctx.alloc('buf', 8); }, draw: () => make() });
      drawn.backend.init(CONFIG);
      const r = drawn.backend.render(frameOf());
      assert.equal(errOf(r), 'E_INTERNAL:DRIVER_FAULT:E_INTERNAL');
      assert.match(r.error.message, /DRIVER_ASYNC_UNSUPPORTED/);
      assert.equal(reconcile(drawn.backend, drawn.device, 'async draw').state, State.LOST);
      assert.equal(drawn.device.live.size, 0);

      const resized = stubWithDevice({ resize: () => make() });
      resized.backend.init(CONFIG);
      assert.equal(errOf(resized.backend.resize(9, 9, 1)), 'E_INTERNAL:DRIVER_FAULT:E_INTERNAL');
      assert.equal(view(resized.backend).state, State.LOST);

      const opened = stubWithDevice({ open(ctx) { ctx.alloc('buf', 8); return make(); } });
      assert.equal(errOf(opened.backend.init(CONFIG)), 'E_INTERNAL:DRIVER_FAULT:E_INTERNAL');
      assert.equal(reconcile(opened.backend, opened.device, 'async open').state, State.CREATED);
      assert.equal(opened.device.live.size, 0);

      const closed = stubWithDevice({ close: () => make() });
      closed.backend.init(CONFIG);
      const d = closed.backend.dispose();
      assert.equal(d.ok, true);
      assert.equal(d.value.closeError, 'E_INTERNAL:DRIVER_ASYNC_UNSUPPORTED');

      const probed = stubWithDevice({ baseFeatures: ['surface'], probe: () => make() });
      assert.equal(probed.backend.capabilities().value.probeError, 'PROBE_ASYNC_UNSUPPORTED');
      assert.equal(probed.backend.init({ ...CONFIG, acceptEvidence: ['mock'] }).error.code, ErrorCode.CAPABILITY_UNKNOWN);

      const asked = stubWithDevice({ open(ctx) { ctx.alloc('buf', 8); }, isLost: () => make() });
      asked.backend.init(CONFIG);
      const av = reconcile(asked.backend, asked.device, 'async isLost');
      assert.equal(av.state, State.LOST);
      assert.equal(av.lossConfirmed, false);
    }
    // an ordinary object with a non-function "then" is just data
    const plain = new RendererBackend(stubDriver({ draw: () => ({ then: 3, n: 1 }) }));
    plain.init(CONFIG);
    assert.deepEqual({ ...plain.render(frameOf()).value.stats }, { then: 3, n: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, [], 'no rejection escaped the contract');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('B-19 composition errors are caught early: malformed device hooks and liveness queries are rejected at construction', () => {
  for (const deviceHooks of [1, 'hooks', { alloc: 1 }, { free: 'no' }, { alloc: () => true, free: {} }]) {
    assert.throws(() => new RendererBackend(stubDriver({ deviceHooks })), TypeError);
  }
  assert.throws(() => new RendererBackend(stubDriver({ isLost: true })), TypeError);
  for (const deviceHooks of [undefined, null, {}, { alloc: () => true }, { free: () => {} }]) {
    const b = new RendererBackend(stubDriver({ deviceHooks, open(ctx) { ctx.alloc('buf', 1); } }));
    assert.equal(b.init(CONFIG).ok, true);
    assert.equal(b.dispose().ok, true);
  }
  // the driver context is exactly this surface, and all of it dies with the context
  let captured = null;
  const { backend } = stubWithDevice({ open(ctx) { captured = ctx; } });
  backend.init(CONFIG);
  assert.deepEqual(Object.keys(captured).sort(), ['alloc', 'check', 'commit', 'free', 'generation', 'replace', 'transient']);
  assert.ok(Object.isFrozen(captured));
  backend.dispose();
  for (const call of [() => captured.alloc('buf', 1), () => captured.transient('buf', 1), () => captured.commit({}), () => captured.free({}), () => captured.replace({}, 1), () => captured.check({})]) {
    assert.equal(codeOf(call), 'E_DEVICE_LOST:CONTEXT_REVOKED');
  }
});

test('B-20 every new failure is a frozen Result with a known code, and inspect() stays plain frozen data', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  backend.init(MOCK_CONFIG);
  backend.render(frameOf());
  const results = [];
  control.failFrees({ count: 1 });
  results.push(backend.render(frameOf()));
  control.failFrees({ count: 1 });
  results.push(recover(backend));
  control.failLivenessQueries(1);
  results.push(recover(backend));
  results.push(recover(backend));
  assert.equal(backend.render(frameOf()).ok, true); // three device objects again
  control.failFrees({ skip: 1, count: 1 });
  results.push(backend.dispose());
  results.push(backend.dispose());
  assert.deepEqual(results.map(errOf), [
    'E_RELEASE_FAILED:DEVICE_RELEASE_UNCONFIRMED', 'E_RECOVERY_DENIED:UNRELEASED_DEVICE_RESOURCES', 'E_RECOVERY_DENIED:DEVICE_STATE_UNKNOWN', 'ok',
    'E_RELEASE_FAILED:UNRELEASED_DEVICE_RESOURCES', 'ok',
  ]);
  for (const r of results) {
    assert.ok(isResult(r));
    assertDeepFrozenData(r);
    if (!r.ok) assert.ok(isErrorCode(r.error.code));
  }
  const v = view(backend);
  assertDeepFrozenData(v);
  assert.deepEqual(Object.keys(v).sort(), ['backendKind', 'contractVersion', 'counters', 'disposeReport', 'generation', 'lastCleanup', 'lastError', 'lastFrame', 'ledger',
    'lossConfirmed', 'lossReason', 'lostGeneration', 'pendingOutstanding', 'resizesSinceLastFrame', 'resources', 'state', 'surface', 'transientsOutstanding']);
  assert.equal(control.stats().liveCount, 0);
});

test('B-21 20,000 scripted ledger operations with refused allocations and refused releases: ledger == device after every step', (t) => {
  const BUDGET = 2400;
  const device = scriptedDevice();
  let table = new ResourceTable({ maxBytes: BUDGET, maxResources: 24 }, device.hooks);
  const next = lcg(1218);
  let handles = [];
  const errors = {};
  const attempt = (fn) => {
    try { return fn(); } catch (e) {
      assert.ok(e instanceof ContractError, `only contract errors may be thrown, got ${e}`);
      assert.ok(isErrorCode(e.code));
      errors[`${e.code}:${e.reason}`] = (errors[`${e.code}:${e.reason}`] ?? 0) + 1;
      return null;
    }
  };
  const pick = () => handles[next() % handles.length];
  for (let step = 0; step < 20000; step++) {
    const op = next() % 100;
    if (op < 30) {
      const h = attempt(() => table.alloc('buf', 1 + (next() % 400), [Scope.COMMITTED, Scope.PENDING, Scope.TRANSIENT][next() % 3]));
      if (h) handles.push(h);
    } else if (op < 50 && handles.length) attempt(() => table.free(pick()));
    else if (op < 62 && handles.length) {
      const i = next() % handles.length;
      const h = attempt(() => table.replace(handles[i], 1 + (next() % 400)));
      if (h) handles[i] = h;
    } else if (op < 68 && handles.length) attempt(() => table.commit(pick()));
    else if (op < 80) {
      const report = table.settle(next() % 2 === 0);
      assert.deepEqual([table.stats().pendingCount, table.stats().transientCount], [0, 0]);
      assert.equal(typeof report.unconfirmed, 'number');
    } else if (op < 86) device.failFrees({ skip: next() % 3, count: 1 + (next() % 3), mode: next() % 2 ? 'throw' : 'refuse' });
    else if (op < 90) device.refuseAllocs(1 + (next() % 2));
    else if (op < 97) table.retryOrphans();
    else {
      table.releaseAll();
      if (next() % 2) table.bumpGeneration();
      handles = handles.slice(-4); // keep a few dead handles around to throw at the table
    }
    if (handles.length > 64) handles = handles.slice(-64);
    assertLedgerMatchesDevice(table.ledger(), table.stats(), device.objects(), `step ${step}`);
    assert.ok(device.peak() <= BUDGET, `step ${step}: device peak ${device.peak()}`);
    assert.equal(table.stats().peakBytes, device.peak(), `step ${step}: ledger peak equals device peak`);
    assert.ok(table.stats().liveCount + table.stats().orphanCount <= 24);
  }
  t.diagnostic(`B-21 thrown: ${JSON.stringify(errors)}`);
  t.diagnostic(`B-21 table: ${JSON.stringify(table.stats())}`);
  assert.equal(device.log.unknownFrees, 0, 'the ledger never asked the device to release something it does not hold');
  for (const expected of ['E_RELEASE_FAILED:DEVICE_FREE_FAILED', 'E_ALLOC_FAILED:DEVICE_ALLOC_FAILED', 'E_BUDGET_EXCEEDED:RESOURCE_BYTES', 'E_BUDGET_EXCEEDED:RESOURCE_BYTES_PEAK', 'E_DOUBLE_FREE:ALREADY_FREED', 'E_GENERATION_MISMATCH:DEVICE_GENERATION']) {
    assert.ok(errors[expected] > 5, `${expected} was exercised (${errors[expected] ?? 0})`);
  }
  assert.ok(table.stats().orphansRecovered > 50 && table.stats().rolledBack > 50, 'retries and rollbacks really happened');
  device.failFrees({ count: 0 });
  table.releaseAll();
  table.retryOrphans();
  assert.equal(device.live.size, 0);
  assertLedgerMatchesDevice(table.ledger(), table.stats(), device.objects(), 'end');
});

test('B-22 4,000-step scripted soak on the mock backend with allocation, release and liveness faults: ledger == device after every step', (t) => {
  const BUDGET = 8 * 1024 * 1024;
  const { backend, control } = createMockBackend('mock-webgl2');
  const config = { ...MOCK_CONFIG, maxResizesPerFrame: 1, budget: { maxBytes: BUDGET } };
  assert.equal(backend.init(config).ok, true);
  const next = lcg(20261218);
  const seen = {};
  let allowedUnknownFrees = 0; // releases of objects the device dropped on its own while they were quarantined
  let staleOrphans = false;
  for (let step = 0; step < 4000; step++) {
    const op = next() % 100;
    let r = null;
    if (op < 40) r = backend.render(frameWith(next() % 12, next() % 3, [`k${next() % 9}`, `k${next() % 9}`, 'z']));
    else if (op < 54) r = backend.resize(8 + (next() % 64), 8 + (next() % 64), 1);
    else if (op < 59) control.failAllocs({ skip: next() % 3, count: 1 });
    else if (op < 66) control.failFrees({ skip: next() % 3, count: 1 + (next() % 2), mode: next() % 2 ? 'throw' : 'refuse' });
    else if (op < 68) control.failLivenessQueries(1);
    else if (op < 70) {
      const orphans = backend.inspect().value.resources.orphanCount;
      control.loseDevice();
      if (orphans > 0) { staleOrphans = true; allowedUnknownFrees += orphans; }
    } else if (op < 78) control.restoreDevice();
    else if (op < 96) r = backend.inspect().value.state === State.LOST ? recover(backend) : backend.init(config);
    else r = backend.render({});
    if (r !== null) {
      assert.ok(isResult(r), `step ${step}`);
      seen[errOf(r)] = (seen[errOf(r)] ?? 0) + 1;
    }
    const v = view(backend);
    assert.ok(v.state === State.READY || v.state === State.LOST, `step ${step}`);
    assertSettled(v.resources, `step ${step}`);
    if (v.resources.orphanCount === 0) staleOrphans = false;
    if (!staleOrphans) assertLedgerMatchesDevice(v.ledger, v.resources, control.liveObjects(), `step ${step}`);
    else {
      // the device was really lost while objects were quarantined: it holds nothing the ledger does not list
      const listed = new Set(v.ledger.map((e) => e.id));
      for (const o of control.liveObjects()) assert.ok(listed.has(o.id), `step ${step}: device object ${o.id} is unknown to the ledger`);
    }
    assert.ok(control.stats().peakBytes <= BUDGET, `step ${step}`);
    assert.ok(control.stats().unknownFrees <= allowedUnknownFrees, `step ${step}: unexpected release of an unknown object`);
  }
  t.diagnostic(`B-22 results: ${JSON.stringify(seen)}`);
  t.diagnostic(`B-22 counters: ${JSON.stringify(view(backend).counters)}`);
  for (const expected of ['ok', 'E_RELEASE_FAILED:DEVICE_RELEASE_UNCONFIRMED', 'E_RECOVERY_DENIED:UNRELEASED_DEVICE_RESOURCES', 'E_RECOVERY_DENIED:DEVICE_STATE_UNKNOWN',
    'E_ALLOC_FAILED:DEVICE_ALLOC_FAILED', 'E_RESIZE_STORM:TOO_MANY_RESIZES_WITHOUT_RENDER', 'E_DEVICE_LOST:DEVICE_LOST', 'E_FRAME_NOT_SNAPSHOT:NOT_A_SNAPSHOT', 'E_BAD_STATE:ALREADY_INITIALIZED']) {
    assert.ok(seen[expected] > 0, `${expected} was exercised: ${JSON.stringify(seen)}`);
  }
  assert.ok(view(backend).counters.recoveries > 10, 'recoveries really happened');
  control.failFrees({ count: 0 });
  control.failAllocs({ count: 0 });
  let d = backend.dispose();
  for (let i = 0; i < 4 && !d.ok; i++) d = backend.dispose();
  assert.equal(d.ok, true);
  assert.equal(control.stats().liveCount, 0);
  assert.deepEqual([...view(backend).ledger], []);
});

test('B-23 release, rollback and liveness faults on the render side never change simulation hashes or input bytes', () => {
  const SEED = 2678;
  const TICKS = 400;
  const baseline = runSim({ seed: SEED, ticks: TICKS });
  const { backend, control } = createMockBackend('mock-webgl2');
  backend.init({ ...MOCK_CONFIG, maxResizesPerFrame: 2 });
  const codes = {};
  const run = runSim({
    seed: SEED,
    ticks: TICKS,
    afterStep: (sim, tick) => {
      const raw = sim.frameInput();
      const rawBefore = rawBytes(raw);
      const frame = createRenderFrame(raw).value;
      const frameBefore = sha256(encodeFrame(frame));
      if (tick % 37 === 0) control.failFrees({ skip: tick % 3, count: 1, mode: tick % 2 ? 'throw' : 'refuse' });
      if (tick % 53 === 0) control.failAllocs({ skip: 1, count: 1 });
      if (tick % 71 === 0) control.failLivenessQueries(1);
      if (tick % 11 === 0) for (let i = 0; i < 4; i++) backend.resize(64 + i + (tick % 50), 64, 1);
      if (tick % 5 === 0 && view(backend).state === State.LOST) recover(backend);
      const r = backend.render(frame);
      codes[errOf(r)] = (codes[errOf(r)] ?? 0) + 1;
      assert.equal(Buffer.compare(rawBytes(raw), rawBefore), 0, `tick ${tick}: raw input bytes changed`);
      assert.equal(sha256(encodeFrame(frame)), frameBefore, `tick ${tick}: snapshot bytes changed`);
    },
  });
  assert.deepEqual(run.hashes, baseline.hashes, 'every tick hash equals the run without a renderer');
  assert.ok(codes.ok > 100 && codes['E_RELEASE_FAILED:DEVICE_RELEASE_UNCONFIRMED'] > 0 && codes['E_DEVICE_LOST:DEVICE_LOST'] > 0, JSON.stringify(codes));
  // negative control: the comparison would notice a change
  assert.notDeepEqual(runSim({ seed: SEED + 1, ticks: TICKS }).hashes, baseline.hashes);
});
