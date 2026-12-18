// Test-side helpers for M0.1B: a scriptable stand-in device and the ledger-versus-device comparison.
// Fixtures only, never part of src/. The device here is written independently of src/mock-device.mjs
// so that the comparison does not rest on one implementation checking itself.
import assert from 'node:assert/strict';

/**
 * A device that only remembers what it was asked to hold. Releases can be scripted to fail; a failed
 * release leaves the object on the device, exactly like a real refusal would.
 */
export function scriptedDevice() {
  const live = new Map(); // id -> bytes
  let peak = 0;
  let skip = 0;
  let failures = 0;
  let mode = 'throw';
  let refuseAlloc = 0;
  const log = { allocCalls: 0, freeCalls: 0, failedFrees: 0, unknownFrees: 0 };
  const held = () => { let n = 0; for (const b of live.values()) n += b; return n; };
  const hooks = {
    alloc(id, _kind, bytes) {
      log.allocCalls++;
      if (refuseAlloc > 0) { refuseAlloc--; return false; }
      live.set(id, bytes);
      peak = Math.max(peak, held());
      return true;
    },
    free(id) {
      log.freeCalls++;
      if (skip > 0) skip--;
      else if (failures > 0) {
        failures--;
        log.failedFrees++;
        if (mode === 'refuse') return false;
        throw new Error('scripted device: release failed');
      }
      if (!live.delete(id)) log.unknownFrees++;
      return undefined;
    },
  };
  return {
    hooks,
    live,
    log,
    held,
    peak: () => peak,
    objects: () => [...live.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([id, bytes]) => ({ id, bytes })),
    failFrees: ({ skip: s = 0, count = 1, mode: m = 'throw' } = {}) => { skip = s; failures = count; mode = m; },
    refuseAllocs: (count = 1) => { refuseAlloc = count; },
  };
}

/**
 * The comparison asked for in M0.1B: what the ledger believes the device holds must be exactly what
 * the device holds, object by object and byte by byte, live and orphaned alike.
 * @param ledger   table.ledger() or inspect().value.ledger
 * @param stats    table.stats()  or inspect().value.resources
 * @param objects  [{ id, bytes }] reported by the device itself
 */
export function assertLedgerMatchesDevice(ledger, stats, objects, label = '') {
  assert.notEqual(ledger, null, `${label} ledger list available`);
  const fromLedger = ledger.map((e) => ({ id: e.id, bytes: e.bytes })).sort((x, y) => (x.id < y.id ? -1 : 1));
  const fromDevice = objects.map((e) => ({ id: e.id, bytes: e.bytes })).sort((x, y) => (x.id < y.id ? -1 : 1));
  assert.deepEqual(fromLedger, fromDevice, `${label} ledger objects equal device objects`);
  const orphans = ledger.filter((e) => e.status === 'orphan');
  assert.equal(stats.orphanCount, orphans.length, `${label} orphan count`);
  assert.equal(stats.orphanBytes, orphans.reduce((n, e) => n + e.bytes, 0), `${label} orphan bytes`);
  assert.equal(stats.liveCount, ledger.length - orphans.length, `${label} live count`);
  assert.equal(stats.liveBytes + stats.orphanBytes, fromDevice.reduce((n, e) => n + e.bytes, 0), `${label} bytes held`);
  assert.equal(stats.heldBytes, stats.liveBytes + stats.orphanBytes, `${label} heldBytes`);
}

/** Between contract calls nothing call-scoped may be outstanding. */
export function assertSettled(stats, label = '') {
  assert.equal(stats.pendingCount, 0, `${label} no pending allocation outside a driver call`);
  assert.equal(stats.transientCount, 0, `${label} no transient allocation outside a driver call`);
}
