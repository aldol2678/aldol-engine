// SELF-TEST (same author as the implementation). Not independent verification.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RendererBackend, ResourceTable, createMockBackend, ErrorCode, State, ContractError, MOCK_COSTS, SURFACE_LIMITS } from '../../src/index.mjs';
import { CONFIG, MOCK_CONFIG, frameOf, frameWith, stubDriver, leakyDriver, isResult, lcg } from '../fixtures/helpers.mjs';

const view = (b) => b.inspect().value;
const codeOf = (fn) => { try { fn(); return 'no error'; } catch (e) { return e instanceof ContractError ? `${e.code}:${e.reason}` : `threw ${e}`; } };

function trackedTable(budget = { maxBytes: 1000, maxResources: 4 }) {
  const device = new Map();
  let refuse = false;
  const table = new ResourceTable(budget, {
    alloc: (id, _kind, bytes) => { if (refuse) return false; device.set(id, bytes); return true; },
    free: (id) => { if (!device.delete(id)) throw new Error(`device free of unknown id ${id}`); },
  });
  return { table, device, refuse: (v) => { refuse = v; } };
}

test('R-01 byte and count budgets are enforced and a refused allocation changes nothing', () => {
  const { table, device } = trackedTable();
  const a = table.alloc('buf', 400);
  const b = table.alloc('buf', 600);
  const before = table.stats();
  assert.equal(codeOf(() => table.alloc('buf', 1)), 'E_BUDGET_EXCEEDED:RESOURCE_BYTES');
  assert.deepEqual({ ...table.stats(), budgetRejections: 0 }, { ...before, budgetRejections: 0 });
  assert.equal(table.stats().budgetRejections, 1);
  table.free(b);
  table.alloc('buf', 1); table.alloc('buf', 1); table.alloc('buf', 1);
  assert.equal(codeOf(() => table.alloc('buf', 1)), 'E_BUDGET_EXCEEDED:RESOURCE_COUNT');
  assert.equal(table.stats().liveCount, 4);
  assert.equal(table.stats().liveBytes, 403);
  assert.equal(table.stats().peakBytes, 1000);
  assert.equal(device.size, 4);
  assert.equal(table.check(a).bytes, 400);
});

test('R-02 a device that refuses yields E_ALLOC_FAILED with no bookkeeping change; one that throws leaves ownership unknown (M0.1D)', () => {
  const { table, device, refuse } = trackedTable();
  const keep = table.alloc('buf', 10);
  refuse(true);
  const before = table.stats();
  assert.equal(codeOf(() => table.alloc('buf', 10)), 'E_ALLOC_FAILED:DEVICE_ALLOC_FAILED');
  assert.equal(codeOf(() => table.replace(keep, 20)), 'E_ALLOC_FAILED:DEVICE_ALLOC_FAILED');
  assert.deepEqual({ ...table.stats(), failedAllocs: 0 }, { ...before, failedAllocs: 0 });
  assert.equal(table.stats().failedAllocs, 2);
  assert.equal(device.size, 1);
  assert.equal(table.check(keep).bytes, 10, 'the resource that failed to resize is intact');
  const throwing = new ResourceTable({ maxBytes: 10, maxResources: 1 }, { alloc() { throw new Error('driver crash'); } });
  // M0.1D (C-02): a throwing alloc hook may have placed the object before throwing. The reserved id is
  // quarantined as UNKNOWN and stays charged; it is not reported as "nothing happened".
  assert.equal(codeOf(() => throwing.alloc('buf', 1)), 'E_OWNERSHIP_UNKNOWN:DEVICE_ALLOC_OUTCOME_UNKNOWN');
  assert.equal(throwing.stats().liveCount, 0);
  assert.equal(throwing.stats().unknownCount, 1);
  assert.equal(throwing.stats().heldBytes, 1);
  assert.equal(throwing.stats().failedAllocs, 0);
  refuse(false);
  assert.equal(codeOf(() => table.alloc('buf', 10)), 'no error', 'allocation works again after the fault clears');
});

test('R-03 double free is detected and does not disturb accounting', () => {
  const { table, device } = trackedTable();
  const a = table.alloc('buf', 100);
  const b = table.alloc('buf', 50);
  table.free(a);
  const before = table.stats();
  for (let i = 0; i < 3; i++) assert.equal(codeOf(() => table.free(a)), 'E_DOUBLE_FREE:ALREADY_FREED');
  assert.equal(codeOf(() => table.check(a)), 'E_DOUBLE_FREE:ALREADY_FREED');
  assert.deepEqual(table.stats(), before);
  assert.equal(device.size, 1);
  assert.equal(table.check(b).bytes, 50);
});

test('R-04 stale, forged and foreign handles are rejected', () => {
  const { table } = trackedTable();
  const other = trackedTable().table;
  const real = table.alloc('buf', 10);
  const foreign = other.alloc('buf', 10);
  for (const junk of [null, undefined, 0, 'handle', 7n, Symbol('h')]) assert.equal(codeOf(() => table.free(junk)), 'E_STALE_HANDLE:NOT_A_HANDLE');
  assert.equal(codeOf(() => table.free({})), 'E_STALE_HANDLE:FOREIGN_TABLE');
  assert.equal(codeOf(() => table.free(foreign)), 'E_STALE_HANDLE:FOREIGN_TABLE');
  assert.equal(codeOf(() => table.free({ ...real, slot: 'x' })), 'E_STALE_HANDLE:MALFORMED_HANDLE');
  assert.equal(codeOf(() => table.free({ ...real, serial: 1.5 })), 'E_STALE_HANDLE:MALFORMED_HANDLE');
  assert.equal(codeOf(() => table.free({ ...real, slot: 99 })), 'E_STALE_HANDLE:UNKNOWN_SLOT');
  assert.equal(codeOf(() => table.free({ ...real, slot: -1 })), 'E_STALE_HANDLE:UNKNOWN_SLOT');
  assert.equal(codeOf(() => table.free({ ...real, serial: 0 })), 'E_STALE_HANDLE:UNKNOWN_SLOT');
  assert.equal(codeOf(() => table.free({ ...real, serial: 999 })), 'E_STALE_HANDLE:SLOT_REUSED');
  assert.equal(codeOf(() => table.free({ ...real, generation: 2 })), 'E_GENERATION_MISMATCH:DEVICE_GENERATION');
  assert.equal(table.stats().liveCount, 1, 'none of the bad handles freed the real resource');
  assert.equal(codeOf(() => table.free({ ...real })), 'no error', 'handles are plain data: an exact copy names the same resource');
  assert.equal(Object.isFrozen(real), true);
});

test('R-05 slot reuse (ABA) cannot be exploited with an old handle', () => {
  const { table } = trackedTable();
  const h1 = table.alloc('buf', 10);
  table.free(h1);
  const h2 = table.alloc('buf', 20);
  assert.equal(h2.slot, h1.slot, 'the slot was reused');
  assert.notEqual(h2.serial, h1.serial);
  assert.equal(codeOf(() => table.free(h1)), 'E_DOUBLE_FREE:ALREADY_FREED');
  assert.equal(table.check(h2).bytes, 20, 'the new owner of the slot is untouched');
  table.free(h2);
  const h3 = table.alloc('buf', 30);
  assert.equal(codeOf(() => table.free(h1)), 'E_STALE_HANDLE:SLOT_REUSED');
  assert.equal(codeOf(() => table.free(h2)), 'E_DOUBLE_FREE:ALREADY_FREED');
  assert.equal(table.check(h3).bytes, 30);
  assert.equal(table.stats().liveCount, 1);
});

test('R-06 a generation bump invalidates every old handle and is refused while resources are live', () => {
  const { table, device } = trackedTable();
  const h = table.alloc('buf', 10);
  assert.equal(codeOf(() => table.bumpGeneration()), 'E_INTERNAL:GENERATION_BUMP_WITH_LIVE');
  assert.equal(table.releaseAll(), 1);
  assert.equal(device.size, 0);
  assert.equal(codeOf(() => table.free(h)), 'E_STALE_HANDLE:UNKNOWN_SLOT');
  assert.equal(table.bumpGeneration(), 2);
  assert.equal(codeOf(() => table.free(h)), 'E_GENERATION_MISMATCH:DEVICE_GENERATION');
  assert.equal(codeOf(() => table.check(h)), 'E_GENERATION_MISMATCH:DEVICE_GENERATION');
  const h2 = table.alloc('buf', 10);
  assert.equal(h2.generation, 2);
  assert.equal(table.releaseAll({ deviceGone: true }), 1);
  assert.equal(device.size, 1, 'deviceGone skips device hooks (the device already dropped its objects)');
});

test('R-07 replace is atomic: success swaps, failure leaves the old resource exactly as it was', () => {
  const { table, device } = trackedTable({ maxBytes: 100, maxResources: 2 });
  const h = table.alloc('buf', 60);
  assert.equal(codeOf(() => table.replace(h, 101)), 'E_BUDGET_EXCEEDED:RESOURCE_BYTES');
  assert.equal(table.check(h).bytes, 60);
  // M0.1B (F03): old and new coexist during the swap, so 60 + 100 does not fit a budget of 100
  // even though 100 alone would. M0.1 accepted this and let the device hold 160 bytes for a moment.
  assert.equal(codeOf(() => table.replace(h, 100)), 'E_BUDGET_EXCEEDED:RESOURCE_BYTES_PEAK');
  assert.equal(codeOf(() => table.replace(h, 41)), 'E_BUDGET_EXCEEDED:RESOURCE_BYTES_PEAK');
  assert.equal(table.check(h).bytes, 60);
  assert.deepEqual([...device.values()], [60], 'a refused swap never reached the device');
  const h2 = table.replace(h, 40);
  assert.equal(table.stats().liveCount, 1);
  assert.equal(table.stats().liveBytes, 40);
  assert.equal(table.stats().peakBytes, 100, 'the overlap of 60 + 40 is counted as device memory');
  assert.equal(device.size, 1);
  assert.deepEqual([...device.values()], [40]);
  assert.equal(codeOf(() => table.check(h)), 'E_DOUBLE_FREE:ALREADY_FREED');
  assert.equal(codeOf(() => table.replace(h, 10)), 'E_DOUBLE_FREE:ALREADY_FREED');
  assert.equal(table.check(h2).bytes, 40);
  assert.equal(codeOf(() => table.replace(h2, 0)), 'E_BAD_CONFIG:RESOURCE_BYTES');
});

test('R-08 invalid allocation requests and budgets are rejected up front', () => {
  const { table } = trackedTable();
  for (const kind of ['', 'Buf', 'has space', 5, null, 'x'.repeat(33)]) assert.equal(codeOf(() => table.alloc(kind, 1)), 'E_BAD_CONFIG:RESOURCE_KIND');
  for (const bytes of [0, -1, 1.5, NaN, Infinity, '8', null, 2 ** 53]) assert.equal(codeOf(() => table.alloc('buf', bytes)), 'E_BAD_CONFIG:RESOURCE_BYTES');
  assert.equal(table.stats().liveCount, 0);
  for (const budget of [undefined, null, {}, { maxBytes: 0, maxResources: 1 }, { maxBytes: 2 ** 31, maxResources: 1 }, { maxBytes: 1.5, maxResources: 1 }]) {
    assert.equal(codeOf(() => new ResourceTable(budget)), 'E_BAD_CONFIG:BUDGET_MAX_BYTES');
  }
  for (const maxResources of [0, -1, 65537, 1.5, '4']) assert.equal(codeOf(() => new ResourceTable({ maxBytes: 1, maxResources })), 'E_BAD_CONFIG:BUDGET_MAX_RESOURCES');
});

test('R-09 20,000 scripted table operations: bookkeeping always equals the device-side live set', () => {
  const { table, device, refuse } = trackedTable({ maxBytes: 50000, maxResources: 64 });
  const next = lcg(2678);
  const live = [];
  const dead = [];
  let errors = 0;
  for (let step = 0; step < 20000; step++) {
    const op = next() % 100;
    refuse(next() % 50 === 0);
    try {
      if (op < 45) live.push(table.alloc('buf', 1 + (next() % 3000)));
      else if (op < 75 && live.length > 0) { const h = live.splice(next() % live.length, 1)[0]; table.free(h); dead.push(h); }
      else if (op < 88 && live.length > 0) { const i = next() % live.length; const old = live[i]; live[i] = table.replace(old, 1 + (next() % 3000)); dead.push(old); }
      else if (op < 96 && dead.length > 0) table.free(dead[next() % dead.length]); // must always fail
      else if (op === 99) { table.releaseAll(); dead.push(...live.splice(0)); }
    } catch (e) {
      assert.ok(e instanceof ContractError, `step ${step}: ${e}`);
      errors++;
    }
    const s = table.stats();
    assert.equal(s.liveCount, live.length, `step ${step}`);
    assert.equal(s.liveCount, device.size, `step ${step}`);
    assert.ok(s.liveBytes <= s.maxBytes && s.liveCount <= s.maxResources);
    if (step % 500 === 0) {
      let bytes = 0;
      for (const b of device.values()) bytes += b;
      assert.equal(s.liveBytes, bytes);
      for (const h of live) table.check(h);
    }
  }
  assert.ok(errors > 1000, 'the script really exercised failure paths');
  table.releaseAll();
  assert.equal(device.size, 0);
});

test('R-10 allocation failure during init leaves the backend created, with nothing allocated, and retryable', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  control.failAllocs({ count: 1 });
  const r = backend.init(MOCK_CONFIG);
  assert.equal(r.error.code, ErrorCode.ALLOC_FAILED);
  assert.equal(view(backend).state, State.CREATED);
  assert.equal(view(backend).resources.liveCount, 0);
  assert.equal(control.stats().liveCount, 0);
  assert.equal(backend.render(frameOf()).error.code, ErrorCode.BAD_STATE);
  assert.equal(backend.init(MOCK_CONFIG).ok, true);
  assert.equal(view(backend).generation, 1);
});

test('R-11 a budget too small for the surface refuses init with E_BUDGET_EXCEEDED', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  const r = backend.init({ ...MOCK_CONFIG, budget: { maxBytes: 640 * 360 * 4 - 1 } });
  assert.equal(r.error.code, ErrorCode.BUDGET_EXCEEDED);
  assert.equal(view(backend).state, State.CREATED);
  assert.equal(control.stats().liveCount, 0);
  assert.equal(backend.init({ ...MOCK_CONFIG, budget: { maxBytes: 640 * 360 * 4 } }).ok, true, 'the exact size fits');
  assert.equal(backend.render(frameOf()).error.code, ErrorCode.BUDGET_EXCEEDED, 'no room left for per-frame data: the frame is dropped, not the backend');
  assert.equal(view(backend).state, State.READY);
});

test('R-12 allocation failure during render drops only that frame and leaks nothing', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  backend.init(MOCK_CONFIG);
  for (const skip of [0, 1, 2]) { // fail the instance buffer, then the first mesh, then the second mesh
    const before = view(backend);
    control.failAllocs({ skip, count: 1 });
    const r = backend.render(frameWith(30, 0, [`k${skip}a`, `k${skip}b`, `k${skip}c`]));
    assert.equal(r.error.code, ErrorCode.ALLOC_FAILED, `skip ${skip}`);
    const after = view(backend);
    assert.equal(after.state, State.READY);
    assert.equal(after.counters.framesDropped, before.counters.framesDropped + 1);
    assert.equal(after.counters.framesRendered, before.counters.framesRendered);
    assert.equal(after.transientsOutstanding, 0);
    assert.equal(after.resources.liveCount, control.stats().liveCount, 'table and device agree');
    assert.equal(after.resources.liveBytes, control.stats().liveBytes);
    assert.equal(after.resources.liveCount, before.resources.liveCount + Math.max(0, skip - 1), 'only meshes cached before the failure remain');
    assert.equal(backend.render(frameWith(30, 0, [`k${skip}a`, `k${skip}b`, `k${skip}c`])).ok, true, 'the next frame renders');
  }
  assert.equal(backend.dispose().value.leakedByDriver, 0);
  assert.equal(control.stats().liveCount, 0);
  assert.equal(control.stats().totalAllocs, control.stats().totalFrees);
});

test('R-13 frames above the backend budget are dropped before the driver sees them', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  backend.init({ ...MOCK_CONFIG, budget: { maxEntities: 10, maxEvents: 2 } });
  assert.equal(backend.render(frameWith(10, 2)).ok, true);
  const draws = control.stats().draws;
  const e = backend.render(frameWith(11, 0));
  assert.equal(e.error.code, ErrorCode.BUDGET_EXCEEDED);
  assert.equal(e.error.reason, 'FRAME_ENTITIES');
  const v = backend.render(frameWith(1, 3));
  assert.equal(v.error.reason, 'FRAME_EVENTS');
  assert.equal(control.stats().draws, draws);
  assert.equal(view(backend).state, State.READY);
  assert.equal(view(backend).counters.framesDropped, 2);
  const zero = createMockBackend('mock-webgl2');
  zero.backend.init({ ...MOCK_CONFIG, budget: { maxEntities: 0, maxEvents: 0 } });
  assert.equal(zero.backend.render(frameWith(0, 0)).ok, true);
  assert.equal(zero.backend.render(frameWith(1, 0)).error.code, ErrorCode.BUDGET_EXCEEDED);
});

test('R-14 the mock mesh cache is bounded and an impossible frame is dropped, not fatal', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  backend.init(MOCK_CONFIG);
  for (let round = 0; round < 40; round++) {
    const kinds = Array.from({ length: 10 }, (_, k) => `kind-${round}-${k}`);
    assert.equal(backend.render(frameWith(10, 0, kinds)).ok, true);
    const v = view(backend);
    assert.ok(v.resources.liveCount <= 1 + MOCK_COSTS.meshCacheMax, `round ${round}: ${v.resources.liveCount}`);
    assert.equal(v.resources.liveCount, control.stats().liveCount);
  }
  const tooMany = Array.from({ length: MOCK_COSTS.meshCacheMax + 1 }, (_, k) => `wide-${k}`);
  const r = backend.render(frameWith(tooMany.length, 0, tooMany));
  assert.equal(r.error.code, ErrorCode.BUDGET_EXCEEDED);
  assert.equal(r.error.reason, 'MESH_CACHE');
  assert.equal(view(backend).state, State.READY);
  assert.equal(view(backend).transientsOutstanding, 0);
  assert.equal(backend.render(frameOf()).ok, true);
  backend.dispose();
  assert.equal(control.stats().liveCount, 0);
});

test('R-15 resize swaps exactly one backing store; an unchanged size is a no-op', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  backend.init(MOCK_CONFIG);
  const sizes = [[800, 600, 1], [800, 600, 2], [1, 1, 0.25], [1920, 1080, 1.5], [333, 777, 1.25], [640, 360, 1]];
  for (const [w, h, dpr] of sizes) {
    const r = backend.resize(w, h, dpr);
    assert.equal(r.ok, true);
    assert.equal(r.value.changed, true);
    const pw = Math.max(1, Math.floor(w * dpr));
    const ph = Math.max(1, Math.floor(h * dpr));
    assert.deepEqual({ ...r.value.surface }, { width: w, height: h, dpr, pixelWidth: pw, pixelHeight: ph });
    assert.equal(view(backend).resources.liveCount, 1);
    assert.equal(view(backend).resources.liveBytes, pw * ph * 4);
    assert.equal(control.stats().liveBytes, pw * ph * 4);
    assert.equal(control.stats().liveCount, 1);
    backend.render(frameWith(0));
  }
  const allocs = control.stats().totalAllocs;
  const same = backend.resize(640, 360, 1);
  assert.equal(same.value.changed, false);
  assert.equal(control.stats().totalAllocs, allocs, 'no reallocation for an identical size');
});

test('R-16 abnormal sizes and device pixel ratios are rejected and leave the surface untouched', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  backend.init(MOCK_CONFIG);
  const cases = [
    [[0, 100, 1], 'WIDTH_RANGE'], [[-1, 100, 1], 'WIDTH_RANGE'], [[16385, 100, 1], 'WIDTH_RANGE'], [[1e12, 100, 1], 'WIDTH_RANGE'],
    [[1.5, 100, 1], 'WIDTH_NOT_INTEGER'], [[NaN, 100, 1], 'WIDTH_NONFINITE'], [[Infinity, 100, 1], 'WIDTH_NONFINITE'],
    [['640', 100, 1], 'WIDTH_TYPE'], [[null, 100, 1], 'WIDTH_TYPE'], [[undefined, 100, 1], 'WIDTH_TYPE'], [[640n, 100, 1], 'WIDTH_TYPE'],
    [[100, 0, 1], 'HEIGHT_RANGE'], [[100, -5, 1], 'HEIGHT_RANGE'], [[100, 16385, 1], 'HEIGHT_RANGE'], [[100, 0.5, 1], 'HEIGHT_NOT_INTEGER'], [[100, NaN, 1], 'HEIGHT_NONFINITE'],
    [[100, 100, 0], 'DPR_RANGE'], [[100, 100, -1], 'DPR_RANGE'], [[100, 100, 0.2499], 'DPR_RANGE'], [[100, 100, 8.0001], 'DPR_RANGE'], [[100, 100, 1e9], 'DPR_RANGE'],
    [[100, 100, NaN], 'DPR_NONFINITE'], [[100, 100, Infinity], 'DPR_NONFINITE'], [[100, 100, -Infinity], 'DPR_NONFINITE'],
    [[100, 100, '2'], 'DPR_TYPE'], [[100, 100, null], 'DPR_TYPE'], [[100, 100, undefined], 'DPR_TYPE'], [[100, 100, { valueOf: () => 1 }], 'DPR_TYPE'], [[100, '100', 1], 'HEIGHT_TYPE'],
    [[16384, 16384, 1], 'PIXEL_LIMIT'], [[8192, 8193, 1], 'PIXEL_LIMIT'], [[4096, 4096, 8], 'PIXEL_LIMIT'], [[16384, 1, 2], 'PIXEL_LIMIT'],
  ];
  const before = view(backend);
  const deviceBefore = control.stats();
  for (const [args, reason] of cases) {
    const r = backend.resize(...args);
    assert.equal(r.ok, false, reason);
    assert.equal(r.error.code, ErrorCode.BAD_RESIZE, `${args.map(String)} -> ${r.error.code}`);
    assert.equal(r.error.reason, reason, String(args.map(String)));
  }
  assert.ok(cases.length < 64, 'stays below the default storm limit, so no render is needed in between');
  const after = view(backend);
  assert.deepEqual(after.surface, before.surface);
  assert.equal(after.resources.liveBytes, before.resources.liveBytes);
  assert.equal(after.state, State.READY);
  assert.equal(after.counters.resizesRejected, cases.length);
  assert.equal(control.stats().totalAllocs, deviceBefore.totalAllocs, 'rejected resizes never reach the device');
  const max = backend.resize(8192, 8192, 1); // exactly at the pixel limit, but above this backend's byte budget
  assert.equal(SURFACE_LIMITS.maxPixels, 8192 * 8192);
  assert.equal(max.error.code, ErrorCode.BUDGET_EXCEEDED);
  assert.deepEqual(view(backend).surface, before.surface);
});

test('R-17 a resize storm is cut off, costs at most the configured number of reallocations, and clears on the next rendered frame', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  backend.init({ ...MOCK_CONFIG, maxResizesPerFrame: 8 });
  const allocs0 = control.stats().totalAllocs;
  let accepted = 0;
  let storm = 0;
  for (let i = 0; i < 10000; i++) {
    const r = backend.resize(100 + (i % 500), 100 + (i % 300), 1);
    if (r.ok) accepted++;
    else {
      assert.equal(r.error.code, ErrorCode.RESIZE_STORM);
      assert.equal(r.error.reason, 'TOO_MANY_RESIZES_WITHOUT_RENDER');
      storm++;
    }
  }
  assert.equal(accepted, 8);
  assert.equal(storm, 9992);
  assert.equal(control.stats().totalAllocs - allocs0, 8, 'reallocations are bounded by the per-frame limit');
  let v = view(backend);
  assert.deepEqual({ width: v.surface.width, height: v.surface.height }, { width: 107, height: 107 }, 'the last accepted size stays in force');
  assert.equal(v.resources.liveCount, 1);
  assert.equal(v.resources.liveBytes, 107 * 107 * 4);
  assert.equal(control.stats().liveCount, 1);
  assert.equal(v.state, State.READY);
  assert.equal(backend.resize(50, 50, NaN).error.code, ErrorCode.RESIZE_STORM, 'during a storm even invalid requests are answered with the storm code');
  assert.equal(backend.render(frameOf()).ok, true);
  for (let i = 0; i < 8; i++) assert.equal(backend.resize(200 + i, 200, 1).ok, true);
  assert.equal(backend.resize(300, 200, 1).error.code, ErrorCode.RESIZE_STORM);
  // M0.1B (F04): M0.1 let ANY render call, even a rejected one, renew the allowance, and this test
  // pinned that. Only a frame that was really drawn renews it now.
  assert.equal(backend.render({}).error.code, ErrorCode.FRAME_NOT_SNAPSHOT);
  assert.equal(backend.resize(300, 200, 1).error.code, ErrorCode.RESIZE_STORM, 'a rejected frame is not a frame boundary');
  assert.equal(backend.render(frameOf()).ok, true);
  assert.equal(backend.resize(300, 200, 1).ok, true, 'a rendered frame is');
  backend.dispose();
  assert.equal(control.stats().liveCount, 0);
  assert.equal(control.stats().totalAllocs, control.stats().totalFrees);
});

test('R-18 a failed resize (device refusal or budget) keeps the previous surface and backing store', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  backend.init({ ...MOCK_CONFIG, budget: { maxBytes: 4 * 1024 * 1024 } });
  const before = view(backend);
  control.failAllocs({ count: 1 });
  assert.equal(backend.resize(800, 600, 1).error.code, ErrorCode.ALLOC_FAILED);
  assert.equal(backend.resize(2000, 2000, 1).error.code, ErrorCode.BUDGET_EXCEEDED);
  const after = view(backend);
  assert.deepEqual(after.surface, before.surface);
  assert.equal(after.resources.liveBytes, 640 * 360 * 4);
  assert.equal(control.stats().liveBytes, 640 * 360 * 4);
  assert.equal(control.stats().liveCount, 1);
  assert.equal(after.state, State.READY);
  assert.equal(backend.render(frameOf()).ok, true);
  assert.equal(backend.resize(800, 600, 1).ok, true);
});

test('R-19 negative control: a driver that leaks is caught by the dispose report, and nothing stays allocated anyway', () => {
  const backend = new RendererBackend(leakyDriver());
  backend.init(CONFIG);
  assert.equal(view(backend).resources.liveCount, 2);
  const d = backend.dispose();
  // M0.1B: three more report fields (what the device did not confirm, and how often it was retried)
  assert.deepEqual({ ...d.value }, { alreadyDisposed: false, leakedByDriver: 2, leakedBytes: 300, closeError: null, unreleasedCount: 0, unreleasedBytes: 0, releaseRetries: 0 });
  const v = view(backend);
  assert.deepEqual({ ...v.disposeReport }, { leakedByDriver: 2, leakedBytes: 300, closeError: null, unreleasedCount: 0, unreleasedBytes: 0, releaseRetries: 0 });
  assert.equal(v.resources.liveCount, 0, 'the wrapper force-released what the driver forgot');
  assert.equal(v.resources.liveBytes, 0);
  const clean = createMockBackend('mock-webgl2');
  clean.backend.init(MOCK_CONFIG);
  for (let i = 0; i < 50; i++) clean.backend.render(frameWith(i, i % 5, [`a${i % 7}`, 'b']));
  assert.equal(clean.backend.dispose().value.leakedByDriver, 0, 'control: the well-behaved mock leaks nothing');
  assert.equal(clean.control.stats().liveCount, 0);
  assert.equal(clean.control.stats().totalAllocs, clean.control.stats().totalFrees);
  assert.equal(clean.control.stats().unknownFrees, 0);
});

test('R-20 calls after dispose are rejected without any device activity; a captured driver context is dead', () => {
  let captured;
  const m = createMockBackend('mock-webgl2');
  m.backend.init(MOCK_CONFIG);
  m.backend.dispose();
  const stats = JSON.stringify(m.control.stats());
  for (let i = 0; i < 100; i++) {
    assert.equal(m.backend.render(frameOf()).error.code, ErrorCode.DISPOSED);
    assert.equal(m.backend.resize(10 + i, 10, 1).error.code, ErrorCode.DISPOSED);
    assert.equal(m.backend.init(MOCK_CONFIG).error.code, ErrorCode.DISPOSED);
    assert.equal(m.backend.capabilities().error.code, ErrorCode.DISPOSED);
    assert.equal(m.backend.dispose().value.alreadyDisposed, true);
  }
  assert.equal(JSON.stringify(m.control.stats()), stats);
  const spy = new RendererBackend(stubDriver({ open(ctx) { captured = ctx; } }));
  spy.init(CONFIG);
  spy.dispose();
  assert.equal(codeOf(() => captured.alloc('late', 1)), 'E_DEVICE_LOST:CONTEXT_REVOKED');
  assert.equal(codeOf(() => captured.transient('late', 1)), 'E_DEVICE_LOST:CONTEXT_REVOKED');
  assert.equal(view(spy).resources.liveCount, 0);
});

test('R-21 dispose completes even when the driver close() throws; the fault is reported, resources are released', () => {
  const backend = new RendererBackend(stubDriver({
    open(ctx) { ctx.alloc('buf', 10); },
    close() { throw new Error('close exploded'); },
  }));
  backend.init(CONFIG);
  let d;
  assert.doesNotThrow(() => { d = backend.dispose(); });
  assert.equal(d.ok, true);
  assert.equal(d.value.leakedByDriver, 1);
  assert.match(d.value.closeError, /close exploded/);
  assert.equal(view(backend).state, State.DISPOSED);
  assert.equal(view(backend).resources.liveCount, 0);
});

test('R-22 driver bugs with handles (double free, stale use) are contained: E_INTERNAL, lost, nothing leaked', () => {
  const bugs = {
    'E_DOUBLE_FREE': (ctx) => { const h = ctx.alloc('tmp', 8); ctx.free(h); ctx.free(h); },
    'E_STALE_HANDLE': (ctx) => { ctx.free({ table: -1, generation: 1, slot: 0, serial: 1 }); },
    'E_GENERATION_MISMATCH': (ctx) => { const h = ctx.alloc('tmp', 8); ctx.free({ ...h, generation: 99 }); },
    'E_BAD_CONFIG': (ctx) => { ctx.alloc('Bad Kind', -1); },
  };
  for (const [code, bug] of Object.entries(bugs)) {
    const backend = new RendererBackend(stubDriver({ open(ctx) { ctx.alloc('keep', 16); }, draw(ctx) { ctx.transient('scratch', 4); bug(ctx); return {}; } }));
    backend.init(CONFIG);
    const r = backend.render(frameOf());
    assert.equal(r.error.code, ErrorCode.INTERNAL, code);
    assert.equal(r.error.reason, `DRIVER_FAULT:${code}`);
    const v = view(backend);
    assert.equal(v.state, State.LOST);
    assert.equal(v.resources.liveCount, 0);
    assert.equal(v.transientsOutstanding, 0);
  }
});

test('R-23 transient allocations never outlive the call, including when the driver frees them itself', () => {
  let mode = 'keep';
  const backend = new RendererBackend(stubDriver({
    open(ctx) { ctx.transient('setup', 10); },
    resize(ctx) { ctx.transient('resize-scratch', 10); },
    draw(ctx) {
      const a = ctx.transient('scratch', 10);
      ctx.transient('scratch', 20);
      if (mode === 'self-free') ctx.free(a);
      return {};
    },
  }));
  backend.init(CONFIG);
  assert.equal(view(backend).resources.liveCount, 0, 'init transients are released');
  backend.resize(10, 10, 1);
  assert.equal(view(backend).resources.liveCount, 0);
  for (const m of ['keep', 'self-free', 'keep']) {
    mode = m;
    assert.equal(backend.render(frameOf()).ok, true);
    const v = view(backend);
    assert.equal(v.resources.liveCount, 0, m);
    assert.equal(v.transientsOutstanding, 0);
  }
  const s = view(backend).resources;
  assert.equal(s.allocs, s.frees);
});

test('R-24 6,000-step scripted soak on the mock backend: no throw, no leak, table == device at every step', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  backend.init({ ...MOCK_CONFIG, budget: { maxBytes: 8 * 1024 * 1024, maxResources: 80 }, maxResizesPerFrame: 2 });
  const next = lcg(20261218);
  const tally = {};
  for (let step = 0; step < 6000; step++) {
    const op = next() % 100;
    let r;
    if (op < 50) r = backend.render(frameWith(next() % 200, next() % 20, [`k${next() % 90}`, `k${next() % 90}`, 'common']));
    else if (op < 75) r = backend.resize(1 + (next() % 1500), 1 + (next() % 1200), [0.25, 1, 1.5, 2, 3, NaN, 0, 9][next() % 8]);
    else if (op < 80) { control.failAllocs({ skip: next() % 3, count: 1 + (next() % 2) }); r = backend.inspect(); }
    else if (op < 82) { control.loseDevice(); r = backend.inspect(); }
    else if (op < 83) { control.loseDuringNextDraw(); r = backend.inspect(); }
    else if (op < 84) { control.throwOnNextDraw(new Error(`scripted fault ${step}`)); r = backend.inspect(); }
    else if (op < 97) { control.restoreDevice(); const v = view(backend); r = v.state === State.LOST ? backend.init({ recovery: { explicit: true, lostGeneration: v.lostGeneration } }) : backend.capabilities(); }
    else r = backend.init(MOCK_CONFIG);
    assert.equal(isResult(r), true, `step ${step}`);
    const key = r.ok ? 'ok' : r.error.code;
    tally[key] = (tally[key] ?? 0) + 1;
    const v = view(backend);
    const d = control.stats();
    assert.equal(v.transientsOutstanding, 0, `step ${step}`);
    assert.equal(d.unknownFrees, 0, `step ${step}`);
    assert.ok(v.resources.liveBytes <= v.resources.maxBytes && v.resources.liveCount <= v.resources.maxResources);
    if (v.state === State.READY) {
      assert.equal(v.resources.liveCount, d.liveCount, `step ${step}`);
      assert.equal(v.resources.liveBytes, d.liveBytes, `step ${step}`);
    } else {
      assert.equal(v.resources.liveCount, 0, `step ${step}`);
      assert.equal(d.liveCount, 0, `step ${step}`);
    }
  }
  for (const code of ['ok', 'E_DEVICE_LOST', 'E_ALLOC_FAILED', 'E_BAD_RESIZE', 'E_RESIZE_STORM', 'E_INTERNAL', 'E_BAD_STATE', 'E_RECOVERY_DENIED']) {
    assert.ok((tally[code] ?? 0) > 0, `the soak never produced ${code}: ${JSON.stringify(tally)}`);
  }
  backend.dispose();
  assert.equal(control.stats().liveCount, 0);
  assert.equal(view(backend).resources.liveCount, 0);
});
