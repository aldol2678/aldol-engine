// SELF-TEST (same author as the implementation). Not independent verification.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RendererBackend, RenderHost, createNullRenderer, createMockBackend, createMockDevice, detectCapabilities, decideCapabilities,
  ErrorCode, State, Support, Evidence, KNOWN_FEATURES, VERIFIED_REAL_DRIVERS, REAL_GPU_STATUS, MOCK_PROFILES,
} from '../../src/index.mjs';
import { CONFIG, MOCK_CONFIG, frameOf, stubDriver, backendOf, allFeatures } from '../fixtures/helpers.mjs';

const stateOf = (b) => b.inspect().value.state;

test('K-01 the null backend claims no GPU capability and refuses any GPU requirement', () => {
  const backend = createNullRenderer();
  const caps = backend.capabilities().value;
  assert.equal(caps.evidence, Evidence.NONE);
  for (const f of KNOWN_FEATURES) assert.equal(caps.features[f], Support.UNSUPPORTED);
  assert.deepEqual({ ...caps.realGpu }, { status: 'NOT_RUN', verified: false, note: REAL_GPU_STATUS.note });
  for (const feature of KNOWN_FEATURES) {
    const r = backend.init({ ...CONFIG, requiredFeatures: [feature], acceptEvidence: ['real', 'mock', 'none'] });
    assert.equal(r.error.code, ErrorCode.CAPABILITY_UNSUPPORTED);
    assert.equal(r.error.reason, `FEATURE_UNSUPPORTED:${feature}`);
    assert.equal(stateOf(backend), State.CREATED);
  }
  assert.equal(backend.init(CONFIG).ok, true, 'with no GPU requirement the null backend starts');
});

test('K-02 mock evidence is not accepted by default: a mock device never starts unless the host opts in explicitly', () => {
  for (const profile of ['mock-webgl2', 'mock-webgpu']) {
    const { backend, control } = createMockBackend(profile);
    const r = backend.init(CONFIG); // default acceptEvidence is ["real"]
    assert.equal(r.error.code, ErrorCode.CAPABILITY_UNKNOWN);
    assert.equal(r.error.reason, 'EVIDENCE_NOT_ACCEPTED:surface');
    assert.equal(stateOf(backend), State.CREATED);
    assert.equal(control.stats().opens, 0, 'the device was never opened');
    assert.equal(control.stats().totalAllocs, 0);
    assert.equal(backend.init({ ...CONFIG, acceptEvidence: ['real', 'none'] }).error.code, ErrorCode.CAPABILITY_UNKNOWN);
    assert.equal(backend.init({ ...CONFIG, acceptEvidence: [] }).error.code, ErrorCode.CAPABILITY_UNKNOWN);
  }
});

test('K-03 with explicit opt-in the mock starts, and its report stays labelled mock / real GPU NOT_RUN', () => {
  const { backend } = createMockBackend('mock-webgl2');
  const before = backend.capabilities().value;
  assert.equal(backend.init(MOCK_CONFIG).ok, true);
  const after = backend.capabilities().value;
  for (const caps of [before, after]) {
    assert.equal(caps.evidence, Evidence.MOCK);
    assert.equal(caps.claimedEvidence, Evidence.MOCK);
    assert.equal(caps.realGpu.verified, false);
    assert.equal(caps.realGpu.status, 'NOT_RUN');
    assert.deepEqual({ ...caps.features }, { ...MOCK_PROFILES['mock-webgl2'] });
  }
  assert.deepEqual(before.features, after.features, 'a successful init does not upgrade any claim');
  assert.deepEqual(VERIFIED_REAL_DRIVERS, [], 'no driver is verified for real evidence in M0.1');
  assert.equal(Object.isFrozen(VERIFIED_REAL_DRIVERS), true);
});

test('K-04 unknown support is fail-closed: required-but-unknown features block init', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  const r = backend.init({ ...MOCK_CONFIG, requiredFeatures: ['float-targets'] });
  assert.equal(r.error.code, ErrorCode.CAPABILITY_UNKNOWN);
  assert.equal(r.error.reason, 'FEATURE_UNKNOWN:float-targets');
  assert.equal(control.stats().opens, 0);
  const unknown = createMockBackend('mock-unknown');
  const u = unknown.backend.init(MOCK_CONFIG);
  assert.equal(u.error.code, ErrorCode.CAPABILITY_UNKNOWN);
  assert.equal(u.error.reason, 'FEATURE_UNKNOWN:surface');
  assert.equal(unknown.control.stats().opens, 0);
  assert.equal(stateOf(unknown.backend), State.CREATED);
});

test('K-05 unsupported features are reported as unsupported, not unknown', () => {
  const { backend, control } = createMockBackend('mock-webgl2');
  const r = backend.init({ ...MOCK_CONFIG, requiredFeatures: ['webgpu'] });
  assert.equal(r.error.code, ErrorCode.CAPABILITY_UNSUPPORTED);
  assert.equal(r.error.reason, 'FEATURE_UNSUPPORTED:webgpu');
  assert.equal(control.stats().opens, 0);
  const gpu = createMockBackend('mock-webgpu');
  assert.equal(gpu.backend.init({ ...MOCK_CONFIG, requiredFeatures: ['webgpu', 'float-targets', 'instancing'] }).ok, true);
});

test('K-06 a driver that merely claims "real" evidence is not believed (no verified real driver exists in this lab)', () => {
  let opened = 0;
  const liar = stubDriver({
    kind: 'liar',
    baseFeatures: ['surface'],
    probe: () => ({ evidence: 'real', features: allFeatures(Support.SUPPORTED) }),
    open() { opened++; },
  });
  const backend = new RendererBackend(liar);
  const caps = backend.capabilities().value;
  assert.equal(caps.claimedEvidence, 'real');
  assert.equal(caps.evidence, Evidence.NONE);
  assert.equal(caps.evidenceNote, 'UNVERIFIED_REAL_EVIDENCE');
  for (const f of KNOWN_FEATURES) assert.equal(caps.features[f], Support.UNKNOWN);
  for (const acceptEvidence of [undefined, ['real'], ['real', 'mock', 'none']]) {
    const r = backend.init(acceptEvidence ? { ...CONFIG, acceptEvidence } : CONFIG);
    assert.equal(r.error.code, ErrorCode.CAPABILITY_UNKNOWN);
    assert.equal(r.error.reason, 'UNVERIFIED_REAL_EVIDENCE:surface');
  }
  assert.equal(opened, 0);
});

test('K-07 malformed, throwing or hostile probes all degrade to unknown and block init', () => {
  const probes = [
    () => { throw new Error('probe crashed'); },
    () => null,
    () => undefined,
    () => 42,
    () => 'webgl2',
    () => ({}),
    () => ({ evidence: 'mock' }),
    () => ({ evidence: 'mock', features: null }),
    () => ({ evidence: 'gpu', features: allFeatures(Support.SUPPORTED) }),
    () => ({ features: allFeatures(Support.SUPPORTED) }),
    () => ({ evidence: 'mock', features: allFeatures('yes') }),
    () => ({ evidence: 'mock', features: allFeatures(true) }),
    () => ({ evidence: 'mock', features: { get surface() { throw new Error('getter'); } } }),
    () => new Proxy({}, { get() { throw new Error('trap'); } }),
    () => ({ evidence: 'none', features: allFeatures(Support.SUPPORTED) }),
  ];
  for (const [i, probe] of probes.entries()) {
    let opened = 0;
    const backend = backendOf({ baseFeatures: ['surface'], probe, open() { opened++; } });
    let caps;
    assert.doesNotThrow(() => { caps = backend.capabilities(); }, `probe ${i}`);
    assert.equal(caps.ok, true);
    assert.equal(caps.value.features.surface, Support.UNKNOWN, `probe ${i}`);
    const r = backend.init({ ...CONFIG, acceptEvidence: ['real', 'mock', 'none'] });
    assert.equal(r.ok, false, `probe ${i}`);
    assert.equal(r.error.code, ErrorCode.CAPABILITY_UNKNOWN, `probe ${i}`);
    assert.equal(opened, 0);
    assert.equal(stateOf(backend), State.CREATED);
  }
});

test('K-07b detectCapabilities itself never throws, whatever it is handed', () => {
  const hostile = new Proxy({}, { get() { throw new Error('trap'); } });
  for (const driver of [null, undefined, 5, 'driver', {}, { probe: 1 }, { kind: { toString() { throw new Error('kind'); } }, probe: () => ({}) }, hostile]) {
    let report;
    assert.doesNotThrow(() => { report = detectCapabilities(driver); });
    assert.equal(report.features.surface, Support.UNKNOWN);
    assert.equal(decideCapabilities(report, ['surface'], ['real', 'mock', 'none']).ok, false);
  }
});

test('K-08 decideCapabilities truth table: only supported + accepted evidence passes', () => {
  const report = (status, evidence) => detectCapabilities(stubDriver({ kind: 'mock-webgl2', probe: () => ({ evidence, features: allFeatures(status) }) }));
  let passes = 0;
  for (const status of Object.values(Support)) {
    for (const evidence of Object.values(Evidence)) {
      for (const accept of [[], ['real'], ['mock'], ['none'], ['real', 'mock'], ['real', 'mock', 'none']]) {
        const d = decideCapabilities(report(status, evidence), ['surface'], accept);
        const shouldPass = status === Support.SUPPORTED && evidence === Evidence.MOCK && accept.includes('mock');
        assert.equal(d.ok, shouldPass, `${status}/${evidence}/${accept}`);
        if (shouldPass) passes++;
        else if (status === Support.UNSUPPORTED) assert.equal(d.code, ErrorCode.CAPABILITY_UNSUPPORTED);
        else assert.equal(d.code, ErrorCode.CAPABILITY_UNKNOWN);
      }
    }
  }
  assert.equal(passes, 3, 'in this lab only mock evidence that the host accepted can pass');
  assert.equal(decideCapabilities(report(Support.UNKNOWN, Evidence.MOCK), [], []).ok, true, 'nothing required, nothing to prove');
});

function countingHost() {
  const made = { gpu: 0, gl: 0, none: 0 };
  const controls = {};
  const host = new RenderHost({
    gpu: () => { made.gpu++; const m = createMockBackend('mock-unknown'); controls.gpu = m.control; return m.backend; },
    gl: () => { made.gl++; const m = createMockBackend('mock-webgl2'); controls.gl = m.control; return m.backend; },
    none: () => { made.none++; return createNullRenderer(); },
  });
  return { host, made, controls };
}

test('K-09 the host never falls back on its own: a failed selection leaves no renderer and touches no other backend', () => {
  const { host, made, controls } = countingHost();
  const r = host.select('gpu', MOCK_CONFIG);
  assert.equal(r.error.code, ErrorCode.CAPABILITY_UNKNOWN);
  assert.deepEqual(made, { gpu: 1, gl: 0, none: 0 }, 'no other factory was even invoked');
  assert.equal(controls.gpu.stats().opens, 0);
  const s = host.status();
  assert.equal(s.backend, null);
  assert.equal(s.submitting, false);
  const p = host.present(frameOf());
  assert.equal(p.error.code, ErrorCode.BAD_STATE);
  assert.equal(p.error.reason, 'NO_BACKEND');
  assert.deepEqual(made, { gpu: 1, gl: 0, none: 0 }, 'presenting does not trigger a fallback either');
  assert.equal(host.select('gl', MOCK_CONFIG).ok, true, 'a different backend needs a new explicit select()');
  assert.equal(host.status().backend, 'gl');
  assert.equal(host.present(frameOf()).ok, true);
  assert.deepEqual(made, { gpu: 1, gl: 1, none: 0 });
});

test('K-10 the host does not switch backends while one is active, and rejects unknown names and bad factories', () => {
  const { host, made } = countingHost();
  assert.equal(host.select('none', CONFIG).ok, true);
  const second = host.select('gl', MOCK_CONFIG);
  assert.equal(second.error.code, ErrorCode.BAD_STATE);
  assert.equal(second.error.reason, 'BACKEND_ACTIVE');
  assert.equal(host.status().backend, 'none');
  assert.equal(made.gl, 0);
  assert.equal(host.shutdown().ok, true);
  assert.equal(host.shutdown().value.alreadyDisposed, true);
  assert.equal(host.select('webgl9', CONFIG).error.reason, 'UNKNOWN_BACKEND');
  assert.equal(host.select(undefined, CONFIG).error.reason, 'UNKNOWN_BACKEND');
  const bad = new RenderHost({ broken: () => ({}), throws: () => { throw new Error('factory crashed'); } });
  assert.equal(bad.select('broken', CONFIG).error.reason, 'FACTORY_RESULT');
  const t = bad.select('throws', CONFIG);
  assert.equal(t.error.code, ErrorCode.INTERNAL);
  assert.equal(bad.status().backend, null);
  assert.equal(bad.status().errors.length, 2);
  assert.throws(() => new RenderHost(null), TypeError);
  assert.throws(() => new RenderHost({ x: 1 }), TypeError);
});

test('K-11 capability detection is side-effect free: probing never opens the device or allocates', () => {
  const { driver, control } = createMockDevice('mock-webgpu');
  const backend = new RendererBackend(driver);
  for (let i = 0; i < 50; i++) {
    backend.capabilities();
    detectCapabilities(driver);
  }
  // M0.1B: the mock also reports peakBytes and failedFrees
  assert.deepEqual({ ...control.stats() }, { open: false, lost: false, liveCount: 0, liveBytes: 0, peakBytes: 0, failedFrees: 0, totalAllocs: 0, totalFrees: 0, unknownFrees: 0, opens: 0, closes: 0, draws: 0 });
  assert.equal(stateOf(backend), State.CREATED);
});
