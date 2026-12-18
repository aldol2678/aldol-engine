// ALDOL ENGINE NEXT M0.1B — mock device backend. MOCK ONLY: it simulates a device (allocation
// accounting, scripted allocation failures, device loss) so that the contract can be exercised
// without a GPU. Nothing here is evidence about real WebGL2/WebGPU/native support.
// Faults are scripted through `control`; there is no randomness and no clock.
// M0.1B: releases and the liveness answer can be scripted to fail too, and the device exposes the
// objects it holds so that a test can reconcile them with the backend's ledger one by one.
// M0.1D: scripted ownership faults (an allocation that places the object and then throws, one that
// throws first, one that answers with a thenable; a release that answers with a thenable that
// resolves, rejects or stays pending) and an owns(id) hook so UNKNOWN ownership can be resolved.
// All of it is MOCK behaviour, not a statement about any real driver.

import { RendererBackend } from './backend.mjs';
import { ContractError, ErrorCode } from './errors.mjs';
import { KNOWN_FEATURES, Support, Evidence } from './capabilities.mjs';

const S = Support.SUPPORTED;
const U = Support.UNSUPPORTED;
const Q = Support.UNKNOWN;

export const MOCK_PROFILES = Object.freeze({
  'mock-webgl2': Object.freeze({ surface: S, instancing: S, 'depth-buffer': S, 'float-targets': Q, webgl2: S, webgpu: U }),
  'mock-webgpu': Object.freeze({ surface: S, instancing: S, 'depth-buffer': S, 'float-targets': S, webgl2: U, webgpu: S }),
  'mock-unknown': Object.freeze(Object.fromEntries(KNOWN_FEATURES.map((f) => [f, Q]))),
});

// A hand-made deferred thenable (no Promise, no clock): it settles only when the test says so.
function deferredThenable() {
  let state = 'pending';
  const waiting = [];
  const thenable = Object.freeze({
    then(onFulfilled, onRejected) {
      if (state === 'pending') waiting.push([onFulfilled, onRejected]);
      else if (state === 'fulfilled' && typeof onFulfilled === 'function') onFulfilled(undefined);
      else if (state === 'rejected' && typeof onRejected === 'function') onRejected(new Error('mock device: asynchronous operation failed'));
      return undefined;
    },
  });
  const settle = (fulfilled) => {
    if (state !== 'pending') return;
    state = fulfilled ? 'fulfilled' : 'rejected';
    for (const [f, r] of waiting.splice(0)) {
      if (fulfilled && typeof f === 'function') f(undefined);
      if (!fulfilled && typeof r === 'function') r(new Error('mock device: asynchronous operation failed'));
    }
  };
  return { thenable, settle };
}

export const MOCK_COSTS = Object.freeze({ bytesPerPixel: 4, bytesPerInstance: 32, bytesPerMesh: 1024, meshCacheMax: 64 });

/**
 * @param {keyof MOCK_PROFILES} profileName
 * @returns {{driver:object, control:object}} driver for RendererBackend, control for scripted faults
 */
export function createMockDevice(profileName = 'mock-webgl2') {
  if (!Object.hasOwn(MOCK_PROFILES, profileName)) throw new TypeError(`unknown mock profile: ${profileName}`);

  const dev = { open: false, lost: false, live: new Map(), totalAllocs: 0, totalFrees: 0, unknownFrees: 0, failedFrees: 0, peakBytes: 0, opens: 0, closes: 0, draws: 0 };
  let probeOverride = null;
  let failSkip = 0;
  let failCount = 0;
  let failMode = 'refuse';
  const pendingFrees = []; // { id, settle } for mode 'thenable-pending'
  let freeFailSkip = 0;
  let freeFailCount = 0;
  let freeFailMode = 'throw';
  let livenessFaults = 0;
  const liveBytes = () => {
    let total = 0;
    for (const b of dev.live.values()) total += b;
    return total;
  };
  let pendingThrow = null;
  let loseDuringDraw = false;
  let backbuffer = null;
  let meshes = new Map();

  const lostError = (reason) => new ContractError(ErrorCode.DEVICE_LOST, reason, 'mock device is lost');

  const driver = Object.freeze({
    kind: profileName,
    baseFeatures: Object.freeze(['surface']),
    deviceHooks: Object.freeze({
      alloc(id, _kind, bytes) {
        if (dev.lost || !dev.open) return false;
        if (failSkip > 0) failSkip--;
        else if (failCount > 0) {
          failCount--;
          if (failMode === 'throw-before-place') throw new Error('mock device: allocation failed before placing');
          if (failMode === 'throw-after-place') {
            dev.live.set(id, bytes);
            dev.totalAllocs++;
            if (liveBytes() > dev.peakBytes) dev.peakBytes = liveBytes();
            throw new Error('mock device: allocation failed after placing');
          }
          if (failMode === 'thenable') {
            dev.live.set(id, bytes);
            dev.totalAllocs++;
            if (liveBytes() > dev.peakBytes) dev.peakBytes = liveBytes();
            const d = deferredThenable();
            d.settle(true);
            return d.thenable;
          }
          return false;
        }
        dev.live.set(id, bytes);
        dev.totalAllocs++;
        const held = liveBytes();
        if (held > dev.peakBytes) dev.peakBytes = held;
        return true;
      },
      free(id) {
        if (dev.lost) return undefined; // the device already dropped everything
        if (freeFailSkip > 0) freeFailSkip--;
        else if (freeFailCount > 0) {
          // scripted fault: the object stays on the device
          freeFailCount--;
          dev.failedFrees++;
          if (freeFailMode === 'refuse') return false;
          if (freeFailMode === 'thenable-pending') {
            // the release is in flight: the object stays until settlePendingFrees()
            const d = deferredThenable();
            pendingFrees.push({ id, settle: d.settle });
            return d.thenable;
          }
          throw new Error('mock device: release failed');
        }
        if (dev.live.delete(id)) dev.totalFrees++;
        else dev.unknownFrees++;
        return undefined;
      },
      owns(id) {
        if (dev.lost) return false; // a lost device dropped everything
        return dev.live.has(id);
      },
    }),
    probe() {
      if (probeOverride !== null) return probeOverride();
      // A lost device cannot answer: everything is unknown until the platform restores it.
      if (dev.lost) return { evidence: Evidence.MOCK, features: MOCK_PROFILES['mock-unknown'] };
      return { evidence: Evidence.MOCK, features: MOCK_PROFILES[profileName] };
    },
    isLost() {
      if (livenessFaults > 0) {
        livenessFaults--;
        throw new Error('mock device: liveness query failed');
      }
      return dev.lost;
    },
    open(ctx, surface) {
      if (dev.lost) throw lostError('DEVICE_UNAVAILABLE');
      dev.open = true;
      dev.opens++;
      meshes = new Map();
      backbuffer = null;
      backbuffer = ctx.alloc('backbuffer', surface.pixelWidth * surface.pixelHeight * MOCK_COSTS.bytesPerPixel);
    },
    resize(ctx, surface) {
      if (dev.lost) throw lostError('DEVICE_REPORTED_LOSS');
      backbuffer = ctx.replace(backbuffer, surface.pixelWidth * surface.pixelHeight * MOCK_COSTS.bytesPerPixel);
    },
    draw(ctx, frame) {
      if (dev.lost) throw lostError('DEVICE_REPORTED_LOSS');
      if (pendingThrow !== null) {
        const { value } = pendingThrow;
        pendingThrow = null;
        throw value;
      }
      ctx.transient('instances', Math.max(1, frame.entities.length) * MOCK_COSTS.bytesPerInstance);
      if (loseDuringDraw) {
        loseDuringDraw = false;
        control.loseDevice();
        throw lostError('LOST_DURING_DRAW');
      }
      const used = new Set();
      for (const e of frame.entities) used.add(e.kind);
      for (const kind of used) {
        if (meshes.has(kind)) continue;
        if (meshes.size >= MOCK_COSTS.meshCacheMax) {
          for (const [cached, handle] of meshes) {
            if (used.has(cached)) continue;
            ctx.free(handle);
            meshes.delete(cached);
          }
          if (meshes.size >= MOCK_COSTS.meshCacheMax) {
            throw new ContractError(ErrorCode.BUDGET_EXCEEDED, 'MESH_CACHE', 'frame uses more distinct kinds than the mesh cache holds');
          }
        }
        // The mesh cache is an explicit partial cache: an entry stays valid and owned by this
        // driver even if a later step of the same frame fails, so it is committed at once.
        meshes.set(kind, ctx.commit(ctx.alloc('mesh', MOCK_COSTS.bytesPerMesh)));
      }
      dev.draws++;
      return { drawCalls: used.size, instances: frame.entities.length, events: frame.events.length, meshesCached: meshes.size };
    },
    close(ctx, info) {
      // Release everything even if one release fails, then report the first failure.
      let firstError = null;
      if (!info.deviceLost) {
        const owned = [...meshes.values()];
        if (backbuffer !== null) owned.push(backbuffer);
        for (const handle of owned) {
          try {
            ctx.free(handle);
          } catch (e) {
            firstError = firstError ?? e;
          }
        }
      }
      meshes = new Map();
      backbuffer = null;
      if (dev.open) dev.closes++;
      dev.open = false;
      if (firstError !== null) throw firstError;
    },
  });

  const control = Object.freeze({
    /** Device is lost now: it drops every object and stays unavailable until restoreDevice(). */
    loseDevice() {
      dev.lost = true;
      dev.open = false;
      dev.live.clear();
    },
    /** The platform makes a device available again. The backend still needs an explicit recovery. */
    restoreDevice() {
      dev.lost = false;
    },
    /**
     * After `skip` successful allocations, the next `count` allocations fail. mode 'refuse' (default):
     * the hook returns false. 'throw-before-place' / 'throw-after-place': the hook throws, before or
     * after the device took the object. 'thenable': the device takes the object and answers a thenable.
     */
    failAllocs({ skip = 0, count = 1, mode = 'refuse' } = {}) {
      failSkip = skip;
      failCount = count;
      failMode = ['throw-before-place', 'throw-after-place', 'thenable'].includes(mode) ? mode : 'refuse';
    },
    /**
     * After `skip` successful releases, the next `count` releases fail and the object stays on the
     * device. mode 'throw': the hook throws. mode 'refuse': the hook returns false. mode
     * 'thenable-pending' (M0.1D): the hook answers a thenable and the release stays in flight until
     * settlePendingFrees().
     */
    failFrees({ skip = 0, count = 1, mode = 'throw' } = {}) {
      freeFailSkip = skip;
      freeFailCount = count;
      freeFailMode = ['refuse', 'thenable-pending'].includes(mode) ? mode : 'throw';
    },
    /** Settles every release left pending by mode 'thenable-pending'. release=true: the object leaves the device and the promise resolves. */
    settlePendingFrees({ release = true } = {}) {
      const n = pendingFrees.length;
      for (const p of pendingFrees.splice(0)) {
        if (release && dev.live.delete(p.id)) dev.totalFrees++;
        p.settle(release);
      }
      return n;
    },
    /** The next `count` liveness queries throw: the device cannot say whether it is alive. */
    failLivenessQueries(count = 1) {
      livenessFaults = count;
    },
    /** Everything the device holds right now, as [{ id, bytes }], sorted by id. */
    liveObjects() {
      return Object.freeze([...dev.live.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([id, bytes]) => Object.freeze({ id, bytes })));
    },
    throwOnNextDraw(value) {
      pendingThrow = { value };
    },
    loseDuringNextDraw() {
      loseDuringDraw = true;
    },
    /** Replaces the probe result; pass null to restore the profile. */
    setProbe(fn) {
      probeOverride = fn;
    },
    stats() {
      return Object.freeze({
        open: dev.open, lost: dev.lost, liveCount: dev.live.size, liveBytes: liveBytes(),
        peakBytes: dev.peakBytes, failedFrees: dev.failedFrees,
        totalAllocs: dev.totalAllocs, totalFrees: dev.totalFrees, unknownFrees: dev.unknownFrees,
        opens: dev.opens, closes: dev.closes, draws: dev.draws,
      });
    },
  });

  return { driver, control };
}

export function createMockBackend(profileName = 'mock-webgl2') {
  const { driver, control } = createMockDevice(profileName);
  return { backend: new RendererBackend(driver), control };
}
