// ALDOL ENGINE NEXT M0.1B — bounded resource ledger with generation-checked handles.
// Bookkeeping only: it never touches a real device. Device effects go through hooks, so a test can
// cross-check "the ledger says released" against "the device says released".
//
// Ownership of a live resource (M0.1B):
//   committed  owned by the driver until it frees it or the backend closes
//   pending    allocated during the current driver call; committed when that call succeeds, released
//              (rolled back) when it fails, unless the driver called commit(handle) first
//   transient  scoped to the current driver call; always released when the call ends
// A release the device did not confirm does not disappear: the handle is retired and the device
// object becomes an ORPHAN that stays in the ledger, stays counted against the budget and can be
// retried. Nothing in this file swallows a failed release.
//
// Budget (M0.1B): maxBytes and maxResources bound what the DEVICE may hold at any instant, that is
// live + orphan, including the moment inside replace() where the old and the new object coexist.
//
// M0.1D device ownership (C-01, C-02). The hook contract stays SYNCHRONOUS (see docs/CONTRACT_M0.1D.md):
//   alloc(id, kind, bytes)  exactly true  -> granted, the device holds id
//                           exactly false -> refused, the device holds nothing for id
//                           anything else (throw, thenable, other value) -> OWNERSHIP UNKNOWN
//   free(id)                a primitive other than false -> confirmed release
//                           exactly false or a throw     -> refused, the object stays (orphan)
//                           a thenable                   -> NOT a confirmation: release-pending
//                           any other object / function  -> not a receipt: refused (orphan)
//   owns(id)  (optional)    exactly true -> held, exactly false -> absent, anything else -> unknown
// Every device object whose release is not confirmed stays in the quarantine list ("orphans") with a
// status: 'orphan' (held, retry free), 'release-pending' (an asynchronous release is in flight: no
// second free is issued), 'unknown' (ownership unknown: resolved only by owns(), by a device that
// confirmed its own loss, or by an explicit host abandon). All of them stay charged against both
// budgets and are reported as unreleased. Nothing here frees the ledger before a synchronous
// confirmation, and a settlement that arrives later never counts as one.
// Each allocation reserves a unique device id (table, generation, slot, serial) before the hook runs;
// an id whose outcome is unknown is never reused.
//
// M0.1F async transaction boundary (E01, E02/E08, E03; see docs/CONTRACT_M0.1F.md):
//   * One operation lock. Every public mutation (alloc, commit, free, replace, settle, releaseAll,
//     retryOrphans, bumpGeneration) holds it from its first read of untrusted input to its last state
//     change (M0.1F-G01: releaseAll options included; no parameter destructuring of untrusted input). Anything that runs untrusted code while it is held (a device hook, a Proxy trap or an
//     accessor on a handle or an answer, a `then` method) cannot re-enter: E_REENTRANT.
//   * Untrusted `then` methods are never called in the middle of a state change. They are queued and
//     called at the end of the operation, after every counter is final, still under the lock.
//   * Each asynchronous attempt (an allocation answered by a thenable, a release answered by a
//     thenable) gets a one-shot attempt token: unique operation id, kind, generation. A settlement is
//     applied only if its token is still open AND is the record's current attempt AND the record is
//     still quarantined. Duplicate, voided, stale and late settlements change nothing and are recorded
//     as anomalies (bounded log). A settlement that arrives while the lock is held is queued and
//     applied when the operation ends.
//   * An allocation answered by a thenable is IN FLIGHT until that thenable settles. While it is in
//     flight, owns() is not asked: a transient owns()=false is not proof of absence and owns()=true
//     does not end the attempt. An unobservable allocation attempt never settles: it stays charged
//     (permanent quarantine) until the device confirms its own loss or the host abandons it.
//   Trust boundary: this is a bookkeeping guard inside one JS realm, not a sandbox. A driver or a Proxy
//   can lie (owns(), receipts, settlements); the ledger then stays internally consistent and charged
//   conservatively, but it cannot detect the lie and it never reclaims real GPU memory it cannot see.

import { ContractError, ErrorCode } from './errors.mjs';

export const RESOURCE_HARD_LIMITS = Object.freeze({
  maxBytes: 0x40000000, // 1 GiB bookkeeping ceiling for this lab
  maxResources: 65536,
});

export const Scope = Object.freeze({ COMMITTED: 'committed', PENDING: 'pending', TRANSIENT: 'transient' });
const SCOPES = Object.freeze(Object.values(Scope));

export const LEDGER_LIST_MAX = 1024;
export const ANOMALY_LOG_MAX = 64;

const KIND = /^[a-z][a-z0-9-]{0,31}$/;
let nextTableId = 1;

const err = (code, reason, message) => new ContractError(code, reason, message);

export const QuarantineStatus = Object.freeze({ ORPHAN: 'orphan', RELEASE_PENDING: 'release-pending', UNKNOWN: 'unknown' });

// Looks for a `then` on a value without running getters. Returns null for primitives,
// { thenable: false } for a plain object, { thenable: true, then } for a thenable whose then is a data
// property, { thenable: true, then: null } when `then` is an accessor or the lookup threw (the value
// may be asynchronous but cannot be observed safely). Proxy traps can still run (H-M01B-05).
function thenOf(value) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return null;
  try {
    let o = value;
    for (let depth = 0; o !== null && depth < 64; depth++) {
      const d = Object.getOwnPropertyDescriptor(o, 'then');
      if (d !== undefined) {
        if (!('value' in d)) return { thenable: true, then: null };
        return typeof d.value === 'function' ? { thenable: true, then: d.value } : { thenable: false };
      }
      o = Object.getPrototypeOf(o);
    }
    return { thenable: false };
  } catch {
    return { thenable: true, then: null };
  }
}

// Attaches settlement observers to a thenable. Returns false when it cannot be observed.
// Only ever called from #flushObservers (end of an operation, operation lock held).
function observe(info, value, onFulfilled, onRejected) {
  if (info === null || !info.thenable || info.then === null) return false;
  try {
    info.then.call(value, onFulfilled, onRejected);
    return true;
  } catch {
    return false;
  }
}

class ReceiptError extends ContractError {
  constructor(reason, value, info) {
    super(ErrorCode.RELEASE_FAILED, reason, 'the device did not give a synchronous release receipt');
    this.receipt = value;
    this.info = info;
  }
}

// Own data property or undefined: a handle is plain data, accessors on it are never run.
function dataField(obj, name) {
  const d = Object.getOwnPropertyDescriptor(obj, name);
  return d !== undefined && 'value' in d ? d.value : undefined;
}

export class ResourceTable {
  #id = nextTableId++;
  #generation = 1;
  #maxBytes;
  #maxResources;
  #hooks;
  #slots = []; // { serial, kind, bytes, live, scope, lastFreedSerial }
  #freeSlots = [];
  #serial = 0;
  #liveBytes = 0;
  #liveCount = 0;
  #pendingCount = 0;
  #transientCount = 0;
  #orphans = []; // { id, kind, bytes, attempts }
  #orphanBytes = 0;
  #peakBytes = 0;
  #allocs = 0;
  #frees = 0;
  #failedAllocs = 0;
  #rejected = 0;
  #releaseFailures = 0;
  #releaseRetries = 0;
  #retryFailures = 0;
  #orphansRecovered = 0;
  #orphansDroppedWithDevice = 0;
  #rolledBack = 0;
  #busy = false; // M0.1F: operation lock, held for the whole of every public mutation
  #observers = []; // M0.1F: { token, info, value } to observe at the end of the current operation
  #settlements = []; // M0.1F: settlements that arrived while the lock was held
  #opSeq = 0; // M0.1F: attempt token ids, unique per table
  #anomalies = []; // M0.1F: bounded log of ignored settlements
  #anomalyCount = 0;
  #duplicateSettlements = 0;
  #staleSettlements = 0;
  #voidSettlements = 0;
  #allocSettled = 0;
  #allocInFlightSkips = 0;
  #reentryRefusals = 0;
  #lastFree = null; // outcome of the last unconfirmed device release
  #unknownAllocs = 0;
  #asyncReceipts = 0;
  #asyncSettled = 0;
  #lateSettlements = 0;
  #unobservable = 0;
  #inFlightSkips = 0;
  #unknownResolvedAbsent = 0;
  #unknownResolvedHeld = 0;
  #unknownUnresolved = 0;

  /**
   * @param {{maxBytes:number,maxResources:number}} budget
   * @param {{alloc?:(id:string,kind:string,bytes:number)=>boolean, free?:(id:string)=>(void|boolean), owns?:(id:string)=>boolean}} [hooks]
   *   alloc: exactly true grants, exactly false refuses, anything else leaves ownership UNKNOWN.
   *   free: a synchronous primitive other than false confirms; false or a throw refuses; a thenable
   *   is a release in flight, never a confirmation. owns (optional) resolves UNKNOWN ownership.
   */
  constructor(budget, hooks = {}) {
    const { maxBytes, maxResources } = budget ?? {};
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > RESOURCE_HARD_LIMITS.maxBytes) {
      throw err(ErrorCode.BAD_CONFIG, 'BUDGET_MAX_BYTES', 'maxBytes must be an integer in 1..2^30');
    }
    if (!Number.isSafeInteger(maxResources) || maxResources < 1 || maxResources > RESOURCE_HARD_LIMITS.maxResources) {
      throw err(ErrorCode.BAD_CONFIG, 'BUDGET_MAX_RESOURCES', 'maxResources must be an integer in 1..65536');
    }
    const rawAlloc = hooks?.alloc ?? (() => true);
    const rawFree = hooks?.free ?? (() => {});
    const rawOwns = hooks?.owns ?? null;
    if (typeof rawAlloc !== 'function' || typeof rawFree !== 'function') {
      throw err(ErrorCode.BAD_CONFIG, 'DEVICE_HOOKS', 'device hooks must be functions');
    }
    if (rawOwns !== null && typeof rawOwns !== 'function') throw err(ErrorCode.BAD_CONFIG, 'DEVICE_HOOKS', 'device hooks must be functions');
    this.#maxBytes = maxBytes;
    this.#maxResources = maxResources;
    this.#hooks = {
      alloc: rawAlloc,
      free: (id) => {
        const receipt = rawFree(id);
        if (receipt === false) throw err(ErrorCode.RELEASE_FAILED, 'DEVICE_FREE_REFUSED', 'device refused the release');
        const info = thenOf(receipt);
        if (info === null) return; // synchronous primitive receipt: confirmed
        throw new ReceiptError(info.thenable ? 'DEVICE_FREE_ASYNC' : 'DEVICE_FREE_NOT_A_RECEIPT', receipt, info);
      },
      owns: rawOwns,
    };
  }

  get generation() {
    return this.#generation;
  }

  #deviceId(slot, serial) {
    return `t${this.#id}.g${this.#generation}.s${slot}.n${serial}`;
  }

  #checkRequest(kind, bytes) {
    if (typeof kind !== 'string' || !KIND.test(kind)) throw err(ErrorCode.BAD_CONFIG, 'RESOURCE_KIND', 'invalid resource kind');
    if (!Number.isSafeInteger(bytes) || bytes < 1) throw err(ErrorCode.BAD_CONFIG, 'RESOURCE_BYTES', 'bytes must be a positive integer');
  }

  // M0.1F operation lock. Table mutations are not allowed while another one runs: not from a device
  // hook, not from a `then` observer, not from a Proxy trap or accessor met while reading an untrusted
  // value. The lock is held until every queued observer has been attached and every settlement that
  // arrived meanwhile has been applied.
  #run(fn) {
    if (this.#busy) {
      this.#reentryRefusals++;
      throw err(ErrorCode.REENTRANT, 'DEVICE_HOOK_REENTRY', 'the resource ledger was called while another ledger operation (device hook, receipt observer, accessor or Proxy trap) was running');
    }
    this.#busy = true;
    try {
      return fn();
    } finally {
      try {
        this.#flushObservers();
        this.#drainSettlements();
        this.#checkCounters();
      } finally {
        this.#busy = false;
      }
    }
  }

  #hook(fn, ...args) {
    return fn(...args); // the caller holds the operation lock
  }

  // Counters can never go negative; if they ever did, the ledger is corrupt: fail loudly.
  #checkCounters() {
    if (this.#liveCount < 0 || this.#liveBytes < 0 || this.#orphanBytes < 0 || this.#pendingCount < 0 || this.#transientCount < 0
      || this.#liveCount > this.#slots.length || this.#pendingCount + this.#transientCount > this.#liveCount) {
      throw err(ErrorCode.INTERNAL, 'LEDGER_COUNTER_CORRUPT', 'resource ledger counters are inconsistent');
    }
  }

  // Opens a one-shot attempt token for an asynchronous answer and queues its observation.
  #watch(record, kind, info, value) {
    const token = { op: ++this.#opSeq, kind, record, generation: this.#generation, state: 'open' };
    record.attempt = token;
    this.#observers.push({ token, info, value });
    return token;
  }

  // Calls queued untrusted `then` methods. Lock held, state final: a re-entrant call throws inside the
  // observer and cannot change the ledger.
  #flushObservers() {
    while (this.#observers.length > 0) {
      const { token, info, value } = this.#observers.shift();
      if (token === null) {
        observe(info, value, () => {}, () => {}); // owns() answered a thenable: only silence a rejection
        continue;
      }
      const observed = observe(info, value, () => this.#onSettle(token, 'FULFILLED'), () => this.#onSettle(token, 'REJECTED'));
      if (observed) continue;
      this.#unobservable++;
      if (token.state === 'open') token.state = 'void'; // can never settle; anything later is an anomaly
      if (token.kind === 'release' && token.record.attempt === token) token.record.cause = 'ASYNC_RECEIPT_UNOBSERVABLE';
    }
  }

  #onSettle(token, how) {
    if (this.#busy) this.#settlements.push({ token, how });
    else this.#applySettlement(token, how);
  }

  #drainSettlements() {
    while (this.#settlements.length > 0) {
      const { token, how } = this.#settlements.shift();
      this.#applySettlement(token, how);
    }
  }

  #anomaly(kind, token, how) {
    this.#anomalyCount++;
    this.#anomalies.push(Object.freeze({ kind, op: token.op, attempt: token.kind, id: token.record.id, generation: token.generation, how }));
    if (this.#anomalies.length > ANOMALY_LOG_MAX) this.#anomalies.shift();
  }

  // One-shot settlement. Applied only to the current attempt of a record still in quarantine.
  // Never releases the ledger: a release settlement only makes the record UNKNOWN (resolved through
  // owns()), an allocation settlement only ends the in-flight state.
  #applySettlement(token, how) {
    if (token.state !== 'open') {
      if (token.state === 'settled') { this.#duplicateSettlements++; this.#anomaly('DUPLICATE_SETTLEMENT', token, how); }
      else { this.#voidSettlements++; this.#anomaly('VOID_SETTLEMENT', token, how); }
      return;
    }
    token.state = 'settled';
    const record = token.record;
    if (!this.#orphans.includes(record)) { this.#lateSettlements++; this.#anomaly('LATE_SETTLEMENT', token, how); return; }
    if (record.attempt !== token) { this.#staleSettlements++; this.#anomaly('STALE_SETTLEMENT', token, how); return; }
    record.attempt = null;
    record.settled = true;
    if (token.kind === 'alloc') {
      record.allocInFlight = false;
      this.#allocSettled++;
      return;
    }
    if (record.status !== QuarantineStatus.RELEASE_PENDING) { this.#staleSettlements++; this.#anomaly('STALE_SETTLEMENT', token, how); return; }
    record.status = QuarantineStatus.UNKNOWN;
    record.cause = `ASYNC_SETTLED_${how}`;
    this.#asyncSettled++;
  }

  // Reservation -> device. Granted: returns. Refused: throws E_ALLOC_FAILED, nothing is charged.
  // Any other outcome: the reserved id is quarantined as UNKNOWN (charged, never reused) and
  // E_OWNERSHIP_UNKNOWN is thrown.
  #deviceAlloc(id, kind, bytes, serial) {
    let answer;
    let threw = false;
    try {
      answer = this.#hook(this.#hooks.alloc, id, kind, bytes);
    } catch {
      threw = true;
    }
    if (!threw && answer === true) return;
    if (!threw && answer === false) {
      this.#failedAllocs++;
      throw err(ErrorCode.ALLOC_FAILED, 'DEVICE_ALLOC_FAILED', `device refused ${bytes} bytes for ${kind}`);
    }
    const info = threw ? null : thenOf(answer);
    const cause = threw ? 'ALLOC_THREW' : info !== null && info.thenable ? 'ALLOC_ASYNC' : 'ALLOC_NOT_A_GRANT';
    this.#serial = serial; // the reserved id is burnt: never handed out again
    const record = this.#addQuarantine(id, kind, bytes, QuarantineStatus.UNKNOWN, cause);
    if (info !== null && info.thenable) {
      // E01: in flight until the thenable settles; owns() is not asked before that
      record.allocInFlight = true;
      this.#watch(record, 'alloc', info, answer);
    }
    this.#unknownAllocs++;
    this.#notePeak(this.#liveBytes + this.#orphanBytes);
    throw err(ErrorCode.OWNERSHIP_UNKNOWN, 'DEVICE_ALLOC_OUTCOME_UNKNOWN', `the device did not answer the allocation of ${bytes} bytes for ${kind} with true or false; ownership of ${id} is unknown and it stays charged`);
  }

  // true only when the device confirmed the release synchronously. Otherwise #lastFree says why.
  #deviceFree(id) {
    return this.#confirmRelease(() => this.#hooks.free(id));
  }

  // Runs one release hook call (inside the re-entry guard) and classifies its answer.
  #confirmRelease(callHook) {
    this.#lastFree = null;
    try {
      this.#hook(callHook);
      return true;
    } catch (e) {
      if (e instanceof ReceiptError && e.info.thenable) this.#lastFree = { status: QuarantineStatus.RELEASE_PENDING, cause: 'ASYNC_RECEIPT', receipt: e.receipt, info: e.info };
      else if (e instanceof ReceiptError) this.#lastFree = { status: QuarantineStatus.ORPHAN, cause: 'NOT_A_RECEIPT' };
      else if (e instanceof ContractError && e.reason === 'DEVICE_FREE_REFUSED') this.#lastFree = { status: QuarantineStatus.ORPHAN, cause: 'REFUSED' };
      else if (e instanceof ContractError && e.code === ErrorCode.REENTRANT) this.#lastFree = { status: QuarantineStatus.ORPHAN, cause: 'HOOK_REENTRY' };
      else this.#lastFree = { status: QuarantineStatus.ORPHAN, cause: 'THREW' };
      return false;
    }
  }

  #addQuarantine(id, kind, bytes, status, cause) {
    if (this.#orphans.some((o) => o.id === id)) throw err(ErrorCode.INTERNAL, 'QUARANTINE_DUPLICATE', `device id ${id} is already quarantined`);
    const record = { id, kind, bytes, attempts: 1, status, cause, generation: this.#generation, settled: false, attempt: null, allocInFlight: false };
    this.#orphans.push(record);
    this.#orphanBytes += bytes;
    return record;
  }

  // Applies the outcome of an unconfirmed release (#lastFree) to a quarantine record.
  #applyFreeOutcome(record) {
    const outcome = this.#lastFree ?? { status: QuarantineStatus.ORPHAN, cause: 'THREW' };
    record.status = outcome.status;
    record.cause = outcome.cause;
    record.settled = false;
    record.attempt = null;
    if (outcome.status === QuarantineStatus.RELEASE_PENDING) {
      // A release in flight. Its settlement, whatever the outcome, is not a confirmation: the record
      // becomes UNKNOWN and is resolved through owns() (#applySettlement).
      this.#asyncReceipts++;
      this.#watch(record, 'release', outcome.info, outcome.receipt);
    }
  }

  #quarantine(id, kind, bytes) {
    const record = this.#addQuarantine(id, kind, bytes, QuarantineStatus.ORPHAN, 'THREW');
    this.#applyFreeOutcome(record);
    this.#releaseFailures++;
  }

  // Takes a live entry out of the live set. An unconfirmed release moves it to the orphan list.
  #retire(slot, entry, confirmed) {
    if (!confirmed) this.#quarantine(this.#deviceId(slot, entry.serial), entry.kind, entry.bytes);
    if (entry.scope === Scope.PENDING) this.#pendingCount--;
    else if (entry.scope === Scope.TRANSIENT) this.#transientCount--;
    entry.live = false;
    entry.lastFreedSerial = entry.serial;
    this.#liveCount--;
    this.#liveBytes -= entry.bytes;
    this.#frees++;
    this.#freeSlots.push(slot);
  }

  #notePeak(bytes) {
    if (bytes > this.#peakBytes) this.#peakBytes = bytes;
  }

  /**
   * Allocates or throws E_BUDGET_EXCEEDED / E_ALLOC_FAILED. A failed alloc changes nothing.
   * Orphans count against both budgets: the device may still hold them.
   */
  alloc(kind, bytes, scope = Scope.COMMITTED) {
    return this.#run(() => this.#alloc(kind, bytes, scope));
  }

  #alloc(kind, bytes, scope) {
    this.#checkRequest(kind, bytes);
    if (!SCOPES.includes(scope)) throw err(ErrorCode.BAD_CONFIG, 'RESOURCE_SCOPE', 'invalid resource scope');
    if (this.#liveCount + this.#orphans.length + 1 > this.#maxResources) {
      this.#rejected++;
      throw err(ErrorCode.BUDGET_EXCEEDED, 'RESOURCE_COUNT', `resource count budget ${this.#maxResources} exceeded`);
    }
    if (this.#liveBytes + this.#orphanBytes + bytes > this.#maxBytes) {
      this.#rejected++;
      throw err(ErrorCode.BUDGET_EXCEEDED, 'RESOURCE_BYTES', `byte budget ${this.#maxBytes} exceeded`);
    }
    const slot = this.#freeSlots.length > 0 ? this.#freeSlots[this.#freeSlots.length - 1] : this.#slots.length;
    const serial = this.#serial + 1;
    this.#deviceAlloc(this.#deviceId(slot, serial), kind, bytes, serial);
    // Commit only after the device granted the allocation.
    this.#serial = serial;
    if (slot === this.#slots.length) this.#slots.push({ serial: 0, kind: '', bytes: 0, live: false, scope: Scope.COMMITTED, lastFreedSerial: 0 });
    else this.#freeSlots.pop();
    const entry = this.#slots[slot];
    entry.serial = serial;
    entry.kind = kind;
    entry.bytes = bytes;
    entry.live = true;
    entry.scope = scope;
    this.#liveCount++;
    this.#liveBytes += bytes;
    if (scope === Scope.PENDING) this.#pendingCount++;
    else if (scope === Scope.TRANSIENT) this.#transientCount++;
    this.#allocs++;
    this.#notePeak(this.#liveBytes + this.#orphanBytes);
    return Object.freeze({ table: this.#id, generation: this.#generation, slot, serial, kind, bytes });
  }

  // Returns the live entry for a handle or throws a precise error. Handles are plain data: the
  // table trusts numbers, never object identity, and reads own data properties only.
  #resolve(handle) {
    if (handle === null || typeof handle !== 'object') throw err(ErrorCode.STALE_HANDLE, 'NOT_A_HANDLE', 'value is not a handle');
    const table = dataField(handle, 'table');
    const generation = dataField(handle, 'generation');
    const slot = dataField(handle, 'slot');
    const serial = dataField(handle, 'serial');
    if (table !== this.#id) throw err(ErrorCode.STALE_HANDLE, 'FOREIGN_TABLE', 'handle belongs to another backend');
    if (!Number.isSafeInteger(generation) || !Number.isSafeInteger(slot) || !Number.isSafeInteger(serial)) {
      throw err(ErrorCode.STALE_HANDLE, 'MALFORMED_HANDLE', 'handle fields are malformed');
    }
    if (generation !== this.#generation) {
      throw err(ErrorCode.GENERATION_MISMATCH, 'DEVICE_GENERATION', `handle generation ${generation}, device generation ${this.#generation}`);
    }
    const entry = slot >= 0 && slot < this.#slots.length ? this.#slots[slot] : undefined;
    if (entry === undefined || serial < 1) throw err(ErrorCode.STALE_HANDLE, 'UNKNOWN_SLOT', 'handle does not name a slot');
    if (entry.live && entry.serial === serial) return entry;
    if (entry.lastFreedSerial === serial) throw err(ErrorCode.DOUBLE_FREE, 'ALREADY_FREED', 'resource was already released');
    throw err(ErrorCode.STALE_HANDLE, entry.live ? 'SLOT_REUSED' : 'NOT_LIVE', 'handle does not name a live resource');
  }

  /** Throws unless the handle names a live resource of the current generation. */
  check(handle) {
    const entry = this.#resolve(handle);
    return Object.freeze({ kind: entry.kind, bytes: entry.bytes, scope: entry.scope });
  }

  /**
   * Makes a pending allocation survive a later failure of the same driver call (explicit partial
   * cache). No effect on a committed resource. A transient cannot be committed.
   */
  commit(handle) {
    return this.#run(() => this.#commit(handle));
  }

  #commit(handle) {
    const entry = this.#resolve(handle);
    if (entry.scope === Scope.TRANSIENT) throw err(ErrorCode.BAD_CONFIG, 'TRANSIENT_NOT_COMMITTABLE', 'a transient allocation cannot be committed');
    if (entry.scope === Scope.PENDING) {
      entry.scope = Scope.COMMITTED;
      this.#pendingCount--;
    }
    return handle;
  }

  /**
   * Releases one resource or throws E_DOUBLE_FREE / E_STALE_HANDLE / E_GENERATION_MISMATCH.
   * If the device does not confirm, the handle is still retired, the object is quarantined as an
   * orphan and E_RELEASE_FAILED is thrown.
   */
  free(handle) {
    return this.#run(() => this.#free(handle));
  }

  #free(handle) {
    const entry = this.#resolve(handle);
    const slot = dataField(handle, 'slot');
    // M0.1F: the device id comes from the ledger (slot read once, serial from the entry), never from a
    // second read of the handle: a Proxy handle could answer differently the second time.
    const id = this.#deviceId(slot, entry.serial);
    const confirmed = this.#confirmRelease(() => {
      this.#hooks.free(id);
    });
    this.#retire(slot, entry, confirmed);
    if (!confirmed) throw err(ErrorCode.RELEASE_FAILED, 'DEVICE_FREE_FAILED', 'the device did not confirm the release; the resource is quarantined');
  }

  /**
   * Swaps a live resource for one of a new size: the new object is allocated first, then the old
   * one is released, so a refused allocation leaves the old resource exactly as it was. The price
   * is that both exist for a moment: old + new must fit the budget (RESOURCE_BYTES_PEAK otherwise).
   * A driver that cannot afford the overlap frees and allocates itself and accepts the gap.
   */
  replace(handle, bytes) {
    return this.#run(() => this.#replace(handle, bytes));
  }

  #replace(handle, bytes) {
    const entry = this.#resolve(handle);
    const slot = dataField(handle, 'slot');
    this.#checkRequest(entry.kind, bytes);
    const held = this.#liveBytes + this.#orphanBytes;
    if (held - entry.bytes + bytes > this.#maxBytes) {
      this.#rejected++;
      throw err(ErrorCode.BUDGET_EXCEEDED, 'RESOURCE_BYTES', `byte budget ${this.#maxBytes} exceeded`);
    }
    if (held + bytes > this.#maxBytes) {
      this.#rejected++;
      throw err(ErrorCode.BUDGET_EXCEEDED, 'RESOURCE_BYTES_PEAK', `old and new together exceed the byte budget ${this.#maxBytes} during the swap`);
    }
    if (this.#liveCount + this.#orphans.length + 1 > this.#maxResources) {
      this.#rejected++;
      throw err(ErrorCode.BUDGET_EXCEEDED, 'RESOURCE_COUNT_PEAK', `old and new together exceed the resource count budget ${this.#maxResources} during the swap`);
    }
    const serial = this.#serial + 1;
    const oldId = this.#deviceId(slot, entry.serial);
    this.#deviceAlloc(this.#deviceId(slot, serial), entry.kind, bytes, serial);
    this.#notePeak(held + bytes); // the overlap is real device memory
    const confirmed = this.#deviceFree(oldId);
    if (!confirmed) this.#quarantine(oldId, entry.kind, entry.bytes);
    this.#serial = serial;
    this.#liveBytes += bytes - entry.bytes;
    entry.lastFreedSerial = entry.serial;
    entry.serial = serial;
    entry.bytes = bytes;
    this.#allocs++;
    this.#frees++;
    if (!confirmed) {
      throw err(ErrorCode.RELEASE_FAILED, 'DEVICE_FREE_FAILED', 'replace: the device did not confirm the release of the old object; it is quarantined, the new one is live');
    }
    return Object.freeze({ table: this.#id, generation: this.#generation, slot, serial, kind: entry.kind, bytes });
  }

  /**
   * Ends a driver call. Transients are always released. Pending allocations are committed when the
   * call succeeded and released when it failed. Never throws: an unconfirmed release is quarantined
   * and counted in the returned report and in stats().
   */
  settle(failed = false) {
    return this.#run(() => this.#settle(failed));
  }

  #settle(failed) {
    let transientsFreed = 0;
    let rolledBack = 0;
    let committed = 0;
    let unconfirmed = 0;
    if (this.#pendingCount + this.#transientCount > 0) {
      for (let slot = 0; slot < this.#slots.length; slot++) {
        const entry = this.#slots[slot];
        if (!entry.live || entry.scope === Scope.COMMITTED) continue;
        if (entry.scope === Scope.PENDING && !failed) {
          entry.scope = Scope.COMMITTED;
          this.#pendingCount--;
          committed++;
          continue;
        }
        const wasTransient = entry.scope === Scope.TRANSIENT;
        const confirmed = this.#deviceFree(this.#deviceId(slot, entry.serial));
        this.#retire(slot, entry, confirmed);
        if (wasTransient) transientsFreed++;
        else {
          rolledBack++;
          this.#rolledBack++;
        }
        if (!confirmed) unconfirmed++;
      }
    }
    return Object.freeze({ transientsFreed, rolledBack, committed, unconfirmed });
  }

  /**
   * Releases every live resource. With deviceGone=true (the device confirmed its own loss) no hook
   * is called and quarantined orphans are dropped too, because the device no longer holds anything.
   * Otherwise every release is attempted, a failure does not stop the others, and each unconfirmed
   * one is quarantined. Returns how many resources left the live set.
   */
  releaseAll(options = undefined) {
    // M0.1F-G01: the options are read inside the operation lock (a parameter destructuring would run
    // getters and Proxy traps before it is taken).
    return this.#run(() => this.#releaseAll(this.#releaseOptions(options)));
  }

  // Reads { deviceGone } through an own data descriptor only: no getter runs, inherited values are
  // not read. Only exactly true means a confirmed device loss. Anything malformed is refused before
  // anything is released. A Proxy trap still runs, but inside the lock.
  #releaseOptions(options) {
    if (options === undefined) return false;
    if (options === null || typeof options !== 'object') throw err(ErrorCode.BAD_CONFIG, 'RELEASE_OPTIONS', 'releaseAll options must be an object');
    let d;
    try {
      d = Object.getOwnPropertyDescriptor(options, 'deviceGone');
    } catch {
      throw err(ErrorCode.BAD_CONFIG, 'RELEASE_OPTIONS_HOSTILE', 'releaseAll options could not be read');
    }
    if (d === undefined) return false;
    if (!('value' in d)) throw err(ErrorCode.BAD_CONFIG, 'RELEASE_OPTIONS_ACCESSOR', 'deviceGone must be a data property; accessors are not run');
    if (d.value === undefined) return false;
    if (typeof d.value !== 'boolean') throw err(ErrorCode.BAD_CONFIG, 'RELEASE_OPTIONS', 'deviceGone must be a boolean');
    return d.value;
  }

  #releaseAll(deviceGone) {
    let released = 0;
    for (let slot = 0; slot < this.#slots.length; slot++) {
      const entry = this.#slots[slot];
      if (!entry.live) continue;
      const id = this.#deviceId(slot, entry.serial);
      if (!deviceGone && !this.#deviceFree(id)) this.#quarantine(id, entry.kind, entry.bytes);
      released++;
      this.#frees++;
    }
    this.#slots = [];
    this.#freeSlots = [];
    this.#liveCount = 0;
    this.#liveBytes = 0;
    this.#pendingCount = 0;
    this.#transientCount = 0;
    if (deviceGone && this.#orphans.length > 0) {
      this.#orphansDroppedWithDevice += this.#orphans.length;
      this.#orphans = [];
      this.#orphanBytes = 0;
    }
    return released;
  }

  // Asks the device whether it holds an UNKNOWN object: 'held', 'absent' or 'unknown'.
  #deviceOwns(id) {
    if (this.#hooks.owns === null) return 'unknown';
    let answer;
    try {
      answer = this.#hook(this.#hooks.owns, id);
    } catch {
      return 'unknown';
    }
    if (answer === true) return 'held';
    if (answer === false) return 'absent';
    const info = thenOf(answer);
    if (info !== null && info.thenable) this.#observers.push({ token: null, info, value: answer });
    return 'unknown';
  }

  /**
   * Tries once more to resolve every quarantined object. Never throws.
   *   orphan           free() again
   *   release-pending  skipped: the release is still in flight, a second free could double-free
   *   unknown          owns(): absent -> dropped, held -> becomes an orphan and free() is tried,
   *                    no owns hook or no clear answer -> stays unknown (no blind free, no re-alloc)
   * `attempted` counts records the device was asked about.
   */
  retryOrphans() {
    return this.#run(() => this.#retryOrphans());
  }

  #retryOrphans() {
    let attempted = 0;
    const before = this.#orphans.length;
    const remaining = [];
    for (const orphan of [...this.#orphans]) {
      if (orphan.status === QuarantineStatus.RELEASE_PENDING) {
        this.#inFlightSkips++;
        remaining.push(orphan);
        continue;
      }
      if (orphan.status === QuarantineStatus.UNKNOWN && orphan.allocInFlight) {
        // E01: the allocation has not settled; no owns() answer can end it yet
        this.#allocInFlightSkips++;
        remaining.push(orphan);
        continue;
      }
      if (orphan.status === QuarantineStatus.UNKNOWN) {
        if (this.#hooks.owns === null) {
          this.#unknownUnresolved++;
          remaining.push(orphan);
          continue;
        }
        attempted++;
        orphan.attempts++;
        const owned = this.#deviceOwns(orphan.id);
        if (owned === 'absent') {
          this.#orphanBytes -= orphan.bytes;
          this.#unknownResolvedAbsent++;
          continue;
        }
        if (owned === 'unknown') {
          this.#unknownUnresolved++;
          remaining.push(orphan);
          continue;
        }
        this.#unknownResolvedHeld++;
        orphan.status = QuarantineStatus.ORPHAN;
        orphan.cause = 'OWNS_HELD';
      } else {
        attempted++;
        orphan.attempts++;
      }
      this.#releaseRetries++;
      if (this.#deviceFree(orphan.id)) {
        this.#orphanBytes -= orphan.bytes;
        this.#orphansRecovered++;
      } else {
        this.#retryFailures++;
        this.#applyFreeOutcome(orphan);
        remaining.push(orphan);
      }
    }
    this.#orphans = remaining;
    return Object.freeze({ attempted, released: before - remaining.length, remaining: remaining.length });
  }

  /** Invalidates every outstanding handle. Only legal when nothing is live. */
  bumpGeneration() {
    return this.#run(() => {
      if (this.#liveCount !== 0) throw err(ErrorCode.INTERNAL, 'GENERATION_BUMP_WITH_LIVE', 'release resources before bumping the generation');
      this.#generation++;
      return this.#generation;
    });
  }

  /**
   * Every object the ledger believes the device holds, by device id: live ones with their scope,
   * then orphans. null when there are more than LEDGER_LIST_MAX (the counts in stats() still hold).
   */
  ledger() {
    if (this.#liveCount + this.#orphans.length > LEDGER_LIST_MAX) return null;
    const out = [];
    for (let slot = 0; slot < this.#slots.length; slot++) {
      const entry = this.#slots[slot];
      if (entry.live) out.push(Object.freeze({ id: this.#deviceId(slot, entry.serial), kind: entry.kind, bytes: entry.bytes, status: entry.scope }));
    }
    for (const o of this.#orphans) {
      out.push(Object.freeze({
        id: o.id, kind: o.kind, bytes: o.bytes, status: o.status, attempts: o.attempts, cause: o.cause, generation: o.generation,
        allocInFlight: o.allocInFlight, attempt: o.attempt === null ? null : o.attempt.op,
      }));
    }
    return Object.freeze(out);
  }

  /** M0.1F: the last ANOMALY_LOG_MAX ignored settlements (duplicate, void, stale, late). */
  anomalies() {
    return Object.freeze([...this.#anomalies]);
  }

  #countStatus(status) {
    let n = 0;
    for (const o of this.#orphans) if (o.status === status) n++;
    return n;
  }

  #bytesStatus(status) {
    let n = 0;
    for (const o of this.#orphans) if (o.status === status) n += o.bytes;
    return n;
  }

  stats() {
    return Object.freeze({
      generation: this.#generation,
      liveCount: this.#liveCount,
      liveBytes: this.#liveBytes,
      pendingCount: this.#pendingCount,
      transientCount: this.#transientCount,
      orphanCount: this.#orphans.length,
      orphanBytes: this.#orphanBytes,
      heldBytes: this.#liveBytes + this.#orphanBytes,
      peakBytes: this.#peakBytes,
      maxBytes: this.#maxBytes,
      maxResources: this.#maxResources,
      allocs: this.#allocs,
      frees: this.#frees,
      failedAllocs: this.#failedAllocs,
      budgetRejections: this.#rejected,
      rolledBack: this.#rolledBack,
      releaseFailures: this.#releaseFailures,
      releaseRetries: this.#releaseRetries,
      retryFailures: this.#retryFailures,
      orphansRecovered: this.#orphansRecovered,
      orphansDroppedWithDevice: this.#orphansDroppedWithDevice,
      // M0.1D: breakdown of the quarantine (all of it is inside orphanCount / orphanBytes)
      releasePendingCount: this.#countStatus(QuarantineStatus.RELEASE_PENDING),
      unknownCount: this.#countStatus(QuarantineStatus.UNKNOWN),
      unknownBytes: this.#bytesStatus(QuarantineStatus.UNKNOWN),
      unknownAllocs: this.#unknownAllocs,
      asyncReceipts: this.#asyncReceipts,
      asyncSettled: this.#asyncSettled,
      lateSettlements: this.#lateSettlements,
      unobservableAsync: this.#unobservable,
      inFlightSkips: this.#inFlightSkips,
      unknownResolvedAbsent: this.#unknownResolvedAbsent,
      unknownResolvedHeld: this.#unknownResolvedHeld,
      unknownUnresolved: this.#unknownUnresolved,
      // M0.1F: async transaction boundary
      allocInFlightCount: this.#orphans.filter((o) => o.allocInFlight).length,
      allocInFlightSkips: this.#allocInFlightSkips,
      allocSettled: this.#allocSettled,
      duplicateSettlements: this.#duplicateSettlements,
      staleSettlements: this.#staleSettlements,
      voidSettlements: this.#voidSettlements,
      anomalyCount: this.#anomalyCount,
      reentryRefusals: this.#reentryRefusals,
    });
  }
}
