// ALDOL ENGINE NEXT M0.1B — RenderHost: the only place where the simulation side meets a backend.
// Data flows one way (snapshot -> backend). The host never throws into the simulation, never picks
// another backend on its own and never recovers a lost device unless it is told to, explicitly.
//
// M0.1B, swapping backends: at most one backend may hold device resources. A new backend is only
// selected after the previous one is shut down AND every device object of it is confirmed released.
// A shutdown whose cleanup is not confirmed fails, keeps the backend for a retry and blocks select().
// The only way past that is an explicit, recorded abandon.

import { ErrorCode, ok, fail, describeThrown } from './errors.mjs';
import { RendererBackend, State } from './backend.mjs';

export const RECOVERY_CONFIRMATION = 'EXPLICIT_HOST_RECOVERY';
export const ABANDON_CONFIRMATION = 'EXPLICIT_ABANDON_UNRELEASED';
const ERROR_LOG_MAX = 32;
const ABANDON_LOG_MAX = 32;
const NO_BACKEND_REPORT = Object.freeze({ alreadyDisposed: true, leakedByDriver: 0, leakedBytes: 0, closeError: null, unreleasedCount: 0, unreleasedBytes: 0, releaseRetries: 0 });

// Reads a small request object without running accessors: own data properties, allowlisted keys.
function readRequest(request, allowed) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) return null;
  const proto = Object.getPrototypeOf(request);
  if (proto !== Object.prototype && proto !== null) return null;
  const out = {};
  for (const k of Reflect.ownKeys(request)) {
    if (typeof k !== 'string' || !allowed.includes(k)) return null;
    const d = Object.getOwnPropertyDescriptor(request, k);
    if (d === undefined || !('value' in d)) return null;
    out[k] = d.value;
  }
  return out;
}

export class RenderHost {
  #factories;
  #active = null;
  #activeName = null;
  #suppressed = 0;
  #log = [];
  #abandoned = [];
  #abandonedBytes = 0;

  /** @param {Record<string, () => RendererBackend>} factories named backend factories */
  constructor(factories) {
    if (factories === null || typeof factories !== 'object') throw new TypeError('factories must be an object');
    this.#factories = new Map();
    for (const name of Object.keys(factories)) {
      const d = Object.getOwnPropertyDescriptor(factories, name);
      if (d === undefined || !('value' in d) || typeof d.value !== 'function') throw new TypeError(`factory "${name}" must be a function`);
      this.#factories.set(name, d.value);
    }
  }

  #note(op, result) {
    if (!result.ok) {
      this.#log.push(Object.freeze({ op, code: result.error.code, reason: result.error.reason }));
      if (this.#log.length > ERROR_LOG_MAX) this.#log.shift();
    }
    return result;
  }

  #guard(op, fn) {
    try {
      return this.#note(op, fn());
    } catch (e) {
      return this.#note(op, fail(ErrorCode.INTERNAL, 'HOST_FAULT', describeThrown(e)));
    }
  }

  #view() {
    const inspected = this.#active === null ? null : this.#active.inspect();
    return inspected !== null && inspected.ok ? inspected.value : null;
  }

  /**
   * Starts exactly the named backend. If it cannot start, nothing else is tried: the host stays
   * without a renderer and reports why. Choosing another backend is a new, explicit select().
   */
  select(name, config) {
    return this.#guard('select', () => {
      if (this.#active !== null) {
        const view = this.#view();
        if (view !== null && view.state === State.DISPOSED) {
          return fail(ErrorCode.BAD_STATE, 'UNRELEASED_BACKEND', 'the previous backend still holds unreleased device resources; retry shutdown() or abandon them explicitly');
        }
        return fail(ErrorCode.BAD_STATE, 'BACKEND_ACTIVE', 'shut the active backend down before selecting another one');
      }
      if (typeof name !== 'string' || !this.#factories.has(name)) return fail(ErrorCode.BAD_CONFIG, 'UNKNOWN_BACKEND', 'no backend registered under that name');
      const backend = this.#factories.get(name)();
      if (!(backend instanceof RendererBackend)) return fail(ErrorCode.BAD_CONFIG, 'FACTORY_RESULT', 'factory did not return a RendererBackend');
      const result = backend.init(config);
      if (!result.ok) {
        const cleanup = backend.dispose();
        if (!cleanup.ok) {
          // The failed start left device objects behind: keep the backend so that it stays visible
          // and can be retried, instead of dropping the only reference to it.
          this.#note('select.cleanup', cleanup);
          this.#active = backend;
          this.#activeName = name;
        }
        return result;
      }
      this.#active = backend;
      this.#activeName = name;
      this.#suppressed = 0;
      return ok(Object.freeze({ backend: name, generation: result.value.generation }));
    });
  }

  /** Submits one snapshot. While the device is lost nothing is submitted and nothing is retried. */
  present(frame) {
    return this.#guard('present', () => {
      if (this.#active === null) return fail(ErrorCode.BAD_STATE, 'NO_BACKEND', 'no active backend');
      const result = this.#active.render(frame);
      if (!result.ok && result.error.code === ErrorCode.DEVICE_LOST) this.#suppressed++;
      return result;
    });
  }

  resize(width, height, dpr) {
    return this.#guard('resize', () => {
      if (this.#active === null) return fail(ErrorCode.BAD_STATE, 'NO_BACKEND', 'no active backend');
      return this.#active.resize(width, height, dpr);
    });
  }

  /**
   * The only recovery path. The caller must pass the confirmation constant and the generation it
   * observed as lost; anything else is refused and the backend stays lost.
   */
  requestRecovery(request) {
    return this.#guard('requestRecovery', () => {
      if (this.#active === null) return fail(ErrorCode.BAD_STATE, 'NO_BACKEND', 'no active backend');
      const r = readRequest(request, ['confirm', 'lostGeneration']);
      if (r === null || r.confirm !== RECOVERY_CONFIRMATION) {
        return fail(ErrorCode.RECOVERY_DENIED, 'NOT_CONFIRMED', 'recovery needs the explicit confirmation constant');
      }
      const result = this.#active.init({ recovery: { explicit: true, lostGeneration: r.lostGeneration } });
      if (result.ok) this.#suppressed = 0;
      return result;
    });
  }

  status() {
    const view = this.#view();
    const report = view === null ? null : view.disposeReport;
    return Object.freeze({
      backend: this.#activeName,
      state: view === null ? null : view.state,
      generation: view === null ? null : view.generation,
      lostGeneration: view === null ? null : view.lostGeneration,
      submitting: view !== null && view.state === State.READY,
      suppressedFrames: this.#suppressed,
      // device objects of a shut-down backend that are not confirmed released (blocks select())
      unreleasedCount: report === null ? 0 : report.unreleasedCount,
      unreleasedBytes: report === null ? 0 : report.unreleasedBytes,
      abandoned: Object.freeze([...this.#abandoned]),
      abandonedBytes: this.#abandonedBytes,
      errors: Object.freeze([...this.#log]),
      backendView: view,
    });
  }

  /**
   * Shuts the active backend down. If the device does not confirm every release the call fails,
   * the backend is kept and each further shutdown() is one more retry. Passing
   * { abandonUnreleased: ABANDON_CONFIRMATION } gives the objects up for good: the host forgets the
   * backend, records what was abandoned in status() and can select again.
   */
  shutdown(request) {
    return this.#guard('shutdown', () => {
      if (this.#active === null) return ok(NO_BACKEND_REPORT);
      const result = this.#active.dispose();
      if (result.ok) {
        this.#active = null;
        this.#activeName = null;
        return result;
      }
      const r = request === undefined ? null : readRequest(request, ['abandonUnreleased']);
      if (r === null || r.abandonUnreleased !== ABANDON_CONFIRMATION) return result;
      const view = this.#view();
      const report = view === null ? null : view.disposeReport;
      const entry = Object.freeze({
        backend: this.#activeName,
        unreleasedCount: report === null ? null : report.unreleasedCount,
        unreleasedBytes: report === null ? null : report.unreleasedBytes,
      });
      this.#abandoned.push(entry);
      if (this.#abandoned.length > ABANDON_LOG_MAX) this.#abandoned.shift();
      if (report !== null) this.#abandonedBytes += report.unreleasedBytes;
      this.#log.push(Object.freeze({ op: 'shutdown.abandon', code: ErrorCode.RELEASE_FAILED, reason: 'ABANDONED_UNRELEASED' }));
      if (this.#log.length > ERROR_LOG_MAX) this.#log.shift();
      this.#active = null;
      this.#activeName = null;
      return ok(Object.freeze({ abandoned: true, ...entry }));
    });
  }
}
