// ALDOL ENGINE NEXT M0.1B — RendererBackend contract (Gate A lab, NON-CANONICAL).
//
// One wrapper class enforces the whole contract for every replaceable driver:
//   init(config) · capabilities() · resize(w,h,dpr) · render(frame) · inspect() · dispose()
// States: created -> ready <-> lost -> disposed. Calls return frozen Results and never throw.
// The backend reads immutable RenderFrame snapshots only. It owns no game state, save, RNG or tick
// and uses no clock, timer, randomness, storage or network.
//
// M0.1B resource rules (see docs/CONTRACT_M0.1B.md):
//   - Only an exact `true` from driver.isLost() is a confirmed device loss. Every other way into the
//     lost state is "uncertain": cleanup is attempted through the device hooks and its outcome kept.
//   - A release the device does not confirm is never dropped: it is quarantined, reported, blocks a
//     restart until it is released, and makes dispose() fail until a retry succeeds.
//   - A driver call is a transaction for allocations: uncommitted ones are rolled back on failure.

import { ContractError, ErrorCode, ok, fail, describeThrown } from './errors.mjs';
import { FRAME_LIMITS, FRAME_VERSION, isRenderFrame, frameChecksum } from './frame.mjs';
import { ResourceTable, RESOURCE_HARD_LIMITS, Scope } from './resources.mjs';
import { KNOWN_FEATURES, Evidence, detectCapabilities, decideCapabilities } from './capabilities.mjs';

export const CONTRACT_VERSION = '0.1.2-lab';

export const State = Object.freeze({ CREATED: 'created', READY: 'ready', LOST: 'lost', DISPOSED: 'disposed' });

export const SURFACE_LIMITS = Object.freeze({ maxDimension: 16384, minDpr: 0.25, maxDpr: 8, maxPixels: 67108864 });

export const BACKEND_DEFAULTS = Object.freeze({
  maxBytes: 67108864,
  maxResources: 256,
  maxEntities: FRAME_LIMITS.maxEntities,
  maxEvents: FRAME_LIMITS.maxEvents,
  maxResizesPerFrame: 64,
  acceptEvidence: Object.freeze([Evidence.REAL]),
});

const RUN = 'run';
// What each method does in each state before it looks at its arguments.
export const STATE_TABLE = Object.freeze({
  created: Object.freeze({ init: RUN, capabilities: RUN, resize: ErrorCode.BAD_STATE, render: ErrorCode.BAD_STATE, inspect: RUN, dispose: RUN }),
  ready: Object.freeze({ init: ErrorCode.BAD_STATE, capabilities: RUN, resize: RUN, render: RUN, inspect: RUN, dispose: RUN }),
  lost: Object.freeze({ init: RUN, capabilities: RUN, resize: ErrorCode.DEVICE_LOST, render: ErrorCode.DEVICE_LOST, inspect: RUN, dispose: RUN }),
  disposed: Object.freeze({ init: ErrorCode.DISPOSED, capabilities: ErrorCode.DISPOSED, resize: ErrorCode.DISPOSED, render: ErrorCode.DISPOSED, inspect: RUN, dispose: RUN }),
});

const GATE_REASON = Object.freeze({ created: 'NOT_INITIALIZED', ready: 'ALREADY_INITIALIZED', lost: 'DEVICE_LOST', disposed: 'DISPOSED' });
const CONFIG_KEYS = Object.freeze(['width', 'height', 'dpr', 'acceptEvidence', 'requiredFeatures', 'budget', 'maxResizesPerFrame', 'recovery']);
const BUDGET_KEYS = Object.freeze(['maxBytes', 'maxResources', 'maxEntities', 'maxEvents']);
const RECOVERY_KEYS = Object.freeze(['explicit', 'lostGeneration']);
const EVIDENCE_VALUES = Object.freeze([Evidence.REAL, Evidence.MOCK, Evidence.NONE]);
const DRIVER_KIND = /^[a-z][a-z0-9-]{0,31}$/;

const cerr = (code, reason, message) => new ContractError(code, reason, message);

// Plain-object reader for host-supplied config: data properties only, allowlisted keys only.
function readPlain(obj, allowed, code, what) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) throw cerr(code, `${what}_TYPE`, `${what} must be a plain object`);
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) throw cerr(code, `${what}_NOT_PLAIN`, `${what} must be a plain object`);
  const out = {};
  for (const k of Reflect.ownKeys(obj)) {
    if (typeof k !== 'string' || !allowed.includes(k)) throw cerr(code, `${what}_UNKNOWN_KEY`, `${what} has an unknown key`);
    const d = Object.getOwnPropertyDescriptor(obj, k);
    if (d === undefined || !('value' in d)) throw cerr(code, `${what}_ACCESSOR`, `${what} must not use accessors`);
    out[k] = d.value;
  }
  return out;
}

// Array reader for host-supplied config. Like readPlain it looks at property descriptors only, so
// an accessor element is rejected without being run. Dense plain arrays only, no extra properties.
function readStringList(value, allowedValues, code, what) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) throw cerr(code, `${what}_TYPE`, `${what} must be a short array`);
  const length = Object.getOwnPropertyDescriptor(value, 'length').value;
  if (length > allowedValues.length) throw cerr(code, `${what}_TYPE`, `${what} must be a short array`);
  if (Reflect.ownKeys(value).length !== length + 1) throw cerr(code, `${what}_SHAPE`, `${what} must be a dense array without extra properties`);
  const out = [];
  for (let i = 0; i < length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (d === undefined) throw cerr(code, `${what}_SHAPE`, `${what} must be a dense array without extra properties`);
    if (!('value' in d)) throw cerr(code, `${what}_ACCESSOR`, `${what} must not use accessors`);
    const v = d.value;
    if (typeof v !== 'string' || !allowedValues.includes(v)) throw cerr(code, `${what}_VALUE`, `${what} contains an unknown value`);
    if (!out.includes(v)) out.push(v);
  }
  return Object.freeze(out);
}

function intInRange(value, min, max, code, reason) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw cerr(code, reason, `${reason}: expected an integer in ${min}..${max}`);
  }
  return value;
}

/** Validates a requested surface size. Throws ContractError(E_BAD_RESIZE). */
export function validateSurface(width, height, dpr) {
  const dim = (v, name) => {
    if (typeof v !== 'number') throw cerr(ErrorCode.BAD_RESIZE, `${name}_TYPE`, `${name} must be a number`);
    if (!Number.isFinite(v)) throw cerr(ErrorCode.BAD_RESIZE, `${name}_NONFINITE`, `${name} must be finite`);
    if (!Number.isInteger(v)) throw cerr(ErrorCode.BAD_RESIZE, `${name}_NOT_INTEGER`, `${name} must be an integer`);
    if (v < 1 || v > SURFACE_LIMITS.maxDimension) throw cerr(ErrorCode.BAD_RESIZE, `${name}_RANGE`, `${name} must be in 1..${SURFACE_LIMITS.maxDimension}`);
  };
  dim(width, 'WIDTH');
  dim(height, 'HEIGHT');
  if (typeof dpr !== 'number') throw cerr(ErrorCode.BAD_RESIZE, 'DPR_TYPE', 'dpr must be a number');
  if (!Number.isFinite(dpr)) throw cerr(ErrorCode.BAD_RESIZE, 'DPR_NONFINITE', 'dpr must be finite');
  if (dpr < SURFACE_LIMITS.minDpr || dpr > SURFACE_LIMITS.maxDpr) {
    throw cerr(ErrorCode.BAD_RESIZE, 'DPR_RANGE', `dpr must be in ${SURFACE_LIMITS.minDpr}..${SURFACE_LIMITS.maxDpr}`);
  }
  const pixelWidth = Math.max(1, Math.floor(width * dpr));
  const pixelHeight = Math.max(1, Math.floor(height * dpr));
  if (pixelWidth > SURFACE_LIMITS.maxDimension || pixelHeight > SURFACE_LIMITS.maxDimension || pixelWidth * pixelHeight > SURFACE_LIMITS.maxPixels) {
    throw cerr(ErrorCode.BAD_RESIZE, 'PIXEL_LIMIT', 'backing store would exceed the pixel limit');
  }
  return Object.freeze({ width, height, dpr, pixelWidth, pixelHeight });
}

function validateConfig(config) {
  const c = readPlain(config, CONFIG_KEYS, ErrorCode.BAD_CONFIG, 'CONFIG');
  if ('recovery' in c) throw cerr(ErrorCode.BAD_CONFIG, 'RECOVERY_WITHOUT_LOSS', 'recovery is only valid on a lost backend');
  let surface;
  try {
    surface = validateSurface(c.width, c.height, c.dpr);
  } catch (e) {
    throw cerr(ErrorCode.BAD_CONFIG, `SURFACE_${e.reason}`, e.message);
  }
  const acceptEvidence = 'acceptEvidence' in c
    ? readStringList(c.acceptEvidence, EVIDENCE_VALUES, ErrorCode.BAD_CONFIG, 'ACCEPT_EVIDENCE')
    : BACKEND_DEFAULTS.acceptEvidence;
  const requiredFeatures = 'requiredFeatures' in c
    ? readStringList(c.requiredFeatures, KNOWN_FEATURES, ErrorCode.BAD_CONFIG, 'REQUIRED_FEATURES')
    : Object.freeze([]);
  const b = 'budget' in c ? readPlain(c.budget, BUDGET_KEYS, ErrorCode.BAD_CONFIG, 'BUDGET') : {};
  const budget = Object.freeze({
    maxBytes: 'maxBytes' in b ? intInRange(b.maxBytes, 1, RESOURCE_HARD_LIMITS.maxBytes, ErrorCode.BAD_CONFIG, 'BUDGET_MAX_BYTES') : BACKEND_DEFAULTS.maxBytes,
    maxResources: 'maxResources' in b ? intInRange(b.maxResources, 1, RESOURCE_HARD_LIMITS.maxResources, ErrorCode.BAD_CONFIG, 'BUDGET_MAX_RESOURCES') : BACKEND_DEFAULTS.maxResources,
    maxEntities: 'maxEntities' in b ? intInRange(b.maxEntities, 0, FRAME_LIMITS.maxEntities, ErrorCode.BAD_CONFIG, 'BUDGET_MAX_ENTITIES') : BACKEND_DEFAULTS.maxEntities,
    maxEvents: 'maxEvents' in b ? intInRange(b.maxEvents, 0, FRAME_LIMITS.maxEvents, ErrorCode.BAD_CONFIG, 'BUDGET_MAX_EVENTS') : BACKEND_DEFAULTS.maxEvents,
  });
  const maxResizesPerFrame = 'maxResizesPerFrame' in c
    ? intInRange(c.maxResizesPerFrame, 1, 4096, ErrorCode.BAD_CONFIG, 'MAX_RESIZES_PER_FRAME')
    : BACKEND_DEFAULTS.maxResizesPerFrame;
  return Object.freeze({ surface, acceptEvidence, requiredFeatures, budget, maxResizesPerFrame });
}

// The contract is synchronous. A driver that hands back a thenable has not finished its work, so
// the value is refused. Its settlement is observed so that a later rejection cannot escape.
function syncOnly(value) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return value;
  const then = value.then;
  if (typeof then !== 'function') return value;
  try {
    then.call(value, () => {}, () => {});
  } catch {
    // nothing to observe
  }
  throw cerr(ErrorCode.INTERNAL, 'DRIVER_ASYNC_UNSUPPORTED', 'driver returned a thenable; this contract is synchronous');
}

// Driver return values are copied into a small frozen record of primitives before they reach the host.
// Own data properties only: an accessor on the returned object is skipped, not run.
function sanitizeStats(raw) {
  const out = {};
  if (raw !== null && typeof raw === 'object') {
    let n = 0;
    for (const k of Object.keys(raw)) {
      if (n >= 16) break;
      const d = Object.getOwnPropertyDescriptor(raw, k);
      if (d === undefined || !('value' in d)) continue;
      const v = d.value;
      if ((typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= 64)) {
        out[k] = v;
        n++;
      }
    }
  }
  return Object.freeze(out);
}

export class RendererBackend {
  #driver;
  #kind;
  #baseFeatures;
  #state = State.CREATED;
  #busy = false;
  #config = null;
  #table = null;
  #ctx = null;
  #ctxState = null;
  #generation = 0;
  #lostGeneration = null;
  #lossReason = null;
  #lossConfirmed = null; // true: the device itself reported the loss; false: uncertain
  #surface = null;
  #resizesSinceFrame = 0;
  #counters = { initCalls: 0, framesRendered: 0, framesDropped: 0, resizesApplied: 0, resizesRejected: 0, deviceLosses: 0, recoveries: 0, errors: 0, cleanupFaults: 0 };
  #lastFrame = null;
  #lastError = null;
  #lastCleanup = null;
  #disposeReport = null;

  /**
   * @param driver internal SPI object: { kind, baseFeatures, probe, open, resize, draw, close, isLost?, deviceHooks? }
   *   deviceHooks: { alloc?(id, kind, bytes) -> exactly true grants / exactly false refuses / else UNKNOWN,
   *                  free?(id) -> synchronous primitive other than false confirms (a thenable never does),
   *                  owns?(id) -> exactly true held / exactly false absent (resolves UNKNOWN ownership) }
   * Throws TypeError for a malformed driver (composition-time programmer error, not a contract call).
   */
  constructor(driver) {
    if (driver === null || typeof driver !== 'object') throw new TypeError('driver must be an object');
    for (const fn of ['probe', 'open', 'resize', 'draw', 'close']) {
      if (typeof driver[fn] !== 'function') throw new TypeError(`driver.${fn} must be a function`);
    }
    if (typeof driver.kind !== 'string' || !DRIVER_KIND.test(driver.kind)) throw new TypeError('driver.kind must be a short lowercase token');
    if (!Array.isArray(driver.baseFeatures) || !driver.baseFeatures.every((f) => KNOWN_FEATURES.includes(f))) {
      throw new TypeError('driver.baseFeatures must list known features');
    }
    const hooks = driver.deviceHooks;
    if (hooks !== undefined && hooks !== null) {
      if (typeof hooks !== 'object') throw new TypeError('driver.deviceHooks must be an object');
      for (const fn of ['alloc', 'free', 'owns']) {
        if (hooks[fn] !== undefined && typeof hooks[fn] !== 'function') throw new TypeError(`driver.deviceHooks.${fn} must be a function`);
      }
    }
    if (driver.isLost !== undefined && typeof driver.isLost !== 'function') throw new TypeError('driver.isLost must be a function');
    this.#driver = driver;
    this.#kind = driver.kind;
    this.#baseFeatures = Object.freeze([...driver.baseFeatures]);
  }

  // ---- internals -------------------------------------------------------------------------

  #fail(method, code, reason, message) {
    this.#counters.errors++;
    this.#lastError = Object.freeze({ method, code, reason: String(reason) });
    return fail(code, reason, message);
  }

  #call(method, fn) {
    if (this.#busy) return this.#fail(method, ErrorCode.REENTRANT, 'REENTRANT_CALL', `${method}() called while another contract call is running`);
    this.#busy = true;
    try {
      return fn();
    } catch (e) {
      // Not reachable by design. If it ever is, fail closed instead of leaking an exception to the host.
      if (this.#state === State.READY) this.#toLost('CONTRACT_FAULT', false);
      return this.#fail(method, ErrorCode.INTERNAL, 'CONTRACT_FAULT', describeThrown(e));
    } finally {
      this.#busy = false;
    }
  }

  #gate(method) {
    const rule = STATE_TABLE[this.#state][method];
    if (rule === RUN) return null;
    return this.#fail(method, rule, GATE_REASON[this.#state], `${method}() is not allowed in state "${this.#state}"`);
  }

  // 'lost' and 'alive' are knowledge: the driver answered with an exact boolean. Anything else,
  // a throw included, is 'unknown'. A driver without isLost() is 'unreported'.
  #deviceStatus() {
    if (typeof this.#driver.isLost !== 'function') return 'unreported';
    let answer;
    try {
      answer = this.#driver.isLost();
    } catch {
      return 'unknown';
    }
    if (answer === true) return 'lost';
    if (answer === false) return 'alive';
    try {
      syncOnly(answer);
    } catch {
      // an asynchronous answer is no answer
    }
    return 'unknown';
  }

  #pollLoss() {
    if (this.#state !== State.READY) return;
    const status = this.#deviceStatus();
    if (status === 'lost') this.#toLost('DEVICE_REPORTED_LOSS', true);
    else if (status === 'unknown') this.#toLost('DEVICE_STATE_UNKNOWN', false); // fail closed, but do not assume the device dropped anything
  }

  #makeCtx() {
    const table = this.#table;
    const state = { revoked: false };
    const guard = () => {
      if (state.revoked) throw cerr(ErrorCode.DEVICE_LOST, 'CONTEXT_REVOKED', 'driver context was revoked');
    };
    const ctx = Object.freeze({
      generation: table.generation,
      // Persistent allocation. It belongs to the current call until that call succeeds; if the call
      // fails it is released again, unless commit() was called on it.
      alloc: (kind, bytes) => (guard(), table.alloc(kind, bytes, Scope.PENDING)),
      // Explicit partial cache: this allocation stays even if the current call fails later.
      commit: (handle) => (guard(), table.commit(handle)),
      free: (handle) => (guard(), table.free(handle)),
      replace: (handle, bytes) => (guard(), table.replace(handle, bytes)),
      check: (handle) => (guard(), table.check(handle)),
      // Call-scoped allocation: released when the current call ends, success or not.
      transient: (kind, bytes) => (guard(), table.alloc(kind, bytes, Scope.TRANSIENT)),
    });
    this.#ctx = ctx;
    this.#ctxState = state;
  }

  #revokeCtx() {
    if (this.#ctxState !== null) this.#ctxState.revoked = true;
    this.#ctx = null;
    this.#ctxState = null;
  }

  // Returns a description of what close() threw, or null. A close failure is recorded, never dropped.
  #closeDriver(ctx, deviceLost) {
    try {
      syncOnly(this.#driver.close(ctx, Object.freeze({ deviceLost })));
      return null;
    } catch (e) {
      return describeThrown(e);
    }
  }

  // Releases whatever is still live and records what happened, including what could not be released.
  #forceRelease(trigger, closeError, deviceGone) {
    const before = this.#table.stats();
    const forcedCount = this.#table.releaseAll({ deviceGone });
    const after = this.#table.stats();
    this.#lastCleanup = Object.freeze({
      trigger,
      deviceConfirmedGone: deviceGone,
      closeError,
      forcedCount,
      forcedBytes: before.liveBytes,
      unreleasedCount: after.orphanCount,
      unreleasedBytes: after.orphanBytes,
    });
    if (closeError !== null || after.orphanCount > 0) this.#counters.cleanupFaults++;
    return after;
  }

  // confirmed=true only when the device itself reported the loss (isLost() === true): it dropped its
  // objects, so no release is attempted. Otherwise the device may still hold them and every release
  // is attempted through the hooks; what cannot be released is quarantined and stays visible.
  #toLost(reason, confirmed) {
    this.#lostGeneration = this.#generation;
    this.#lossReason = reason;
    this.#lossConfirmed = confirmed;
    this.#state = State.LOST;
    this.#counters.deviceLosses++;
    const ctx = this.#ctx;
    this.#revokeCtx(); // the driver can no longer allocate or free through a stale context
    const closeError = this.#closeDriver(ctx, true);
    this.#forceRelease('loss', closeError, confirmed);
    this.#table.bumpGeneration(); // every outstanding handle is now a generation mismatch
  }

  // Runs one driver entry point in the ready state and settles its call-scoped resources.
  // Returns { value } or { failure: Result }. Unknown faults fail closed (-> lost).
  #runDriver(method, invoke) {
    const mark = this.#table.stats().releaseFailures;
    const releaseFault = () => this.#table.stats().releaseFailures !== mark;
    const unknownMark = this.#table.stats().unknownAllocs;
    const ownershipFault = () => this.#table.stats().unknownAllocs !== unknownMark;
    // M0.1D: an allocation whose outcome is unknown fails closed (-> lost, nothing assumed released)
    const failOwnership = (detail) => {
      this.#toLost('OWNERSHIP_UNKNOWN', false);
      return { failure: this.#fail(method, ErrorCode.OWNERSHIP_UNKNOWN, 'DEVICE_ALLOC_OUTCOME_UNKNOWN', detail) };
    };
    let value;
    let thrown;
    let threw = false;
    try {
      value = invoke(this.#ctx);
    } catch (e) {
      threw = true;
      thrown = e;
    }
    if (threw) {
      const dropOnly = thrown instanceof ContractError && (thrown.code === ErrorCode.ALLOC_FAILED || thrown.code === ErrorCode.BUDGET_EXCEEDED);
      if (!dropOnly && ownershipFault() && !(thrown instanceof ContractError && thrown.code === ErrorCode.DEVICE_LOST)) return failOwnership(describeThrown(thrown));
      if (!dropOnly) {
        if (thrown instanceof ContractError && thrown.code === ErrorCode.DEVICE_LOST) {
          this.#toLost(thrown.reason, this.#deviceStatus() === 'lost');
          return { failure: this.#fail(method, ErrorCode.DEVICE_LOST, thrown.reason, thrown.message) };
        }
        const unreleased = releaseFault();
        this.#toLost(unreleased ? 'RELEASE_FAILED' : 'DRIVER_FAULT', false);
        if (unreleased) return { failure: this.#fail(method, ErrorCode.RELEASE_FAILED, 'DEVICE_RELEASE_UNCONFIRMED', describeThrown(thrown)) };
        const reason = thrown instanceof ContractError ? `DRIVER_FAULT:${thrown.code}` : 'DRIVER_THREW';
        return { failure: this.#fail(method, ErrorCode.INTERNAL, reason, describeThrown(thrown)) };
      }
    }
    // Transients always go. Allocations the driver did not commit go too when the call failed.
    this.#table.settle(threw);
    if (ownershipFault()) return failOwnership(threw ? describeThrown(thrown) : 'the driver swallowed an allocation whose outcome is unknown');
    if (releaseFault()) {
      this.#toLost('RELEASE_FAILED', false);
      return { failure: this.#fail(method, ErrorCode.RELEASE_FAILED, 'DEVICE_RELEASE_UNCONFIRMED', 'the device did not confirm a release; the backend is lost and the object is quarantined') };
    }
    if (threw) return { failure: this.#fail(method, thrown.code, thrown.reason, thrown.message) };
    return { value };
  }

  #validateRecovery(config) {
    let c;
    try {
      c = readPlain(config, CONFIG_KEYS, ErrorCode.RECOVERY_DENIED, 'CONFIG');
    } catch (e) {
      throw cerr(ErrorCode.RECOVERY_DENIED, 'RECOVERY_REQUIRED', e.message);
    }
    if (!('recovery' in c)) throw cerr(ErrorCode.RECOVERY_DENIED, 'RECOVERY_REQUIRED', 'a lost backend only accepts an explicit recovery request');
    if (Object.keys(c).length !== 1) throw cerr(ErrorCode.RECOVERY_DENIED, 'RECOVERY_CONFIG_MIXED', 'recovery restores the previously accepted configuration; pass nothing else');
    let r;
    try {
      r = readPlain(c.recovery, RECOVERY_KEYS, ErrorCode.RECOVERY_DENIED, 'RECOVERY');
    } catch (e) {
      throw cerr(ErrorCode.RECOVERY_DENIED, 'RECOVERY_MALFORMED', e.message);
    }
    if (r.explicit !== true) throw cerr(ErrorCode.RECOVERY_DENIED, 'NOT_EXPLICIT', 'recovery.explicit must be exactly true');
    if (r.lostGeneration !== this.#lostGeneration) {
      throw cerr(ErrorCode.RECOVERY_DENIED, 'GENERATION_MISMATCH', 'recovery.lostGeneration does not match the lost device generation');
    }
  }

  // ---- contract --------------------------------------------------------------------------

  init(config) {
    return this.#call('init', () => {
      this.#counters.initCalls++;
      this.#pollLoss();
      const gate = this.#gate('init');
      if (gate) return gate;
      const recovering = this.#state === State.LOST;
      let cfg;
      try {
        if (recovering) {
          this.#validateRecovery(config);
          cfg = this.#config;
        } else {
          cfg = validateConfig(config);
        }
      } catch (e) {
        if (e instanceof ContractError) return this.#fail('init', e.code, e.reason, e.message);
        return this.#fail('init', recovering ? ErrorCode.RECOVERY_DENIED : ErrorCode.BAD_CONFIG, 'CONFIG_HOSTILE', describeThrown(e));
      }

      // Device objects whose release was never confirmed block a (re)start: try once more, then refuse.
      if (this.#table !== null) {
        this.#table.retryOrphans();
        const held = this.#table.stats();
        if (held.orphanCount > 0) {
          return this.#fail('init', recovering ? ErrorCode.RECOVERY_DENIED : ErrorCode.RELEASE_FAILED, 'UNRELEASED_DEVICE_RESOURCES',
            `${held.orphanCount} device resource(s), ${held.orphanBytes} bytes, are still not confirmed released`);
        }
      }

      const report = detectCapabilities(this.#driver);
      const required = [...new Set([...this.#baseFeatures, ...cfg.requiredFeatures])];
      const decision = decideCapabilities(report, required, cfg.acceptEvidence);
      if (!decision.ok) {
        return this.#fail('init', decision.code, `${decision.reason}:${decision.feature}`, `capability "${decision.feature}" is not usable (${decision.reason}); refusing to start`);
      }

      if (recovering) {
        // A recovery is only attempted on a device that positively reports being alive.
        const status = this.#deviceStatus();
        if (status === 'unknown') return this.#fail('init', ErrorCode.RECOVERY_DENIED, 'DEVICE_STATE_UNKNOWN', 'the driver cannot tell whether its device is alive; refusing to recover');
        if (status === 'lost') return this.#fail('init', ErrorCode.DEVICE_LOST, 'DEVICE_UNAVAILABLE', 'the device is still lost');
      } else {
        this.#table = new ResourceTable(
          { maxBytes: cfg.budget.maxBytes, maxResources: cfg.budget.maxResources },
          this.#driver.deviceHooks ?? {},
        );
      }
      this.#makeCtx();
      const mark = this.#table.stats().releaseFailures;
      const unknownMark = this.#table.stats().unknownAllocs;
      let thrown;
      let threw = false;
      try {
        syncOnly(this.#driver.open(this.#ctx, cfg.surface));
      } catch (e) {
        threw = true;
        thrown = e;
      }
      if (!threw) this.#table.settle(false);
      if (threw || this.#table.stats().releaseFailures !== mark || this.#table.stats().unknownAllocs !== unknownMark) {
        // Opening failed: stay in the previous state. Everything is released; what the device does
        // not confirm stays quarantined and blocks the next init until it is released.
        const ctx = this.#ctx;
        this.#revokeCtx();
        const closeError = this.#closeDriver(ctx, true);
        const after = this.#forceRelease('init-failure', closeError, false);
        if (after.unknownAllocs !== unknownMark) {
          return this.#fail('init', ErrorCode.OWNERSHIP_UNKNOWN, 'DEVICE_ALLOC_OUTCOME_UNKNOWN', threw ? describeThrown(thrown) : 'an allocation outcome during open is unknown');
        }
        if (after.releaseFailures !== mark) {
          return this.#fail('init', ErrorCode.RELEASE_FAILED, 'DEVICE_RELEASE_UNCONFIRMED', threw ? describeThrown(thrown) : 'the device did not confirm a release during open');
        }
        if (thrown instanceof ContractError && [ErrorCode.ALLOC_FAILED, ErrorCode.BUDGET_EXCEEDED, ErrorCode.DEVICE_LOST].includes(thrown.code)) {
          return this.#fail('init', thrown.code, thrown.reason, thrown.message);
        }
        return this.#fail('init', ErrorCode.INTERNAL, thrown instanceof ContractError ? `DRIVER_FAULT:${thrown.code}` : 'DRIVER_THREW', describeThrown(thrown));
      }
      this.#config = cfg;
      this.#surface = cfg.surface;
      this.#generation = this.#table.generation;
      this.#lostGeneration = null;
      this.#lossReason = null;
      this.#lossConfirmed = null;
      this.#resizesSinceFrame = 0;
      this.#state = State.READY;
      if (recovering) this.#counters.recoveries++;
      return ok(Object.freeze({ state: this.#state, backendKind: this.#kind, generation: this.#generation, surface: this.#surface, recovered: recovering }));
    });
  }

  capabilities() {
    return this.#call('capabilities', () => {
      this.#pollLoss();
      const gate = this.#gate('capabilities');
      if (gate) return gate;
      const report = detectCapabilities(this.#driver);
      return ok(Object.freeze({
        contractVersion: CONTRACT_VERSION,
        frameVersion: FRAME_VERSION,
        backendKind: this.#kind,
        state: this.#state,
        baseFeatures: this.#baseFeatures,
        evidence: report.evidence,
        claimedEvidence: report.claimedEvidence,
        evidenceNote: report.evidenceNote,
        probeError: report.probeError,
        features: report.features,
        realGpu: report.realGpu,
      }));
    });
  }

  resize(width, height, dpr) {
    return this.#call('resize', () => {
      this.#pollLoss();
      const gate = this.#gate('resize');
      if (gate) return gate;
      this.#resizesSinceFrame++;
      if (this.#resizesSinceFrame > this.#config.maxResizesPerFrame) {
        this.#counters.resizesRejected++;
        return this.#fail('resize', ErrorCode.RESIZE_STORM, 'TOO_MANY_RESIZES_WITHOUT_RENDER', `more than ${this.#config.maxResizesPerFrame} resize calls since the last rendered frame`);
      }
      let surface;
      try {
        surface = validateSurface(width, height, dpr);
      } catch (e) {
        this.#counters.resizesRejected++;
        return this.#fail('resize', e.code, e.reason, e.message);
      }
      const cur = this.#surface;
      if (cur.width === surface.width && cur.height === surface.height && cur.dpr === surface.dpr) {
        return ok(Object.freeze({ surface: cur, changed: false }));
      }
      const run = this.#runDriver('resize', (ctx) => syncOnly(this.#driver.resize(ctx, surface)));
      if (run.failure) {
        this.#counters.resizesRejected++;
        return run.failure;
      }
      this.#surface = surface;
      this.#counters.resizesApplied++;
      return ok(Object.freeze({ surface, changed: true }));
    });
  }

  render(frame) {
    return this.#call('render', () => {
      this.#pollLoss();
      const gate = this.#gate('render');
      if (gate) return gate;
      if (!isRenderFrame(frame)) {
        this.#counters.framesDropped++;
        return this.#fail('render', ErrorCode.FRAME_NOT_SNAPSHOT, 'NOT_A_SNAPSHOT', 'render() only accepts snapshots produced by createRenderFrame()');
      }
      const budget = this.#config.budget;
      if (frame.entities.length > budget.maxEntities) {
        this.#counters.framesDropped++;
        return this.#fail('render', ErrorCode.BUDGET_EXCEEDED, 'FRAME_ENTITIES', `frame has ${frame.entities.length} entities, backend budget is ${budget.maxEntities}`);
      }
      if (frame.events.length > budget.maxEvents) {
        this.#counters.framesDropped++;
        return this.#fail('render', ErrorCode.BUDGET_EXCEEDED, 'FRAME_EVENTS', `frame has ${frame.events.length} events, backend budget is ${budget.maxEvents}`);
      }
      const run = this.#runDriver('render', (ctx) => sanitizeStats(syncOnly(this.#driver.draw(ctx, frame))));
      if (run.failure) {
        this.#counters.framesDropped++;
        return run.failure;
      }
      const stats = run.value;
      // Only a frame that was really drawn renews the resize allowance. A dropped frame does not.
      this.#resizesSinceFrame = 0;
      this.#counters.framesRendered++;
      const checksum = frameChecksum(frame);
      this.#lastFrame = Object.freeze({ tick: frame.tick, worldId: frame.worldId, frameChecksum: checksum, entities: frame.entities.length, events: frame.events.length, stats });
      return ok(Object.freeze({ tick: frame.tick, worldId: frame.worldId, frameChecksum: checksum, generation: this.#generation, stats }));
    });
  }

  inspect() {
    return this.#call('inspect', () => {
      this.#pollLoss();
      return ok(Object.freeze({
        contractVersion: CONTRACT_VERSION,
        backendKind: this.#kind,
        state: this.#state,
        generation: this.#generation,
        lostGeneration: this.#lostGeneration,
        lossReason: this.#lossReason,
        lossConfirmed: this.#lossConfirmed,
        surface: this.#surface,
        resizesSinceLastFrame: this.#resizesSinceFrame,
        counters: Object.freeze({ ...this.#counters }),
        resources: this.#table === null ? null : this.#table.stats(),
        // every object the ledger believes the device holds, by device id (null above the list cap)
        ledger: this.#table === null ? null : this.#table.ledger(),
        transientsOutstanding: this.#table === null ? 0 : this.#table.stats().transientCount,
        pendingOutstanding: this.#table === null ? 0 : this.#table.stats().pendingCount,
        lastFrame: this.#lastFrame,
        lastError: this.#lastError,
        lastCleanup: this.#lastCleanup,
        disposeReport: this.#disposeReport,
      }));
    });
  }

  // dispose() always ends in the disposed state, but it only reports success when every device
  // object is confirmed released. The same report comes back on every later call.
  #disposeResult(report, alreadyDisposed) {
    if (report.unreleasedCount > 0) {
      return this.#fail('dispose', ErrorCode.RELEASE_FAILED, 'UNRELEASED_DEVICE_RESOURCES',
        `${report.unreleasedCount} device resource(s), ${report.unreleasedBytes} bytes, are not confirmed released; call dispose() again to retry (details: inspect().disposeReport)`);
    }
    return ok(Object.freeze({ alreadyDisposed, ...report }));
  }

  dispose() {
    return this.#call('dispose', () => {
      if (this.#state === State.DISPOSED) {
        // Same result again. While device objects are unreleased, each further call is one retry.
        let report = this.#disposeReport;
        if (report.unreleasedCount > 0) {
          this.#table.retryOrphans();
          const held = this.#table.stats();
          report = Object.freeze({ ...report, unreleasedCount: held.orphanCount, unreleasedBytes: held.orphanBytes, releaseRetries: report.releaseRetries + 1 });
          this.#disposeReport = report;
        }
        return this.#disposeResult(report, true);
      }
      // Objects quarantined by an earlier call get one more attempt first. An object whose release
      // fails during this call is not retried within it: one attempt per object per dispose() call.
      if (this.#table !== null) this.#table.retryOrphans();
      let closeError = null;
      if (this.#state === State.READY) closeError = this.#closeDriver(this.#ctx, false);
      this.#revokeCtx();
      let leakedByDriver = 0;
      let leakedBytes = 0;
      let unreleasedCount = 0;
      let unreleasedBytes = 0;
      if (this.#table !== null) {
        const live = this.#table.stats();
        leakedByDriver = live.liveCount; // what the driver failed to release in close()
        leakedBytes = live.liveBytes;
        const after = this.#forceRelease('dispose', closeError, false); // nothing may stay allocated after dispose
        unreleasedCount = after.orphanCount;
        unreleasedBytes = after.orphanBytes;
      }
      this.#state = State.DISPOSED;
      this.#surface = null;
      this.#disposeReport = Object.freeze({ leakedByDriver, leakedBytes, closeError, unreleasedCount, unreleasedBytes, releaseRetries: 0 });
      return this.#disposeResult(this.#disposeReport, false);
    });
  }
}
