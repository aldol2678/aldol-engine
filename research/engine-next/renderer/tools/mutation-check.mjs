// ALDOL ENGINE NEXT M0.1B — negative control for the self-tests themselves.
// Each mutant deliberately breaks ONE contract rule in a throw-away copy of src/. The self-test
// suite must then FAIL ("killed"). A mutant that survives is a gap in the tests and is reported.
// Usage: node tools/mutation-check.mjs <empty-work-dir> [FROM TO]   e.g. ... M01 M30
//   (ids compare as strings: M100..M110 lie inside the default M00..M99 range; M10 M109 selects M10..M109)
//   Never modifies the package itself. FROM/TO select an inclusive id range so that the check can be
//   run in several short steps (the full list takes a few minutes).
import { cpSync, readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = process.argv[2] ? resolve(process.argv[2]) : null;
if (!work) { console.error('usage: node tools/mutation-check.mjs <empty-work-dir> [FROM TO]'); process.exit(2); }
const from = process.argv[3] ?? 'M00';
const to = process.argv[4] ?? 'M99';
if (existsSync(work) && readdirSync(work).length > 0) { console.error('work dir must be empty'); process.exit(2); }
mkdirSync(work, { recursive: true });
for (const item of ['src', 'tests', 'package.json']) cpSync(join(root, item), join(work, item), { recursive: true });

const MUTANTS = [
  ['M01', 'frame.mjs', "if (!Number.isFinite(v)) bad('F_NONFINITE'", "if (false) bad('F_NONFINITE'", 'NaN/Infinity accepted'],
  // render-cost: M02/M03/M09 patterns follow the rewritten entity loop; the mutated rules are unchanged.
  ['M02', 'frame.mjs', 'if (id <= prevId) {', 'if (id < prevId) {', 'duplicate entity ids accepted'],
  ['M03', 'frame.mjs', "      bad('F_ORDER', entityPath(i, 'id'), 'entities must be sorted by ascending id');\n", '', 'unsorted entities accepted'],
  ['M04', 'frame.mjs', 'entities[i] = Object.freeze({', 'entities[i] = ({', 'entity records left mutable'],
  ['M05', 'frame.mjs', "return typeof value === 'object' && value !== null && brand.has(value);", "return typeof value === 'object' && value !== null;", 'any object counts as a snapshot'],
  ['M06', 'frame.mjs', "if (len > max) bad('F_SIZE'", "if (len > max + 1) bad('F_SIZE'", 'size limit off by one'],
  ['M07', 'frame.mjs', 'events: Object.freeze(events),', 'events: Object.freeze(rawEvents),', 'snapshot aliases caller-owned event objects'],
  ['M08', 'frame.mjs', "if (!('value' in d)) bad('F_ACCESSOR', `${path}.${k}`", "if (false) bad('F_ACCESSOR', `${path}.${k}`", 'accessor properties not rejected as such'],
  ['M09', 'frame.mjs', "if (entityId !== 0 && !hasEntity(entities, entities.length, entityId)) bad('F_EVENT_REF'", "if (false) bad('F_EVENT_REF'", 'dangling event references accepted'],
  ['M10', 'frame.mjs', 'v.setFloat64(o, e.scale); o += 8;', 'o += 8;', 'scale missing from the byte encoding'],
  ['M11', 'frame.mjs', "if (f.tick < 0) bad('F_RANGE'", "if (false) bad('F_RANGE'", 'negative tick accepted'],
  ['M12', 'frame.mjs', 'if (f.version !== FRAME_VERSION) bad(', 'if (false) bad(', 'unsupported frame versions accepted'],
  ['M13', 'backend.mjs', 'acceptEvidence: Object.freeze([Evidence.REAL]),', 'acceptEvidence: Object.freeze([Evidence.REAL, Evidence.MOCK]),', 'mock evidence accepted by default'],
  ['M14', 'backend.mjs', 'if (r.explicit !== true) throw', 'if (false) throw', 'recovery without explicit flag'],
  ['M15', 'backend.mjs', 'if (r.lostGeneration !== this.#lostGeneration) {', 'if (false) {', 'recovery with wrong generation'],
  ['M16', 'backend.mjs', "    this.#table.settle(threw);\n", '', 'call-scoped resources never settled (transients leak, pending never committed)'],
  ['M17', 'backend.mjs', "if (status === 'lost') this.#toLost('DEVICE_REPORTED_LOSS', true);\n    else if (status === 'unknown')", "if (status === 'unknown')", 'reported device loss not acted on'],
  ['M18', 'backend.mjs', 'if (this.#resizesSinceFrame > this.#config.maxResizesPerFrame) {', 'if (false) {', 'resize storm not limited'],
  ['M19', 'backend.mjs', 'if (dpr < SURFACE_LIMITS.minDpr || dpr > SURFACE_LIMITS.maxDpr) {', 'if (false) {', 'abnormal DPR accepted'],
  ['M20', 'backend.mjs', "        this.#toLost(unreleased ? 'RELEASE_FAILED' : 'DRIVER_FAULT', false);\n", '', 'unknown driver fault does not fail closed'],
  ['M21', 'backend.mjs', 'if (frame.entities.length > budget.maxEntities) {', 'if (false) {', 'entity budget not enforced'],
  ['M22', 'backend.mjs', 'if (!isRenderFrame(frame)) {', 'if (false) {', 'render accepts non-snapshots'],
  ['M23', 'backend.mjs', "lost: Object.freeze({ init: RUN, capabilities: RUN, resize: ErrorCode.DEVICE_LOST, render: ErrorCode.DEVICE_LOST,", "lost: Object.freeze({ init: RUN, capabilities: RUN, resize: ErrorCode.DEVICE_LOST, render: RUN,", 'render allowed while lost'],
  ['M24', 'backend.mjs', "      if (this.#state === State.DISPOSED) {\n        // Same result again.", "      if (false) {\n        // Same result again.", 'dispose not idempotent'],
  ['M25', 'backend.mjs', "if ('recovery' in c) throw cerr(ErrorCode.BAD_CONFIG, 'RECOVERY_WITHOUT_LOSS'", "if (false) throw cerr(ErrorCode.BAD_CONFIG, 'RECOVERY_WITHOUT_LOSS'", 'recovery key accepted on a fresh backend'],
  ['M26', 'backend.mjs', '    this.#table.bumpGeneration(); // every outstanding handle is now a generation mismatch\n', '', 'generation not advanced on loss'],
  ['M27', 'backend.mjs', "    this.#revokeCtx(); // the driver can no longer allocate or free through a stale context\n", '', 'driver context not revoked on loss'],
  ['M28', 'capabilities.mjs', 'if (status !== Support.SUPPORTED) {', 'if (false) {', 'unknown capability treated as usable'],
  ['M29', 'capabilities.mjs', 'if (claimed === Evidence.REAL && !VERIFIED_REAL_DRIVERS.includes(kind)) {', 'if (false) {', 'unverified "real" evidence believed'],
  ['M30', 'capabilities.mjs', 'if (!acceptEvidence.includes(report.evidence)) {', 'if (false) {', 'evidence class not checked'],
  ['M31', 'capabilities.mjs', 'if (v === Support.SUPPORTED && evidence === Evidence.NONE) v = Support.UNKNOWN;', '', 'claims without evidence kept as supported'],
  ['M32', 'resources.mjs', "if (entry.lastFreedSerial === serial) throw err(ErrorCode.DOUBLE_FREE, 'ALREADY_FREED', 'resource was already released');", '', 'double free not identified'],
  ['M33', 'resources.mjs', 'if (generation !== this.#generation) {', 'if (false) {', 'device generation not checked'],
  ['M34', 'resources.mjs', 'if (this.#liveBytes + this.#orphanBytes + bytes > this.#maxBytes) {', 'if (false) {', 'byte budget not enforced'],
  ['M35', 'resources.mjs', '      if (!deviceGone && !this.#deviceFree(id)) this.#quarantine(id, entry.kind, entry.bytes);\n', '', 'forced release skips the device (device-side leak)'],
  ['M36', 'resources.mjs', 'if (entry.live && entry.serial === serial) return entry;', 'if (entry.live) return entry;', 'slot reuse (ABA) not detected'],
  ['M37', 'host.mjs', 'if (r === null || r.confirm !== RECOVERY_CONFIRMATION) {', 'if (r === null) {', 'host recovery without confirmation'],
  ['M38', 'host.mjs', "      if (this.#active !== null) {\n        const view = this.#view();", "      if (false) {\n        const view = this.#view();", 'host silently replaces the active (or unreleased) backend'],
  ['M39', 'mock-device.mjs', '        if (backbuffer !== null) owned.push(backbuffer);\n', '', 'mock driver leaks its backbuffer'],
  ['M40', 'null-renderer.mjs', "KNOWN_FEATURES.map((f) => [f, Support.UNSUPPORTED])", "KNOWN_FEATURES.map((f) => [f, Support.SUPPORTED])", 'null renderer claims GPU features'],
  // ---- M0.1B: one mutant per hardened rule (F01..F07 and the further failure boundaries) ----
  ['M41', 'backend.mjs', "else if (status === 'unknown') this.#toLost('DEVICE_STATE_UNKNOWN', false);", "else if (status === 'unknown') this.#toLost('DEVICE_STATE_UNKNOWN', true);", 'F01: unanswered liveness query treated as a confirmed loss (no release attempted)'],
  ['M42', 'backend.mjs', "if (answer === false) return 'alive';", "if (answer !== true) return 'alive';", 'F01: a non-boolean liveness answer counts as alive'],
  ['M43', 'backend.mjs', "    } catch {\n      return 'unknown';\n    }\n    if (answer === true) return 'lost';", "    } catch {\n      return 'alive';\n    }\n    if (answer === true) return 'lost';", 'F01: a throwing liveness query counts as alive'],
  ['M44', 'backend.mjs', "this.#toLost(thrown.reason, this.#deviceStatus() === 'lost');", 'this.#toLost(thrown.reason, true);', 'F01: a driver-thrown E_DEVICE_LOST is assumed confirmed'],
  ['M45', 'backend.mjs', "if (status === 'unknown') return this.#fail('init', ErrorCode.RECOVERY_DENIED, 'DEVICE_STATE_UNKNOWN',", "if (false) return this.#fail('init', ErrorCode.RECOVERY_DENIED, 'DEVICE_STATE_UNKNOWN',", 'F01: recovery proceeds while the device state is unknown'],
  ['M46', 'backend.mjs', "if (status === 'lost') return this.#fail('init', ErrorCode.DEVICE_LOST, 'DEVICE_UNAVAILABLE',", "if (false) return this.#fail('init', ErrorCode.DEVICE_LOST, 'DEVICE_UNAVAILABLE',", 'F01: recovery opens a device that reports lost'],
  ['M47', 'resources.mjs', "    if (!confirmed) throw err(ErrorCode.RELEASE_FAILED, 'DEVICE_FREE_FAILED', 'the device did not confirm the release; the resource is quarantined');\n", '', 'F02: free() swallows an unconfirmed release'],
  ['M48', 'resources.mjs', "    if (!confirmed) this.#quarantine(this.#deviceId(slot, entry.serial), entry.kind, entry.bytes);\n", '', 'F02: an unconfirmed release is not quarantined (dropped from the ledger)'],
  ['M49', 'resources.mjs', 'if (!deviceGone && !this.#deviceFree(id)) this.#quarantine(id, entry.kind, entry.bytes);', 'if (!deviceGone) this.#deviceFree(id);', 'F02: forced release drops what the device refused'],
  // M0.1D: M50 and M52 rewritten with the same intent (the M0.1B text no longer exists exactly once)
  ['M50', 'resources.mjs', "if (receipt === false) throw err(ErrorCode.RELEASE_FAILED, 'DEVICE_FREE_REFUSED'", "if (receipt === null) throw err(ErrorCode.RELEASE_FAILED, 'DEVICE_FREE_REFUSED'", 'F02: a refusal (false) counts as a confirmed release'],
  ['M51', 'resources.mjs', "    if (!confirmed) this.#quarantine(oldId, entry.kind, entry.bytes);\n", '', 'F02: replace() drops the old object when its release is refused'],
  ['M52', 'resources.mjs', '        this.#applyFreeOutcome(orphan);\n        remaining.push(orphan);\n', '        this.#applyFreeOutcome(orphan);\n', 'F02: a failed retry forgets the orphan'],
  ['M53', 'resources.mjs', '        if (!confirmed) unconfirmed++;\n', '', 'F02: settle() does not report unconfirmed releases'],
  ['M54', 'backend.mjs', "    if (report.unreleasedCount > 0) {\n      return this.#fail('dispose', ErrorCode.RELEASE_FAILED,", "    if (false) {\n      return this.#fail('dispose', ErrorCode.RELEASE_FAILED,", 'F02/F07: dispose() reports success with unreleased device objects'],
  ['M55', 'backend.mjs', "          this.#table.retryOrphans();\n          const held = this.#table.stats();\n          report =", "          const held = this.#table.stats();\n          report =", 'F02: a later dispose() does not retry'],
  ['M56', 'backend.mjs', "const after = this.#forceRelease('dispose', closeError, false);", "const after = this.#forceRelease('dispose', closeError, true);", 'F02: dispose() assumes the device is gone and releases nothing'],
  ['M57', 'backend.mjs', "    if (releaseFault()) {\n      this.#toLost('RELEASE_FAILED', false);", "    if (false) {\n      this.#toLost('RELEASE_FAILED', false);", 'F02: an unconfirmed call-scoped release is not reported'],
  ['M58', 'backend.mjs', "    this.#forceRelease('loss', closeError, confirmed);", "    this.#forceRelease('loss', null, confirmed);", 'F07: a close() failure during loss is dropped'],
  ['M59', 'mock-device.mjs', '      if (firstError !== null) throw firstError;\n', '', 'F07: mock close() swallows a failed release'],
  ['M60', 'mock-device.mjs', '            firstError = firstError ?? e;\n', '            throw e;\n', 'F07: mock close() stops releasing at the first failure'],
  ['M61', 'resources.mjs', '    if (held + bytes > this.#maxBytes) {', '    if (false) {', 'F03: replace() overlap may exceed the byte budget'],
  ['M62', 'resources.mjs', "    if (this.#liveCount + this.#orphans.length + 1 > this.#maxResources) {\n      this.#rejected++;\n      throw err(ErrorCode.BUDGET_EXCEEDED, 'RESOURCE_COUNT_PEAK'", "    if (false) {\n      this.#rejected++;\n      throw err(ErrorCode.BUDGET_EXCEEDED, 'RESOURCE_COUNT_PEAK'", 'F03: replace() overlap may exceed the object budget'],
  ['M63', 'resources.mjs', '    this.#notePeak(held + bytes); // the overlap is real device memory\n', '', 'F03: peakBytes ignores the replace() overlap'],
  ['M64', 'resources.mjs', 'if (this.#liveBytes + this.#orphanBytes + bytes > this.#maxBytes) {', 'if (this.#liveBytes + bytes > this.#maxBytes) {', 'F03: orphaned bytes not counted against the budget'],
  ['M65', 'resources.mjs', "    if (this.#liveCount + this.#orphans.length + 1 > this.#maxResources) {\n      this.#rejected++;\n      throw err(ErrorCode.BUDGET_EXCEEDED, 'RESOURCE_COUNT',", "    if (this.#liveCount + 1 > this.#maxResources) {\n      this.#rejected++;\n      throw err(ErrorCode.BUDGET_EXCEEDED, 'RESOURCE_COUNT',", 'F03: orphaned objects not counted against the budget'],
  ['M66', 'host.mjs', "      if (r === null || r.abandonUnreleased !== ABANDON_CONFIRMATION) return result;\n", '', 'F03: host forgets a backend with unreleased objects without confirmation'],
  ['M67', 'host.mjs', "          this.#active = backend;\n          this.#activeName = name;\n        }\n        return result;", "        }\n        return result;", 'F03: host drops a failed start that left device objects behind'],
  ['M68', 'backend.mjs', "      if (!isRenderFrame(frame)) {\n        this.#counters.framesDropped++;", "      if (!isRenderFrame(frame)) {\n        this.#resizesSinceFrame = 0;\n        this.#counters.framesDropped++;", 'F04: a rejected frame renews the resize allowance'],
  ['M69', 'backend.mjs', "      if (run.failure) {\n        this.#counters.framesDropped++;", "      if (run.failure) {\n        this.#resizesSinceFrame = 0;\n        this.#counters.framesDropped++;", 'F04: a frame the driver failed to draw renews the resize allowance'],
  ['M70', 'backend.mjs', "      if (frame.entities.length > budget.maxEntities) {\n        this.#counters.framesDropped++;", "      if (frame.entities.length > budget.maxEntities) {\n        this.#resizesSinceFrame = 0;\n        this.#counters.framesDropped++;", 'F04: an over-budget frame renews the resize allowance'],
  ['M71', 'backend.mjs', "      this.#resizesSinceFrame = 0;\n      this.#state = State.READY;", "      this.#state = State.READY;", 'F04: a recovered device does not start with a fresh allowance'],
  ['M72', 'backend.mjs', "    if (!('value' in d)) throw cerr(code, `${what}_ACCESSOR`, `${what} must not use accessors`);\n    const v = d.value;\n    if (typeof v !== 'string'", "    const v = value[i];\n    if (typeof v !== 'string'", 'F05: list elements read by direct access (accessors run)'],
  ['M73', 'backend.mjs', "      if (d === undefined || !('value' in d)) continue;\n      const v = d.value;\n      if ((typeof v === 'number'", "      const v = raw[k];\n      if ((typeof v === 'number'", 'F05: driver stats read by direct access (accessors run)'],
  ['M74', 'resources.mjs', "const table = dataField(handle, 'table');", 'const table = handle.table;', 'F05: handle fields read by direct access (accessors run)'],
  ['M75', 'host.mjs', "    if (d === undefined || !('value' in d)) return null;\n    out[k] = d.value;", '    out[k] = request[k];', 'F05: host request read by direct access (accessors run)'],
  ['M76', 'host.mjs', "      if (d === undefined || !('value' in d) || typeof d.value !== 'function') throw new TypeError(`factory \"${name}\" must be a function`);\n      this.#factories.set(name, d.value);", '      this.#factories.set(name, factories[name]);', 'F05: host factories read by direct access (accessors run)'],
  ['M77', 'resources.mjs', 'if (entry.scope === Scope.PENDING && !failed) {', 'if (entry.scope === Scope.PENDING) {', 'F06: allocations of a failed call are kept (no rollback)'],
  ['M78', 'backend.mjs', 'alloc: (kind, bytes) => (guard(), table.alloc(kind, bytes, Scope.PENDING)),', 'alloc: (kind, bytes) => (guard(), table.alloc(kind, bytes, Scope.COMMITTED)),', 'F06: driver allocations are committed immediately'],
  ['M79', 'resources.mjs', "    if (entry.scope === Scope.PENDING) {\n      entry.scope = Scope.COMMITTED;\n      this.#pendingCount--;\n    }\n    return handle;", '    return handle;', 'F06: commit() does not commit'],
  ['M80', 'mock-device.mjs', "meshes.set(kind, ctx.commit(ctx.alloc('mesh', MOCK_COSTS.bytesPerMesh)));", "meshes.set(kind, ctx.alloc('mesh', MOCK_COSTS.bytesPerMesh));", 'F06: mock mesh cache keeps handles that are rolled back'],
  ['M81', 'resources.mjs', "    if (entry.scope === Scope.TRANSIENT) throw err(ErrorCode.BAD_CONFIG, 'TRANSIENT_NOT_COMMITTABLE', 'a transient allocation cannot be committed');\n", '', 'F06: a transient can be committed'],
  ['M82', 'backend.mjs', "        if (held.orphanCount > 0) {\n          return this.#fail('init', recovering ?", "        if (false) {\n          return this.#fail('init', recovering ?", 'restart/recovery allowed while device objects are unreleased'],
  ['M83', 'backend.mjs', '        if (after.releaseFailures !== mark) {', '        if (false) {', 'failed open hides an unconfirmed release'],
  ['M84', 'backend.mjs', "const after = this.#forceRelease('init-failure', closeError, false);", "const after = this.#forceRelease('init-failure', closeError, true);", 'failed open assumes the device is gone and releases nothing'],
  ['M85', 'backend.mjs', "  if (typeof then !== 'function') return value;\n", '  return value;\n', 'thenable driver results accepted'],
  ['M86', 'capabilities.mjs', "if (raw !== null && (typeof raw === 'object' || typeof raw === 'function') && typeof raw.then === 'function') {", 'if (false) {', 'thenable probe results not recognised'],
  ['M87', 'backend.mjs', "if (driver.isLost !== undefined && typeof driver.isLost !== 'function') throw new TypeError('driver.isLost must be a function');", '', 'malformed isLost accepted at construction'],
  ['M88', 'resources.mjs', "    if (typeof rawAlloc !== 'function' || typeof rawFree !== 'function') {", '    if (false) {', 'malformed device hooks accepted by the ledger'],
  // M0.1D (C-01 / C-02) — ids stay within M89..M99 so that run-all's M61..M99 range covers them
  ['M89', 'resources.mjs', '        if (info === null) return; // synchronous primitive receipt: confirmed\n', '        return;\n', 'C-01: a thenable / object answer counts as a confirmed release'],
  ['M90', 'resources.mjs', '      if (orphan.status === QuarantineStatus.RELEASE_PENDING) {', '      if (false) {', 'C-01: a release in flight is freed again (double free)'],
  ['M91', 'resources.mjs', '    if (!threw && answer === false) {', '    if (answer !== true) {', 'C-02: an unknown allocation outcome is treated as a clean refusal (0 bytes)'],
  ['M92', 'resources.mjs', '    this.#serial = serial; // the reserved id is burnt: never handed out again\n', '', 'C-02: the reserved id of an unknown allocation is reused'],
  ['M93', 'resources.mjs', "    if (answer === false) return 'absent';", "    if (answer !== true) return 'absent';", 'C-02: an unclear owns() answer counts as absent'],
  ['M94', 'resources.mjs', "        if (owned === 'unknown') {", '        if (false) {', 'C-02: an unresolved unknown object is freed blindly'],
  // M0.1F: M95/M96 patterns follow the rewritten settlement and lock code; the mutated rule is unchanged.
  ['M95', 'resources.mjs', '    record.status = QuarantineStatus.UNKNOWN;\n    record.cause = `ASYNC_SETTLED_${how}`;', '    this.#orphans = this.#orphans.filter((o) => o !== record);\n    this.#orphanBytes -= record.bytes;\n    record.cause = `ASYNC_SETTLED_${how}`;', 'C-01: a settled thenable releases the ledger'],
  ['M96', 'resources.mjs', '    if (this.#busy) {\n      this.#reentryRefusals++;', '    if (false) {\n      this.#reentryRefusals++;', 'concurrency: a hook may re-enter the ledger'],
  ['M97', 'backend.mjs', "      this.#toLost('OWNERSHIP_UNKNOWN', false);\n", '', 'C-02: the backend stays ready after an unknown allocation outcome'],
  ['M98', 'backend.mjs', '        if (after.unknownAllocs !== unknownMark) {', '        if (false) {', 'C-02: a failed open hides an unknown allocation outcome'],
  ['M99', 'resources.mjs', '    this.#orphanBytes += bytes;\n    return record;', '    return record;', 'C-01/C-02: quarantined objects are not charged against the budget'],
  // M0.1F async transaction boundary (ids sort inside the default M00..M99 string range)
  ['M100', 'resources.mjs', '        this.#allocInFlightSkips++;\n        remaining.push(orphan);\n        continue;\n', '', 'E01: owns() resolves an allocation that is still in flight'],
  ['M101', 'resources.mjs', '      record.allocInFlight = true;\n', '', 'E01: an allocation answered by a thenable is not marked in flight'],
  ['M102', 'resources.mjs', '        this.#flushObservers();\n        this.#drainSettlements();\n        this.#checkCounters();\n      } finally {\n        this.#busy = false;\n      }', '      } finally {\n        this.#busy = false;\n        this.#flushObservers();\n        this.#drainSettlements();\n      }', 'E02/E08: untrusted then() observed outside the operation lock'],
  ['M103', 'resources.mjs', '    if (token.state !== \'open\') {', '    if (false) {', 'E03: settlement is not one-shot (duplicates applied)'],
  ['M104', 'resources.mjs', '    if (record.attempt !== token) {', '    if (false) {', 'E03: a settlement is not matched to the current attempt'],
  ['M105', 'resources.mjs', '    if (this.#busy) this.#settlements.push({ token, how });\n    else this.#applySettlement(token, how);', '    this.#applySettlement(token, how);', 'E02/E03: a settlement fired during an operation is applied in the middle of it'],
  ['M106', 'resources.mjs', 'answer differently the second time.\n    const id = this.#deviceId(slot, entry.serial);', 'answer differently the second time.\n    const id = this.#deviceId(handle.slot, handle.serial);', 'E02: free() re-reads an untrusted handle for the device id'],
  ['M107', 'resources.mjs', '      if (token.state === \'open\') token.state = \'void\';', '', 'E03: an unobservable attempt can still be settled'],
  ['M108', 'resources.mjs', '    if (!this.#orphans.includes(record)) { this.#lateSettlements++;', '    if (false) { this.#lateSettlements++;', 'E03/E05: a late settlement is applied to a record no longer quarantined'],
  // M0.1F-G01: releaseAll options
  ['M109', 'resources.mjs', '    return this.#run(() => this.#releaseAll(this.#releaseOptions(options)));', '    const gone = this.#releaseOptions(options);\n    return this.#run(() => this.#releaseAll(gone));', 'G01: releaseAll options read before the operation lock'],
  ['M110', 'resources.mjs', "    if (!('value' in d)) throw err(ErrorCode.BAD_CONFIG, 'RELEASE_OPTIONS_ACCESSOR'", "    if (!('value' in d)) return options.deviceGone === true;\n    if (false) throw err(ErrorCode.BAD_CONFIG, 'RELEASE_OPTIONS_ACCESSOR'", 'G01: a deviceGone accessor is run'],
  // render-cost: entities no longer go through readRecord (M08 covers the frame and its events)
  ['M111', 'frame.mjs', "    checkEntityKeys(obj, i);\n", '', 'unknown entity keys accepted'],
  ['M112', 'frame.mjs', "  bad('F_ACCESSOR', entityPath(i, key), 'accessor properties are not allowed');\n", '', 'entity accessor properties not rejected as such'],
  // G-RC01: the key list has to come from one single question
  ['M113', 'frame.mjs', "  const own = Reflect.ownKeys(obj);\n  if (own.length > ENTITY_KEYS.length)", "  Reflect.ownKeys(obj);\n  const own = Reflect.ownKeys(obj);\n  if (own.length > ENTITY_KEYS.length)", 'G-RC01: entity keys asked for twice'],
];

const testFiles = readdirSync(join(work, 'tests', 'self')).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => join('tests', 'self', f));
const run = () => spawnSync(process.execPath, ['--test', ...testFiles], { cwd: work, encoding: 'utf8' });
const failed = (out) => [...out.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1].split(' ')[0]);

const control = run();
console.log(`CONTROL unmutated copy: exit ${control.status} (must be 0)`);
if (control.status !== 0) { console.log(control.stdout); process.exit(1); }

let survived = 0;
let broken = 0;
const selected = MUTANTS.filter(([id]) => id >= from && id <= to);
console.log(`RANGE ${from}..${to}: ${selected.length} of ${MUTANTS.length} mutants`);
const ids = MUTANTS.map(([id]) => id);
if (new Set(ids).size !== ids.length) { console.log('DUPLICATE mutant ids'); process.exit(1); }
for (const [id, file, find, replace, what] of selected) {
  const path = join(work, 'src', file);
  const original = readFileSync(path, 'utf8');
  const count = original.split(find).length - 1;
  if (count !== 1) { console.log(`${id} INVALID_MUTANT ${file}: pattern found ${count} times — ${what}`); broken++; continue; }
  writeFileSync(path, original.replace(find, replace));
  const result = run();
  writeFileSync(path, original);
  const killers = [...new Set(failed(result.stdout))];
  if (result.status === 0) { survived++; console.log(`${id} SURVIVED ${file}: ${what}`); }
  else console.log(`${id} KILLED   ${file}: ${what} — exit ${result.status}, failing: ${killers.slice(0, 8).join(' ')}${killers.length > 8 ? ` (+${killers.length - 8})` : ''}`);
}
const after = run();
console.log(`CONTROL restored copy: exit ${after.status} (must be 0)`);
console.log(`SUMMARY range=${from}..${to} mutants=${selected.length} killed=${selected.length - survived - broken} survived=${survived} invalid=${broken} total_defined=${MUTANTS.length}`);
process.exit(survived === 0 && broken === 0 && after.status === 0 && selected.length > 0 ? 0 : 1);
