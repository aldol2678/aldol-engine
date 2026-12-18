// SELF-TEST (same author as the implementation). Not independent verification.
// M0.1F ASYNC TRANSACTION BOUNDARY HARDENING. Controls separate from the independent E01..E08 file:
//   F-01 delayed allocation (E01)        F-02 re-entry through every untrusted path (E02/E08)
//   F-03 duplicated / out-of-order settlement (E03)   F-04 late settlement after loss / recovery / dispose
//   F-05 hostile 3,000-step soak
// The device below is written for this file; it hands out hand-made thenables whose callbacks the
// test fires itself (once, twice, both, out of order, synchronously inside then()).
// MOCK ONLY. Nothing here is evidence about a real GPU driver.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RendererBackend, ResourceTable, ContractError, ErrorCode } from '../../src/index.mjs';
import { stubDriver } from '../fixtures/helpers.mjs';

const codeOf = (fn) => { try { fn(); return 'no error'; } catch (e) { return e instanceof ContractError ? `${e.code}:${e.reason}` : `threw ${e}`; } };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const view = (b) => b.inspect().value;
let unhandled = 0;
process.on('unhandledRejection', () => { unhandled++; });

// A thenable that keeps every (onFulfilled, onRejected) pair it is given. `inside` runs inside then().
function manualThenable(inside = null) {
  const observers = [];
  const thenable = {
    then(f, r) { observers.push([f, r]); if (inside !== null) inside(f, r); return undefined; },
  };
  const fire = (how, i = observers.length - 1) => { const [f, r] = observers[i]; (how === 'ok' ? f : r)(how === 'ok' ? undefined : new Error('async failure')); };
  return { thenable, observers, fire };
}

/**
 * alloc modes: grant | refuse | deferred (placed only when completed) | deferred-placed | accessor | then-throws | custom (a function)
 * free modes:  ok | refuse | deferred (object leaves on settle({release:true})) | custom (a function returning the receipt)
 */
function device({ owns = true } = {}) {
  const live = new Map();
  const calls = { alloc: 0, free: 0, owns: 0 };
  const allocPlan = [];
  const freePlan = [];
  const pending = []; // { kind, id, bytes, t }
  let peak = 0;
  const held = () => { let n = 0; for (const b of live.values()) n += b; return n; };
  const place = (id, bytes) => { live.set(id, bytes); peak = Math.max(peak, held()); };
  const hooks = {
    alloc(id, _k, bytes) {
      calls.alloc++;
      const m = allocPlan.shift() ?? 'grant';
      if (typeof m === 'function') return m(id, bytes, place);
      if (m === 'grant') { place(id, bytes); return true; }
      if (m === 'refuse') return false;
      if (m === 'deferred' || m === 'deferred-placed') {
        if (m === 'deferred-placed') place(id, bytes);
        const t = manualThenable();
        pending.push({ kind: 'alloc', id, bytes, t, placed: m === 'deferred-placed' });
        return t.thenable;
      }
      if (m === 'accessor') { place(id, bytes); return Object.defineProperty({}, 'then', { get() { throw new Error('getter ran'); } }); }
      if (m === 'then-throws') { place(id, bytes); return { then(f) { f(true); throw new Error('then threw after fulfilling'); } }; }
      throw new Error(`bad alloc mode ${m}`);
    },
    free(id) {
      calls.free++;
      const m = freePlan.shift() ?? 'ok';
      if (typeof m === 'function') return m(id);
      if (m === 'ok') { live.delete(id); return undefined; }
      if (m === 'refuse') return false;
      if (m === 'deferred') { const t = manualThenable(); pending.push({ kind: 'free', id, t }); return t.thenable; }
      throw new Error(`bad free mode ${m}`);
    },
  };
  if (owns) hooks.owns = (id) => { calls.owns++; return live.has(id); };
  // completes a pending device operation: alloc -> place (or not), free -> release (or not), then fires
  const complete = (p, { ok = true, effect = true } = {}) => {
    if (p.kind === 'alloc' && effect && !p.placed) place(p.id, p.bytes);
    if (p.kind === 'free' && effect) live.delete(p.id);
    p.t.fire(ok ? 'ok' : 'err');
  };
  return {
    hooks, live, calls, held, peak: () => peak, pending,
    allocs: (...m) => allocPlan.push(...m), frees: (...m) => freePlan.push(...m),
    clearPlans: () => { allocPlan.length = 0; freePlan.length = 0; },
    complete, completeAll: (o) => { for (const p of pending.splice(0)) complete(p, o); },
  };
}

const table = (dev, maxBytes = 100, maxResources = 8) => new ResourceTable({ maxBytes, maxResources }, dev.hooks);

// Ledger <-> device audit. Every device object is charged with its exact bytes; counters are never
// negative and match the ledger; whatever the ledger charges beyond the device is quarantined.
function audit(t, dev, label = '') {
  const s = t.stats();
  const ledger = t.ledger();
  const byId = new Map(ledger.map((e) => [e.id, e]));
  assert.equal(byId.size, ledger.length, `${label} unique ids`);
  for (const [id, bytes] of dev.live) assert.equal(byId.get(id)?.bytes, bytes, `${label} device object ${id} charged`);
  for (const k of ['liveCount', 'liveBytes', 'orphanCount', 'orphanBytes', 'pendingCount', 'transientCount', 'heldBytes']) assert.ok(s[k] >= 0, `${label} ${k} >= 0`);
  assert.equal(s.heldBytes, ledger.reduce((n, e) => n + e.bytes, 0), `${label} heldBytes = ledger sum`);
  const quarantined = ledger.filter((e) => !['committed', 'pending', 'transient'].includes(e.status));
  assert.equal(s.orphanCount, quarantined.length, `${label} orphanCount`);
  assert.equal(s.orphanBytes, quarantined.reduce((n, e) => n + e.bytes, 0), `${label} orphanBytes`);
  assert.equal(s.liveCount, ledger.length - quarantined.length, `${label} liveCount`);
  for (const e of ledger) if (!dev.live.has(e.id)) assert.ok(quarantined.includes(e), `${label} live entry ${e.id} not on the device`);
  assert.equal(s.allocInFlightCount, ledger.filter((e) => e.allocInFlight === true).length, `${label} allocInFlightCount`);
  assert.ok(s.heldBytes <= s.maxBytes && dev.peak() <= s.maxBytes, `${label} budget`);
  return s;
}

test('F-01a E01 delayed allocation: owns()=false before settlement is not absence; reservation kept until settlement AND owns()', async () => {
  const dev = device();
  const t = table(dev);
  dev.allocs('deferred');
  assert.equal(codeOf(() => t.alloc('buf', 20)), 'E_OWNERSHIP_UNKNOWN:DEVICE_ALLOC_OUTCOME_UNKNOWN');
  const id = t.ledger()[0].id;
  assert.equal(t.ledger()[0].allocInFlight, true);
  for (let i = 0; i < 20; i++) assert.deepEqual({ ...t.retryOrphans() }, { attempted: 0, released: 0, remaining: 1 });
  assert.equal(dev.calls.owns, 0, 'owns() is not asked while the allocation is in flight');
  assert.equal(dev.calls.free, 0, 'no blind free');
  assert.equal(t.stats().allocInFlightSkips, 20);
  assert.equal(t.stats().heldBytes, 20);
  audit(t, dev, 'in flight');
  dev.completeAll(); // the device places the object, then answers
  audit(t, dev, 'settled');
  assert.equal(dev.live.get(id), 20);
  assert.equal(t.stats().allocSettled, 1);
  assert.equal(t.ledger()[0].status, 'unknown', 'settlement alone resolves nothing');
  assert.deepEqual({ ...t.retryOrphans() }, { attempted: 1, released: 1, remaining: 0 });
  assert.equal(t.stats().unknownResolvedHeld, 1);
  assert.equal(dev.live.size, 0);
  assert.equal(t.stats().heldBytes, 0);
  audit(t, dev, 'resolved');
});

test('F-01b E01 delayed allocation rejected without placing: absent only after settlement', () => {
  const dev = device();
  const t = table(dev);
  dev.allocs('deferred');
  assert.equal(codeOf(() => t.alloc('buf', 10)), 'E_OWNERSHIP_UNKNOWN:DEVICE_ALLOC_OUTCOME_UNKNOWN');
  t.retryOrphans();
  assert.equal(t.stats().heldBytes, 10);
  dev.completeAll({ ok: false, effect: false });
  assert.equal(t.stats().allocInFlightCount, 0);
  assert.deepEqual({ ...t.retryOrphans() }, { attempted: 1, released: 1, remaining: 0 });
  assert.equal(t.stats().unknownResolvedAbsent, 1);
  audit(t, dev, 'absent');
});

test('F-01c E01 unobservable allocation attempt: permanent quarantine, charged against both budgets, dropped only by a confirmed device loss', () => {
  for (const mode of ['accessor', 'then-throws']) {
    const dev = device();
    const t = table(dev, 30, 2);
    dev.allocs(mode);
    assert.equal(codeOf(() => t.alloc('buf', 20)), 'E_OWNERSHIP_UNKNOWN:DEVICE_ALLOC_OUTCOME_UNKNOWN', mode);
    for (let i = 0; i < 100; i++) t.retryOrphans();
    assert.equal(dev.calls.owns, 0, `${mode}: never resolved by owns()`);
    assert.equal(t.stats().unobservableAsync, 1, mode);
    assert.equal(t.stats().allocInFlightCount, 1, mode);
    assert.equal(codeOf(() => t.alloc('buf', 11)), 'E_BUDGET_EXCEEDED:RESOURCE_BYTES', `${mode}: bytes`);
    const h = t.alloc('buf', 10);
    assert.equal(codeOf(() => t.alloc('buf', 1)), 'E_BUDGET_EXCEEDED:RESOURCE_COUNT', `${mode}: count`);
    t.free(h);
    audit(t, dev, mode);
    if (mode === 'then-throws') assert.equal(t.anomalies().filter((a) => a.kind === 'VOID_SETTLEMENT').length, 1, 'a settlement from a then() that threw is void');
    dev.live.clear();
    t.releaseAll({ deviceGone: true });
    assert.equal(t.stats().heldBytes, 0, `${mode}: a confirmed loss is reliable proof`);
  }
});

test('F-01d E01 in-flight allocation and in-flight release at the exact budget edge', () => {
  const dev = device();
  const t = table(dev, 50, 3);
  dev.allocs('deferred');
  assert.equal(codeOf(() => t.alloc('buf', 25)), 'E_OWNERSHIP_UNKNOWN:DEVICE_ALLOC_OUTCOME_UNKNOWN');
  const a = t.alloc('buf', 25);
  dev.frees('deferred');
  assert.equal(codeOf(() => t.free(a)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
  assert.equal(codeOf(() => t.alloc('buf', 1)), 'E_BUDGET_EXCEEDED:RESOURCE_BYTES');
  assert.equal(t.stats().heldBytes, 50);
  audit(t, dev, 'edge');
  dev.completeAll();
  for (let i = 0; i < 2; i++) t.retryOrphans();
  assert.equal(t.stats().heldBytes, 0);
  assert.equal(dev.live.size, 0);
});

// Re-entry vectors x every mutator. The observer also reads the ledger: it must already see the final state.
const MUTATORS = {
  alloc: (t) => t.alloc('buf', 1),
  free: (t, h) => t.free(h),
  replace: (t, h) => t.replace(h, 2),
  commit: (t, h) => t.commit(h),
  settle: (t) => t.settle(true),
  releaseAll: (t) => t.releaseAll({ deviceGone: true }),
  releaseAllHooks: (t) => t.releaseAll(),
  retryOrphans: (t) => t.retryOrphans(),
  bumpGeneration: (t) => t.bumpGeneration(),
};

test('F-02a E02/E08 every mutator is refused from a release-receipt observer, an allocation-answer observer and an owns() answer observer; reads see final state', () => {
  for (const [name, mutate] of Object.entries(MUTATORS)) {
    for (const vector of ['free-receipt', 'alloc-answer', 'owns-answer']) {
      const dev = device();
      let t;
      let other;
      const seen = [];
      const reenter = () => {
        try { mutate(t, other); seen.push('accepted'); } catch (e) { seen.push(e.code); }
        seen.push(t.stats()); // reads are allowed
      };
      const hostile = { then() { reenter(); } };
      if (vector === 'owns-answer') dev.hooks.owns = () => { dev.calls.owns++; return hostile; };
      t = table(dev);
      other = t.alloc('buf', 3);
      const target = t.alloc('buf', 5);
      if (vector === 'free-receipt') {
        dev.frees(() => hostile);
        assert.equal(codeOf(() => t.free(target)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
        const s = seen[1];
        assert.equal(s.liveCount, 1, `${name}: observer sees the handle already retired`);
        assert.equal(s.releasePendingCount, 1);
      } else if (vector === 'alloc-answer') {
        dev.allocs((id, b, place) => { place(id, b); return hostile; });
        assert.equal(codeOf(() => t.alloc('buf', 7)), 'E_OWNERSHIP_UNKNOWN:DEVICE_ALLOC_OUTCOME_UNKNOWN');
        assert.equal(seen[1].unknownCount, 1, `${name}: observer sees the reservation already quarantined`);
      } else {
        // an unknown (non in-flight) object so that owns() is asked
        dev.allocs((id, b, place) => { place(id, b); throw new Error('placed then failed'); });
        assert.equal(codeOf(() => t.alloc('buf', 7)), 'E_OWNERSHIP_UNKNOWN:DEVICE_ALLOC_OUTCOME_UNKNOWN');
        t.retryOrphans();
      }
      assert.equal(seen[0], 'E_REENTRANT', `${vector} -> ${name}: refused`);
      assert.ok(t.stats().reentryRefusals >= 1);
      audit(t, dev, `${vector} -> ${name}`);
      assert.equal(t.check(other).bytes, 3, `${vector} -> ${name}: unrelated handle untouched`);
    }
  }
});

test('F-02b E08 an ordinary handle is retired exactly once; free hook called once; no negative counters (thenable re-entering free/releaseAll/retry in sequence)', () => {
  const dev = device();
  let t;
  let h;
  const codes = [];
  dev.frees(() => ({ then() { for (const f of [() => t.free(h), () => t.retryOrphans(), () => t.releaseAll({ deviceGone: true }), () => t.releaseAll(), () => t.settle(true)]) { try { f(); codes.push('accepted'); } catch (e) { codes.push(e.code); } } } }));
  t = table(dev);
  h = t.alloc('buf', 20);
  assert.equal(codeOf(() => t.free(h)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
  assert.deepEqual(codes, Array(5).fill('E_REENTRANT'));
  assert.equal(dev.calls.free, 1);
  assert.equal(codeOf(() => t.free(h)), 'E_DOUBLE_FREE:ALREADY_FREED');
  const s = audit(t, dev, 'after');
  assert.equal(s.liveCount, 0);
  assert.equal(s.heldBytes, 20);
  assert.equal(s.frees, 1, 'one retire');
});

test('F-02c E02 Proxy handle and Proxy receipt traps cannot re-enter; a Proxy handle cannot redirect the freed device id', () => {
  const dev = device();
  let t;
  const codes = [];
  const tryReenter = () => { try { t.releaseAll({ deviceGone: true }); codes.push('accepted'); } catch (e) { codes.push(e.code); } };
  t = table(dev);
  const a = t.alloc('buf', 4);
  const b = t.alloc('buf', 6);
  let reads = 0;
  const proxyHandle = new Proxy({ ...a }, {
    getOwnPropertyDescriptor(target, key) { tryReenter(); return Reflect.getOwnPropertyDescriptor(target, key); },
    get(target, key) { reads++; return key === 'slot' ? b.slot : key === 'serial' ? b.serial : Reflect.get(target, key); }, // lies on a second read
  });
  t.free(proxyHandle);
  assert.ok(codes.length > 0 && codes.every((c) => c === 'E_REENTRANT'), JSON.stringify(codes));
  assert.equal(reads, 0, 'no [[Get]] on the handle: data descriptors only');
  assert.equal(t.check(b).bytes, 6, 'the other resource is untouched');
  assert.equal(dev.live.size, 1);
  audit(t, dev, 'proxy handle');
  // a Proxy receipt whose prototype trap re-enters: unobservable or not, nothing changes in the middle
  codes.length = 0;
  dev.frees(() => new Proxy({}, { getPrototypeOf() { tryReenter(); return null; }, getOwnPropertyDescriptor() { tryReenter(); return undefined; } }));
  assert.equal(codeOf(() => t.free(b)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
  assert.ok(codes.length > 0 && codes.every((c) => c === 'E_REENTRANT'), JSON.stringify(codes));
  audit(t, dev, 'proxy receipt');
  assert.equal(t.stats().heldBytes, 6);
});

// M0.1F-G01 (found by independent review): releaseAll() read its options before taking the lock.
test('F-02d G01 releaseAll options are read inside the lock, through an own data descriptor only; no getter runs; hostile options change nothing', () => {
  const setup = () => {
    const dev = device();
    const t = table(dev);
    const h = t.alloc('buf', 10);
    dev.frees('refuse');
    assert.equal(codeOf(() => t.free(t.alloc('buf', 5))), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED'); // one orphan in quarantine
    return { dev, t, h };
  };
  // 1. an accessor deviceGone that tries to re-enter: never run, call refused, nothing changes
  {
    const { dev, t, h } = setup();
    let getterRuns = 0;
    const reentry = [];
    const opts = Object.defineProperty({}, 'deviceGone', { enumerable: true, get() {
      getterRuns++;
      for (const f of [() => t.free(h), () => t.retryOrphans(), () => t.alloc('buf', 1)]) { try { f(); reentry.push('accepted'); } catch (e) { reentry.push(e.code); } }
      return true;
    } });
    const before = JSON.stringify(t.stats());
    assert.equal(codeOf(() => t.releaseAll(opts)), 'E_BAD_CONFIG:RELEASE_OPTIONS_ACCESSOR');
    assert.equal(getterRuns, 0, 'the getter never ran');
    assert.deepEqual(reentry, []);
    assert.equal(JSON.stringify(t.stats()), before, 'nothing changed');
    assert.equal(t.check(h).bytes, 10);
    audit(t, dev, 'accessor');
  }
  // 2. a Proxy whose traps try to re-enter: the traps run inside the lock, every re-entry is refused
  for (const answer of [true, false]) {
    const { dev, t, h } = setup();
    const reentry = [];
    const tryAll = () => { for (const f of [() => t.free(h), () => t.retryOrphans(), () => t.releaseAll(), () => t.bumpGeneration()]) { try { f(); reentry.push('accepted'); } catch (e) { reentry.push(e.code); } } };
    const opts = new Proxy({ deviceGone: answer }, {
      getOwnPropertyDescriptor(target, key) { tryAll(); return Reflect.getOwnPropertyDescriptor(target, key); },
      get(target, key) { tryAll(); return Reflect.get(target, key); },
      has(target, key) { tryAll(); return Reflect.has(target, key); },
    });
    if (answer) dev.live.clear(); // a confirmed loss
    assert.equal(t.releaseAll(opts), 1);
    assert.ok(reentry.length > 0 && reentry.every((c) => c === 'E_REENTRANT'), `${answer}: ${JSON.stringify(reentry)}`);
    assert.equal(t.stats().liveCount, 0);
    assert.equal(t.stats().orphanCount, answer ? 0 : 1, `${answer}: quarantine dropped only on a confirmed loss`);
    audit(t, dev, `proxy ${answer}`);
  }
  // 3. values other than a boolean are refused before anything is released; inherited values are not read
  for (const bad of [{ deviceGone: 1 }, { deviceGone: 'yes' }, { deviceGone: null }, null, 7, 'x']) {
    const { dev, t, h } = setup();
    const before = JSON.stringify(t.stats());
    assert.ok(codeOf(() => t.releaseAll(bad)).startsWith('E_BAD_CONFIG:RELEASE_OPTIONS'), JSON.stringify(bad));
    assert.equal(JSON.stringify(t.stats()), before);
    assert.equal(t.check(h).bytes, 10);
    audit(t, dev, `bad ${JSON.stringify(bad)}`);
  }
  {
    const { dev, t } = setup();
    assert.equal(t.releaseAll(Object.create({ deviceGone: true })), 1, 'inherited deviceGone is not read: released through the hooks');
    assert.equal(t.stats().orphanCount, 1, 'quarantine kept');
    audit(t, dev, 'inherited');
  }
  // 4. the ordinary forms keep working
  for (const ok of [undefined, {}, { deviceGone: undefined }, { deviceGone: false }]) {
    const { dev, t } = setup();
    assert.equal(t.releaseAll(ok), 1);
    assert.equal(t.stats().orphanCount, 1);
    audit(t, dev, `ok ${JSON.stringify(ok)}`);
  }
});

test('F-03a E03 settlement is one-shot: onFulfilled twice and onRejected inside then() -> one applied, two duplicates', () => {
  const dev = device();
  const t = table(dev);
  const h = t.alloc('buf', 8);
  dev.frees(() => ({ then(f, r) { f(); f(); r(new Error('x')); } }));
  assert.equal(codeOf(() => t.free(h)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
  assert.equal(t.ledger()[0].status, 'unknown', 'the queued first settlement was applied at the end of free()');
  assert.equal(t.ledger()[0].cause, 'ASYNC_SETTLED_FULFILLED');
  assert.equal(t.stats().asyncSettled, 1);
  assert.equal(t.stats().duplicateSettlements, 2);
  assert.deepEqual(t.anomalies().map((a) => a.kind), ['DUPLICATE_SETTLEMENT', 'DUPLICATE_SETTLEMENT']);
  audit(t, dev, 'one-shot');
});

test('F-03b E03 a prior attempt cannot settle the next attempt (both callbacks, any order); the new attempt keeps its own outcome', async () => {
  const dev = device();
  const t = table(dev);
  const h = t.alloc('buf', 20);
  dev.frees('deferred');
  assert.equal(codeOf(() => t.free(h)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
  const first = dev.pending.shift();
  const op1 = t.ledger()[0].attempt;
  first.t.fire('err'); // attempt 1 settles (rejected): the object stays
  assert.equal(t.ledger()[0].status, 'unknown');
  dev.frees('deferred');
  t.retryOrphans(); // owns()=held -> attempt 2
  const op2 = t.ledger()[0].attempt;
  assert.ok(op2 > op1, 'a new operation id');
  assert.equal(t.stats().releasePendingCount, 1);
  for (const how of ['ok', 'err', 'ok']) first.t.fire(how);
  assert.equal(t.stats().releasePendingCount, 1, 'attempt 2 untouched by attempt 1 callbacks');
  assert.equal(t.ledger()[0].attempt, op2);
  t.retryOrphans();
  assert.equal(dev.calls.free, 2, 'no extra free');
  assert.equal(t.stats().duplicateSettlements, 3);
  assert.ok(t.anomalies().every((a) => a.op === op1));
  dev.completeAll(); // attempt 2: released
  assert.deepEqual({ ...t.retryOrphans() }, { attempted: 1, released: 1, remaining: 0 });
  assert.equal(dev.calls.free, 2);
  audit(t, dev, 'resolved');
  await tick();
  assert.equal(unhandled, 0);
});

test('F-03c a settlement fired from inside another operation is queued and applied when that operation ends', () => {
  const dev = device();
  const t = table(dev);
  const a = t.alloc('buf', 5);
  dev.frees('deferred');
  assert.equal(codeOf(() => t.free(a)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
  const p = dev.pending.shift();
  let seenInside = null;
  dev.allocs((id, bytes, place) => { place(id, bytes); dev.complete(p); seenInside = t.stats().releasePendingCount; return true; });
  t.alloc('buf', 7);
  assert.equal(seenInside, 1, 'not applied in the middle of alloc()');
  assert.equal(t.stats().releasePendingCount, 0, 'applied when alloc() ended');
  assert.equal(t.stats().unknownCount, 1);
  audit(t, dev, 'queued');
});

test('F-04a late settlement after a confirmed device loss + generation bump never touches the new generation', () => {
  const dev = device();
  const t = table(dev);
  const old = t.alloc('buf', 10);
  dev.frees('deferred');
  dev.allocs('grant', 'deferred-placed');
  assert.equal(codeOf(() => t.free(old)), 'E_RELEASE_FAILED:DEVICE_FREE_FAILED');
  t.alloc('buf', 3);
  assert.equal(codeOf(() => t.alloc('buf', 4)), 'E_OWNERSHIP_UNKNOWN:DEVICE_ALLOC_OUTCOME_UNKNOWN');
  const oldPending = dev.pending.splice(0);
  dev.live.clear();
  t.releaseAll({ deviceGone: true });
  t.bumpGeneration();
  const fresh = t.alloc('buf', 30); // same slot 0, new generation
  assert.equal(fresh.slot, old.slot);
  for (const p of oldPending) { p.t.fire('ok'); p.t.fire('err'); }
  assert.equal(t.stats().lateSettlements, 2);
  assert.equal(t.stats().duplicateSettlements, 2);
  assert.ok(t.anomalies().every((a) => a.generation === 1));
  assert.equal(t.check(fresh).bytes, 30);
  assert.equal(t.stats().heldBytes, 30);
  audit(t, dev, 'after loss');
  t.free(fresh);
  assert.equal(dev.live.size, 0);
});

function hostileBackend() {
  const dev = device();
  let lost = false;
  let handle = null;
  const driver = stubDriver({
    deviceHooks: dev.hooks,
    isLost: () => lost,
    open(ctx) { handle = ctx.alloc('buf', 10); },
    close(ctx) { if (handle !== null && ctx !== null) { const h = handle; handle = null; try { ctx.free(h); } catch { /* quarantined by the ledger */ } } },
  });
  return { dev, backend: new RendererBackend(driver), setLost: (v) => { lost = v; } };
}

test('F-04b late settlement after dispose: applied only to its own quarantined attempt; duplicates ignored; retry resolves through owns()', () => {
  const { dev, backend } = hostileBackend();
  assert.equal(backend.init({ width: 8, height: 8, dpr: 1 }).ok, true);
  dev.frees('deferred');
  const r = backend.dispose();
  assert.equal(r.ok, false);
  assert.equal(view(backend).resources.releasePendingCount, 1);
  const p = dev.pending.shift();
  assert.equal(backend.dispose().ok, false, 'still in flight: a retry issues no second free');
  assert.equal(dev.calls.free, 1);
  dev.complete(p);
  p.t.fire('err');
  p.t.fire('ok');
  assert.equal(view(backend).resources.duplicateSettlements, 2);
  assert.equal(backend.dispose().ok, true, 'resolved: owns() says absent');
  assert.equal(dev.live.size, 0);
  assert.equal(dev.calls.free, 1);
});

test('F-04c lost backend with a release in flight: recovery denied until settlement; an old callback after recovery changes nothing', () => {
  const { dev, backend, setLost } = hostileBackend();
  assert.equal(backend.init({ width: 8, height: 8, dpr: 1 }).ok, true);
  const lostGeneration = view(backend).generation;
  // loss reported but the driver cannot prove anything about the in-flight release
  dev.frees('deferred');
  // force an unconfirmed loss through an unknown liveness answer
  setLost('maybe');
  assert.equal(backend.render(undefined).ok, false);
  assert.equal(view(backend).state, 'lost');
  assert.equal(view(backend).resources.releasePendingCount, 1);
  setLost(false);
  const rec = () => backend.init({ recovery: { explicit: true, lostGeneration } });
  assert.equal(rec().ok, false, 'fail closed while the release is in flight');
  const p = dev.pending.shift();
  dev.complete(p);
  const r = rec();
  assert.equal(r.ok, true, JSON.stringify(r.error ?? null));
  const before = view(backend).resources;
  p.t.fire('ok');
  p.t.fire('err');
  const after = view(backend).resources;
  assert.equal(after.duplicateSettlements, before.duplicateSettlements + 2);
  assert.equal(after.liveBytes, before.liveBytes, 'new generation untouched');
  assert.equal(after.heldBytes, 10);
  assert.equal(dev.live.size, 1);
  assert.equal(backend.dispose().ok, true);
  assert.equal(dev.live.size, 0);
});

test('F-05 hostile soak: 3,000 xorshift steps of delayed/duplicated/re-entrant/out-of-order settlements and losses; audit every step', async () => {
  const dev = device();
  let t;
  let seed = 0x5eed_f00d;
  const next = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
  const reentry = { tried: 0, accepted: 0 };
  const hostileThen = (inner) => ({
    then(f, r) {
      inner.push([f, r]);
      reentry.tried++;
      const m = next() % 4;
      try { if (m === 0) t.retryOrphans(); else if (m === 1) t.releaseAll({ deviceGone: true }); else if (m === 2) t.alloc('buf', 1); else t.settle(true); reentry.accepted++; } catch (e) { assert.equal(e.code, 'E_REENTRANT'); }
    },
  });
  const fired = []; // old observer pairs kept for duplicate / out-of-order fires
  t = table(dev, 300, 16);
  let handles = [];
  const counts = { alloc: 0, free: 0, retry: 0, complete: 0, dup: 0, loss: 0 };
  for (let step = 0; step < 3000; step++) {
    const q = next() % 100;
    if (q < 35) {
      const m = next() % 8;
      dev.allocs(['grant', 'grant', 'grant', 'refuse', 'deferred', 'deferred-placed', 'then-throws', 'grant'][m]);
      try { handles.push(t.alloc('buf', 1 + (next() % 30))); } catch (e) { assert.ok(['E_ALLOC_FAILED', 'E_OWNERSHIP_UNKNOWN', 'E_BUDGET_EXCEEDED'].includes(e.code), e.code); if (e.code === 'E_BUDGET_EXCEEDED') dev.clearPlans(); }
      counts.alloc++;
    } else if (q < 60 && handles.length > 0) {
      const h = handles.splice(next() % handles.length, 1)[0];
      const m = next() % 5;
      if (m === 0) dev.frees('deferred');
      else if (m === 1) dev.frees('refuse');
      else if (m === 2) { const inner = []; fired.push(inner); dev.frees(() => hostileThen(inner)); } else dev.frees('ok');
      try { t.free(h); } catch (e) { assert.equal(e.code, 'E_RELEASE_FAILED'); }
      counts.free++;
    } else if (q < 75) {
      t.retryOrphans();
      counts.retry++;
    } else if (q < 88) {
      if (dev.pending.length > 0) {
        const p = dev.pending.splice(next() % dev.pending.length, 1)[0];
        dev.complete(p, { ok: (next() & 1) === 1, effect: (next() % 3) !== 0 });
        fired.push(p.t.observers);
      }
      counts.complete++;
    } else if (q < 98) {
      if (fired.length > 0) {
        const obs = fired[next() % fired.length];
        if (obs.length > 0) { const [f, r] = obs[next() % obs.length]; ((next() & 1) ? f : r)(undefined); }
      }
      counts.dup++;
    } else {
      dev.pending.length = 0; // the device is gone; whatever was in flight will only ever settle late
      dev.live.clear();
      t.releaseAll({ deviceGone: true });
      t.bumpGeneration();
      handles = [];
      counts.loss++;
    }
    audit(t, dev, `step ${step}`);
  }
  assert.equal(reentry.accepted, 0, 'no re-entry accepted');
  // drain: complete what is pending, release live, retry; then only permanent quarantine may stay
  dev.completeAll({ ok: true, effect: true });
  for (const h of handles.splice(0)) { try { t.free(h); } catch (e) { assert.equal(e.code, 'E_RELEASE_FAILED'); } }
  for (let i = 0; i < 8; i++) { dev.completeAll(); t.retryOrphans(); }
  const s = audit(t, dev, 'end');
  assert.ok(t.ledger().every((e) => e.allocInFlight === true || e.cause === 'ASYNC_RECEIPT_UNOBSERVABLE' || e.status === 'release-pending'), 'only never-settling attempts remain');
  dev.live.clear();
  t.releaseAll({ deviceGone: true });
  assert.equal(t.stats().heldBytes, 0);
  console.log(`# F-05 ${JSON.stringify({ counts, reentry, ...Object.fromEntries(['unknownAllocs', 'asyncReceipts', 'asyncSettled', 'allocSettled', 'allocInFlightSkips', 'duplicateSettlements', 'staleSettlements', 'voidSettlements', 'lateSettlements', 'reentryRefusals', 'unobservableAsync', 'peakBytes'].map((k) => [k, s[k]])) })}`);
  await tick();
  assert.equal(unhandled, 0);
});
