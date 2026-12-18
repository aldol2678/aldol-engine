// SELF-TEST (same author as the implementation). Not independent verification.
// M0.1D DEVICE OWNERSHIP HARDENING. O-01.. cover C-01 (a release hook that answers asynchronously,
// rejects, stays pending or gives no receipt) and C-02 (an allocation hook that throws, answers with
// a thenable or a non-boolean, possibly after the device took the object), plus the boundaries the
// assignment lists: delay, rejection, synchronous throw, partial allocation, double free, device
// loss, generation change, concurrent call / dispose, budget edge.
// Every check compares three things: what the (test-side) device really holds, what the ledger
// charges (live + quarantine) and which part of that the ledger itself marks as unknown / in flight.
// MOCK ONLY. Nothing here is evidence about a real GPU driver.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RendererBackend, ResourceTable, ContractError, createMockBackend, State, Scope, ErrorCode, isErrorCode,
} from '../../src/index.mjs';

// The oracle is written out here, not imported from the implementation (so this file also runs, and
// fails for the right reasons, against the M0.1B source).
const QuarantineStatus = Object.freeze({ ORPHAN: 'orphan', RELEASE_PENDING: 'release-pending', UNKNOWN: 'unknown' });
import { MOCK_CONFIG, frameOf, frameWith, stubDriver, lcg } from '../fixtures/helpers.mjs';

const codeOf = (fn) => { try { fn(); return 'no error'; } catch (e) { return e instanceof ContractError ? `${e.code}:${e.reason}` : `threw ${e}`; } };
const errOf = (r) => (r.ok ? 'ok' : `${r.error.code}:${r.error.reason}`);
const view = (b) => b.inspect().value;
const tick = () => new Promise((resolve) => setImmediate(resolve)); // test side only: let thenables settle
const recover = (b) => b.init({ recovery: { explicit: true, lostGeneration: view(b).lostGeneration } });

let unhandled = 0;
process.on('unhandledRejection', () => { unhandled++; });

/**
 * Test-side device, written independently of src/mock-device.mjs. Each hook call takes the next
 * scripted mode from a queue; with an empty queue it behaves well.
 *   alloc: grant | refuse | throw-before | throw-after | thenable | value (answers 1 after placing)
 *   free:  ok | refuse | throw | pending (real Promise, settled by settle()) | rejected | object | accessor
 */
function ownDevice({ owns = true } = {}) {
  const live = new Map();
  const calls = { alloc: 0, free: 0, owns: 0 };
  const freesById = new Map();
  const allocPlan = [];
  const freePlan = [];
  const pending = [];
  let peak = 0;
  let getterRuns = 0;
  const held = () => { let n = 0; for (const b of live.values()) n += b; return n; };
  const place = (id, bytes) => { live.set(id, bytes); peak = Math.max(peak, held()); };
  const hooks = {
    alloc(id, _kind, bytes) {
      calls.alloc++;
      const m = allocPlan.shift() ?? 'grant';
      if (m === 'grant') { place(id, bytes); return true; }
      if (m === 'refuse') return false;
      if (m === 'throw-before') throw new Error('device: failed before placing');
      if (m === 'throw-after') { place(id, bytes); throw new Error('device: failed after placing'); }
      if (m === 'thenable') { place(id, bytes); return Promise.resolve(true); }
      if (m === 'value') { place(id, bytes); return 1; }
      throw new Error(`bad alloc mode ${m}`);
    },
    free(id) {
      calls.free++;
      freesById.set(id, (freesById.get(id) ?? 0) + 1);
      const m = freePlan.shift() ?? 'ok';
      if (m === 'ok') { live.delete(id); return undefined; }
      if (m === 'refuse') return false;
      if (m === 'throw') throw new Error('device: release failed');
      if (m === 'pending') {
        let res; let rej;
        const p = new Promise((a, b) => { res = a; rej = b; });
        pending.push({ id, res, rej });
        return p;
      }
      if (m === 'rejected') return Promise.reject(new Error('device: asynchronous release failed'));
      if (m === 'object') return { released: true };
      if (m === 'accessor') return Object.defineProperty({}, 'then', { get() { getterRuns++; return undefined; } });
      throw new Error(`bad free mode ${m}`);
    },
  };
  if (owns) hooks.owns = (id) => { calls.owns++; return live.has(id); };
  return {
    hooks, live, calls, freesById, held, peak: () => peak, getterRuns: () => getterRuns,
    allocs: (...modes) => allocPlan.push(...modes),
    clearPlans: () => { allocPlan.length = 0; freePlan.length = 0; }, // a budget refusal happens before the hook
    frees: (...modes) => freePlan.push(...modes),
    pendingCount: () => pending.length,
    settle: ({ release }) => { for (const p of pending.splice(0)) { if (release) { live.delete(p.id); p.res(undefined); } else p.rej(new Error('device: pending release failed')); } },
  };
}

const table = (dev, maxBytes = 100, maxResources = 8) => new ResourceTable({ maxBytes, maxResources }, dev.hooks);

/**
 * The three-way comparison. Never allowed: a device object the ledger does not charge; a ledger entry
 * claimed as held (live / orphan / release-pending) that the device does not hold; heldBytes below
 * the device. Allowed only for UNKNOWN entries: the ledger charges an object the device may not hold.
 */
function assertOwnership(t, dev, label = '') {
  const s = t.stats();
  const ledger = t.ledger();
  assert.notEqual(ledger, null, `${label} ledger listed`);
  const byId = new Map(ledger.map((e) => [e.id, e]));
  for (const [id, bytes] of dev.live) {
    assert.ok(byId.has(id), `${label} device object ${id} is charged by the ledger`);
    assert.equal(byId.get(id).bytes, bytes, `${label} bytes of ${id}`);
  }
  let unknownNotHeld = 0;
  for (const e of ledger) {
    if (e.status === QuarantineStatus.UNKNOWN) { if (!dev.live.has(e.id)) unknownNotHeld += e.bytes; continue; }
    assert.ok(dev.live.has(e.id), `${label} ${e.status} entry ${e.id} is really on the device`);
  }
  const ledgerBytes = ledger.reduce((n, e) => n + e.bytes, 0);
  assert.equal(s.heldBytes, ledgerBytes, `${label} heldBytes = sum of ledger`);
  assert.equal(s.heldBytes - dev.held(), unknownNotHeld, `${label} ledger exceeds the device only by unknown objects`);
  assert.equal(s.unknownCount, ledger.filter((e) => e.status === QuarantineStatus.UNKNOWN).length, `${label} unknownCount`);
  assert.equal(s.unknownBytes, ledger.filter((e) => e.status === QuarantineStatus.UNKNOWN).reduce((n, e) => n + e.bytes, 0), `${label} unknownBytes`);
  assert.equal(s.releasePendingCount, ledger.filter((e) => e.status === QuarantineStatus.RELEASE_PENDING).length, `${label} releasePendingCount`);
  assert.equal(s.orphanCount, ledger.filter((e) => !Object.values(Scope).includes(e.status)).length, `${label} quarantine = orphanCount`);
  assert.ok(dev.peak() <= s.maxBytes, `${label} device peak within budget`);
  return s;
}

test('O-01 C-01 delay: a pending thenable is not a release; no second free while in flight; settlement makes it unknown, owns() resolves it', async () => {
  const dev = ownDevice();
  const t = table(dev);
  const h = t.alloc('buf', 20);
  dev.frees('pending');
  assert.equal(codeOf(() => t.free(h)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
  let s = assertOwnership(t, dev, 'in flight');
  assert.equal(s.heldBytes, 20);
  assert.equal(s.releasePendingCount, 1);
  assert.equal(t.ledger()[0].cause, 'ASYNC_RECEIPT');
  assert.equal(codeOf(() => t.free(h)), 'E_DOUBLE_FREE:ALREADY_FREED', 'the handle is retired');
  assert.deepEqual({ ...t.retryOrphans() }, { attempted: 0, released: 0, remaining: 1 });
  assert.equal(dev.freesById.get(t.ledger()[0].id), 1, 'no second free while the first is in flight');
  assert.equal(t.stats().inFlightSkips, 1);
  await tick();
  assert.equal(t.stats().releasePendingCount, 1, 'still pending: nothing settled');
  dev.settle({ release: true });
  await tick();
  s = assertOwnership(t, dev, 'settled');
  assert.equal(s.heldBytes, 20, 'a fulfilled thenable is still not a confirmation');
  assert.equal(s.unknownCount, 1);
  assert.equal(t.ledger()[0].cause, 'ASYNC_SETTLED_FULFILLED');
  assert.deepEqual({ ...t.retryOrphans() }, { attempted: 1, released: 1, remaining: 0 });
  assert.equal(t.stats().unknownResolvedAbsent, 1);
  assert.equal(dev.calls.free, 1, 'resolved by owns(), never by a blind second free');
  assertOwnership(t, dev, 'resolved');
  assert.equal(t.stats().heldBytes, 0);
});

test('O-02 C-01 rejection: a rejected release becomes unknown; owns()=held -> free retried -> released; no unhandled rejection', async () => {
  const dev = ownDevice();
  const t = table(dev);
  const a = t.alloc('buf', 10);
  const b = t.alloc('buf', 15);
  dev.frees('rejected', 'pending');
  assert.equal(codeOf(() => t.free(a)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
  assert.equal(codeOf(() => t.free(b)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
  dev.settle({ release: false });
  await tick();
  const s = assertOwnership(t, dev, 'after rejections');
  assert.equal(s.unknownCount, 2);
  assert.equal(s.heldBytes, 25);
  assert.deepEqual(t.ledger().map((e) => e.cause), ['ASYNC_SETTLED_REJECTED', 'ASYNC_SETTLED_REJECTED']);
  assert.deepEqual({ ...t.retryOrphans() }, { attempted: 2, released: 2, remaining: 0 });
  assert.equal(t.stats().unknownResolvedHeld, 2);
  assert.equal(dev.live.size, 0);
  assertOwnership(t, dev, 'released');
  await tick();
  assert.equal(unhandled, 0, 'no unhandled rejection escaped');
});

test('O-03 C-01 receipts: only a synchronous primitive other than false confirms; getters on the answer never run', async () => {
  for (const [mode, confirmed, status] of [
    ['ok', true, null], ['refuse', false, 'orphan'], ['throw', false, 'orphan'], ['object', false, 'orphan'],
    ['pending', false, 'release-pending'], ['rejected', false, 'release-pending'], ['accessor', false, 'release-pending'],
  ]) {
    const dev = ownDevice();
    const t = table(dev);
    const h = t.alloc('buf', 5);
    dev.frees(mode);
    const code = codeOf(() => t.free(h));
    assert.equal(code, confirmed ? 'no error' : 'E_RELEASE_FAILED:DEVICE_FREE_FAILED', mode);
    if (!confirmed) {
      assert.equal(t.ledger()[0].status, status, mode);
      assert.equal(t.stats().heldBytes, 5, `${mode}: stays charged`);
    }
    assertOwnership(t, dev, mode);
    assert.equal(dev.getterRuns(), 0, `${mode}: no getter ran`);
    dev.settle({ release: false });
  }
  for (const primitive of [undefined, null, 0, '', true, 1, 'done', 0n]) {
    const t = new ResourceTable({ maxBytes: 10, maxResources: 2 }, { free: () => primitive });
    assert.equal(codeOf(() => t.free(t.alloc('buf', 1))), 'no error', `primitive ${String(primitive)} confirms`);
  }
  const accessor = new ResourceTable({ maxBytes: 10, maxResources: 2 }, { free: () => Object.defineProperty({}, 'then', { get() { throw new Error('getter ran'); } }) });
  assert.equal(codeOf(() => accessor.free(accessor.alloc('buf', 1))), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
  assert.equal(accessor.ledger()[0].cause, 'ASYNC_RECEIPT_UNOBSERVABLE');
  assert.equal(accessor.stats().unobservableAsync, 1);
  assert.deepEqual({ ...accessor.retryOrphans() }, { attempted: 0, released: 0, remaining: 1 }, 'an unobservable release stays in flight for good');
  await tick();
  assert.equal(unhandled, 0);
});

// M0.1F CONTRACT REVISION CR-F01 (docs/CONTRACT_M0.1F.md, E01): an allocation answered by a thenable is
// in flight until the thenable settles, and owns() is not asked before that. M0.1D expected the
// 'thenable' case to resolve through owns() synchronously, before its Promise settled; that expectation
// is now checked AFTER settlement (unchanged values), and a new pre-settlement expectation is added.
test('O-04 C-02 synchronous throw / thenable / non-boolean grant: reserved id quarantined as unknown, charged, never reused', async () => {
  for (const [mode, onDevice, cause] of [
    ['throw-before', false, 'ALLOC_THREW'], ['throw-after', true, 'ALLOC_THREW'], ['thenable', true, 'ALLOC_ASYNC'], ['value', true, 'ALLOC_NOT_A_GRANT'],
  ]) {
    const dev = ownDevice();
    const t = table(dev);
    dev.allocs(mode);
    assert.equal(codeOf(() => t.alloc('buf', 30)), 'E_OWNERSHIP_UNKNOWN:DEVICE_ALLOC_OUTCOME_UNKNOWN', mode);
    const s = assertOwnership(t, dev, mode);
    assert.equal(s.heldBytes, 30, `${mode}: unknown is never reported as 0 bytes`);
    assert.equal(s.unknownCount, 1);
    assert.equal(s.unknownAllocs, 1);
    assert.equal(s.failedAllocs, 0, `${mode}: not counted as a clean refusal`);
    assert.equal(dev.live.size, onDevice ? 1 : 0);
    const unknownId = t.ledger()[0].id;
    assert.equal(t.ledger()[0].cause, cause);
    const next = t.alloc('buf', 30);
    assert.ok(dev.live.has(unknownId) === onDevice, `${mode}: the unknown object is untouched`);
    assert.notEqual(t.ledger().find((e) => e.status === 'committed').id, unknownId, `${mode}: the reserved id is not reused`);
    t.free(next);
    if (mode === 'thenable') {
      // CR-F01 (new): before settlement the reservation stays, owns() is not asked, nothing is freed
      const ownsBefore = dev.calls.owns;
      assert.deepEqual({ ...t.retryOrphans() }, { attempted: 0, released: 0, remaining: 1 }, `${mode}: in flight`);
      assert.equal(dev.calls.owns, ownsBefore, `${mode}: owns() not asked while in flight`);
      assert.equal(t.stats().allocInFlightSkips, 1);
      assert.equal(t.stats().heldBytes, 30, `${mode}: still charged while in flight`);
      await tick();
      assert.equal(t.stats().allocInFlightCount, 0, `${mode}: settled`);
    }
    // M0.1D expectation, unchanged (for 'thenable' now after settlement)
    assert.deepEqual({ ...t.retryOrphans() }, { attempted: 1, released: 1, remaining: 0 }, mode);
    assert.equal(onDevice ? t.stats().unknownResolvedHeld : t.stats().unknownResolvedAbsent, 1, mode);
    assertOwnership(t, dev, `${mode} resolved`);
    assert.equal(dev.live.size, 0);
  }
  // refused (exactly false) is the only clean failure
  const dev = ownDevice();
  const t = table(dev);
  dev.allocs('refuse');
  assert.equal(codeOf(() => t.alloc('buf', 30)), 'E_ALLOC_FAILED:DEVICE_ALLOC_FAILED');
  assert.equal(t.stats().heldBytes, 0);
  assert.equal(t.stats().failedAllocs, 1);
});

test('O-05 C-02 without an owns() hook: unknown stays unknown (no blind free, no re-alloc) and blocks a backend restart; fail closed', () => {
  const dev = ownDevice({ owns: false });
  const t = table(dev);
  dev.allocs('throw-after');
  assert.equal(codeOf(() => t.alloc('buf', 40)), 'E_OWNERSHIP_UNKNOWN:DEVICE_ALLOC_OUTCOME_UNKNOWN');
  for (let i = 0; i < 3; i++) assert.deepEqual({ ...t.retryOrphans() }, { attempted: 0, released: 0, remaining: 1 });
  assert.equal(dev.calls.free, 0, 'never a blind free of an object the ledger is not sure about');
  assert.equal(dev.calls.alloc, 1, 'never a re-allocation');
  assert.equal(t.stats().unknownUnresolved, 3);
  assertOwnership(t, dev, 'unresolved');
  assert.equal(t.releaseAll(), 0);
  assert.equal(t.stats().unknownCount, 1, 'a forced release does not drop unknown ownership');
  assert.equal(t.releaseAll({ deviceGone: true }), 0);
  assert.equal(t.stats().heldBytes, 0, 'only a device that confirmed its own loss clears it');

  // backend: the driver allocates in open() and the device answers neither true nor false
  const dev2 = ownDevice({ owns: false });
  const b = new RendererBackend(stubDriver({ deviceHooks: dev2.hooks, open(ctx) { ctx.alloc('buf', 64); } }));
  dev2.allocs('throw-after');
  assert.equal(errOf(b.init({ width: 8, height: 8, dpr: 1 })), 'E_OWNERSHIP_UNKNOWN:DEVICE_ALLOC_OUTCOME_UNKNOWN');
  assert.equal(view(b).resources.unknownCount, 1);
  assert.equal(errOf(b.init({ width: 8, height: 8, dpr: 1 })), 'E_RELEASE_FAILED:UNRELEASED_DEVICE_RESOURCES', 'no restart on top of an unknown object');
  const d = b.dispose();
  assert.equal(errOf(d), 'E_RELEASE_FAILED:UNRELEASED_DEVICE_RESOURCES');
  assert.equal(b.dispose().ok, false);
  assert.equal(view(b).resources.heldBytes, 64, 'dispose never reports the unknown object as released');
});

test('O-06 C-02 partial allocation inside a driver call (mock backend): render fails closed, recovery resolves through owns()', () => {
  for (const mode of ['throw-after-place', 'throw-before-place', 'thenable']) {
    const { backend, control } = createMockBackend('mock-webgl2');
    assert.equal(backend.init(MOCK_CONFIG).ok, true);
    control.failAllocs({ count: 1, mode });
    const r = backend.render(frameWith(2, 0, ['tank']));
    assert.equal(errOf(r), 'E_OWNERSHIP_UNKNOWN:DEVICE_ALLOC_OUTCOME_UNKNOWN', mode);
    const v = view(backend);
    assert.equal(v.state, State.LOST, `${mode}: fail closed`);
    assert.equal(v.resources.unknownCount, 1);
    const onDevice = control.liveObjects();
    const unknown = v.ledger.filter((e) => e.status === 'unknown');
    for (const o of onDevice) assert.ok(v.ledger.some((e) => e.id === o.id), `${mode}: device object ${o.id} is charged`);
    assert.equal(onDevice.length, mode === 'throw-before-place' ? 0 : 1, `${mode}: forced release freed the rest, only the unknown one may remain`);
    assert.equal(v.resources.heldBytes, unknown.reduce((n, e) => n + e.bytes, 0));
    assert.equal(recover(backend).ok, true, `${mode}: owns() resolves the unknown object at recovery`);
    assert.equal(view(backend).resources.unknownCount, 0);
    assert.equal(backend.render(frameOf()).ok, true);
    const d = backend.dispose();
    assert.equal(d.ok, true, mode);
    assert.equal(control.liveObjects().length, 0);
    assert.equal(d.value.unreleasedCount, 0);
  }
  // the same during open()
  const { backend, control } = createMockBackend('mock-webgl2');
  control.failAllocs({ count: 1, mode: 'throw-after-place' });
  assert.equal(errOf(backend.init(MOCK_CONFIG)), 'E_OWNERSHIP_UNKNOWN:DEVICE_ALLOC_OUTCOME_UNKNOWN');
  assert.equal(control.liveObjects().length, 1);
  assert.equal(view(backend).resources.heldBytes, control.stats().liveBytes);
  assert.equal(backend.init(MOCK_CONFIG).ok, true, 'next init: owns()=held, released, then open');
  assert.equal(backend.dispose().ok, true);
  assert.equal(control.liveObjects().length, 0);
});

test('O-07 C-01 on the backend: an in-flight release during settle fails closed; dispose reports it and does not re-free it', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  assert.equal(backend.init(MOCK_CONFIG).ok, true);
  control.failFrees({ count: 1, mode: 'thenable-pending' }); // the transient of the next frame
  assert.equal(errOf(backend.render(frameOf())), 'E_RELEASE_FAILED:DEVICE_RELEASE_UNCONFIRMED');
  let v = view(backend);
  assert.equal(v.state, State.LOST);
  assert.equal(v.resources.releasePendingCount, 1);
  const before = control.stats().totalFrees + control.stats().failedFrees;
  const d1 = backend.dispose();
  assert.equal(errOf(d1), 'E_RELEASE_FAILED:UNRELEASED_DEVICE_RESOURCES');
  assert.equal(d1.ok, false);
  const d2 = backend.dispose();
  assert.equal(d2.ok, false);
  assert.equal(control.stats().totalFrees + control.stats().failedFrees, before, 'no further release of the in-flight object');
  v = view(backend);
  assert.equal(v.resources.releasePendingCount, 1);
  assert.equal(v.resources.heldBytes, control.stats().liveBytes, 'ledger = device while the release is in flight');
  assert.equal(control.settlePendingFrees({ release: true }), 1);
  assert.equal(view(backend).resources.unknownCount, 1, 'settled -> unknown, not released');
  const d3 = backend.dispose();
  assert.equal(d3.ok, true, 'owns()=absent resolves it');
  assert.equal(control.liveObjects().length, 0);
});

test('O-08 double free and duplicates: retired handle, one free per in-flight id, quarantine ids unique', () => {
  const dev = ownDevice();
  const t = table(dev);
  const h = t.alloc('buf', 8);
  dev.frees('pending');
  assert.equal(codeOf(() => t.free(h)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
  for (let i = 0; i < 3; i++) {
    assert.equal(codeOf(() => t.free(h)), 'E_DOUBLE_FREE:ALREADY_FREED');
    assert.equal(codeOf(() => t.replace(h, 4)), 'E_DOUBLE_FREE:ALREADY_FREED');
    t.retryOrphans();
  }
  assert.equal(dev.calls.free, 1);
  t.releaseAll();
  assert.equal(dev.calls.free, 1, 'releaseAll does not touch the quarantine');
  const ids = t.ledger().map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length);
  dev.settle({ release: false });
});

test('O-09 device loss: a confirmed loss drops unknown and in-flight objects; a later settlement changes nothing', async () => {
  const dev = ownDevice();
  const t = table(dev);
  const a = t.alloc('buf', 10);
  dev.frees('pending');
  assert.equal(codeOf(() => t.free(a)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
  dev.allocs('throw-after');
  assert.equal(codeOf(() => t.alloc('buf', 20)), 'E_OWNERSHIP_UNKNOWN:DEVICE_ALLOC_OUTCOME_UNKNOWN');
  t.alloc('buf', 5);
  assert.equal(t.stats().heldBytes, 35);
  dev.live.clear(); // the device lost everything and says so
  t.releaseAll({ deviceGone: true });
  t.bumpGeneration();
  assert.equal(t.stats().heldBytes, 0);
  assert.equal(t.stats().orphansDroppedWithDevice, 2);
  dev.settle({ release: true });
  await tick();
  assert.equal(t.stats().lateSettlements, 1);
  assert.equal(t.stats().heldBytes, 0);
  assertOwnership(t, dev, 'after loss');

  // an unconfirmed loss on the backend keeps every unknown object charged
  const { backend, control } = createMockBackend('mock-webgl2');
  assert.equal(backend.init(MOCK_CONFIG).ok, true);
  control.failAllocs({ count: 1, mode: 'throw-after-place' });
  assert.equal(backend.render(frameWith(1, 0, ['ship'])).ok, false);
  assert.equal(view(backend).resources.unknownCount, 1);
  control.loseDevice();
  control.restoreDevice();
  assert.equal(recover(backend).ok, true, 'owns()=absent after the device dropped everything');
  assert.equal(backend.dispose().ok, true);
});

test('O-10 generation change: quarantine keeps the generation of the object; old handles mismatch; new ids differ', () => {
  const dev = ownDevice();
  const t = table(dev);
  const old = t.alloc('buf', 10);
  dev.frees('refuse');
  assert.equal(codeOf(() => t.free(old)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
  dev.allocs('throw-before');
  assert.equal(codeOf(() => t.alloc('buf', 10)), 'E_OWNERSHIP_UNKNOWN:DEVICE_ALLOC_OUTCOME_UNKNOWN');
  const g1 = t.generation;
  t.bumpGeneration();
  assert.deepEqual(t.ledger().map((e) => e.generation), [g1, g1]);
  assert.equal(codeOf(() => t.free(old)), 'E_GENERATION_MISMATCH:DEVICE_GENERATION');
  const fresh = t.alloc('buf', 10);
  assert.equal(fresh.generation, g1 + 1);
  assert.ok(t.ledger().every((e, i, all) => all.findIndex((x) => x.id === e.id) === i));
  assert.equal(t.retryOrphans().remaining, 0);
  assertOwnership(t, dev, 'after retry');
});

test('O-11 concurrent calls: a hook that calls back into the ledger or the backend is refused and fails closed', () => {
  let tbl = null;
  let handle = null;
  const live = new Map();
  tbl = new ResourceTable({ maxBytes: 100, maxResources: 8 }, {
    alloc(id, _k, bytes) { live.set(id, bytes); if (handle !== null) tbl.free(handle); return true; },
    free(id) { live.delete(id); tbl.alloc('buf', 1); return undefined; },
    owns: (id) => live.has(id),
  });
  handle = tbl.alloc('buf', 10); // handle was null during this call
  assert.equal(codeOf(() => tbl.alloc('buf', 10)), 'E_OWNERSHIP_UNKNOWN:DEVICE_ALLOC_OUTCOME_UNKNOWN', 'nested free inside alloc -> alloc outcome unknown');
  assert.equal(tbl.check(handle).bytes, 10, 'the nested call changed nothing');
  handle = null;
  const h2 = tbl.alloc('buf', 5);
  assert.equal(codeOf(() => tbl.free(h2)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED', 'nested alloc inside free -> release not confirmed');
  assert.ok(tbl.ledger().some((e) => e.cause === 'HOOK_REENTRY'));
  assert.equal(tbl.stats().liveCount, 1);

  // backend: a hook that calls a contract method while a contract call is running
  let backend = null;
  let reentry = null;
  const dev = ownDevice();
  const hooks = { ...dev.hooks, alloc(id, k, b) { reentry = errOf(backend.dispose()); return dev.hooks.alloc(id, k, b); } };
  backend = new RendererBackend(stubDriver({ deviceHooks: hooks, open(ctx) { ctx.alloc('buf', 4); } }));
  assert.equal(backend.init({ width: 8, height: 8, dpr: 1 }).ok, true);
  assert.equal(reentry, 'E_REENTRANT:REENTRANT_CALL');
  assert.equal(backend.dispose().ok, true);
  assert.equal(dev.live.size, 0);
});

test('O-12 budget edge: unknown and in-flight objects are charged against bytes and count at the exact boundary', () => {
  const dev = ownDevice();
  const t = table(dev, 100, 3);
  dev.allocs('throw-after');
  assert.equal(codeOf(() => t.alloc('buf', 40)), 'E_OWNERSHIP_UNKNOWN:DEVICE_ALLOC_OUTCOME_UNKNOWN');
  assert.equal(codeOf(() => t.alloc('buf', 61)), 'E_BUDGET_EXCEEDED:RESOURCE_BYTES');
  const a = t.alloc('buf', 30);
  dev.frees('pending');
  assert.equal(codeOf(() => t.free(a)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
  assert.equal(codeOf(() => t.alloc('buf', 31)), 'E_BUDGET_EXCEEDED:RESOURCE_BYTES', 'in-flight 30 + unknown 40 + 31 > 100');
  const b = t.alloc('buf', 30);
  assert.equal(codeOf(() => t.alloc('buf', 1)), 'E_BUDGET_EXCEEDED:RESOURCE_COUNT', 'count: unknown + pending + live = 3');
  assert.equal(codeOf(() => t.replace(b, 1)), 'E_BUDGET_EXCEEDED:RESOURCE_BYTES_PEAK', 'the overlap of 1 byte does not fit either');
  assertOwnership(t, dev, 'at the edge');
  assert.equal(t.stats().heldBytes, 100);
  assert.ok(dev.peak() <= 100);
  dev.settle({ release: true });
});

test('O-13 deterministic soak: every step, device ⊆ ledger, held entries are real, the only excess is unknown; all resolvable at the end', async () => {
  const dev = ownDevice();
  const t = table(dev, 200, 12);
  const next = lcg(0x0d1d);
  const handles = [];
  const tally = { unknown: 0, pending: 0, refused: 0, budget: 0, ok: 0 };
  for (let step = 0; step < 3000; step++) {
    const r = next() % 100;
    if (r < 40) {
      const m = next() % 10;
      dev.allocs(m === 0 ? 'throw-after' : m === 1 ? 'throw-before' : m === 2 ? 'thenable' : m === 3 ? 'refuse' : 'grant');
      try { handles.push(t.alloc('buf', 1 + (next() % 40))); tally.ok++; } catch (e) {
        if (e.code === ErrorCode.OWNERSHIP_UNKNOWN) tally.unknown++;
        else if (e.code === ErrorCode.BUDGET_EXCEEDED) { tally.budget++; dev.clearPlans(); }
        assert.ok(isErrorCode(e.code));
      }
    } else if (r < 75 && handles.length > 0) {
      const h = handles.splice(next() % handles.length, 1)[0];
      const m = next() % 8;
      dev.frees(m === 0 ? 'pending' : m === 1 ? 'refuse' : m === 2 ? 'rejected' : 'ok');
      try { t.free(h); } catch (e) { assert.equal(e.code, ErrorCode.RELEASE_FAILED); if (m === 0 || m === 2) tally.pending++; else tally.refused++; }
    } else if (r < 85) {
      if (dev.pendingCount() > 0) dev.settle({ release: (next() & 1) === 1 });
      await tick();
    } else {
      t.retryOrphans();
    }
    assertOwnership(t, dev, `step ${step}`);
  }
  dev.settle({ release: true });
  await tick();
  for (const h of handles.splice(0)) t.free(h);
  for (let i = 0; i < 4 && t.stats().orphanCount > 0; i++) t.retryOrphans();
  const s = assertOwnership(t, dev, 'end');
  assert.equal(s.heldBytes, 0);
  assert.equal(dev.live.size, 0);
  assert.ok(tally.unknown > 50 && tally.pending > 50 && tally.refused > 50 && tally.budget > 10, JSON.stringify(tally));
  console.log(`# O-13 ${JSON.stringify({ ...tally, ...Object.fromEntries(['unknownAllocs', 'asyncReceipts', 'asyncSettled', 'unknownResolvedAbsent', 'unknownResolvedHeld', 'inFlightSkips', 'peakBytes'].map((k) => [k, s[k]])) })}`);
  await tick();
  assert.equal(unhandled, 0);
});

test('O-14 C-02 owns() answers: only exactly true / exactly false resolve; anything else keeps the object unknown with no free call', async () => {
  for (const answer of [undefined, null, 0, 1, 'true', {}, () => true, Promise.resolve(false), 'THROW']) {
    const live = new Map();
    let frees = 0;
    let ownsCalls = 0;
    const t = new ResourceTable({ maxBytes: 50, maxResources: 4 }, {
      alloc(id, _k, bytes) { live.set(id, bytes); throw new Error('placed, then failed'); },
      free(id) { frees++; live.delete(id); },
      owns() { ownsCalls++; if (answer === 'THROW') throw new Error('owns failed'); return answer; },
    });
    assert.equal(codeOf(() => t.alloc('buf', 9)), 'E_OWNERSHIP_UNKNOWN:DEVICE_ALLOC_OUTCOME_UNKNOWN');
    assert.deepEqual({ ...t.retryOrphans() }, { attempted: 1, released: 0, remaining: 1 }, String(answer));
    assert.equal(ownsCalls, 1);
    assert.equal(frees, 0, `${String(answer)}: no blind free`);
    assert.equal(t.stats().unknownCount, 1);
    assert.equal(t.stats().heldBytes, 9);
    assert.equal(t.stats().unknownUnresolved, 1);
    assert.equal(live.size, 1);
  }
  await tick();
  assert.equal(unhandled, 0);
});
