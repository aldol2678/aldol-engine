// SELF-TEST (same author as the implementation). Not independent verification.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RendererBackend, createNullRenderer, createMockBackend, State, STATE_TABLE, ErrorCode, isErrorCode,
  CONTRACT_VERSION, frameChecksum, createRenderFrame,
} from '../../src/index.mjs';
import { CONFIG, MOCK_CONFIG, frameOf, backendOf, stubDriver, assertDeepFrozenData, isResult, baselineInput } from '../fixtures/helpers.mjs';

const METHODS = ['init', 'capabilities', 'resize', 'render', 'inspect', 'dispose'];
const stateOf = (b) => b.inspect().value.state;

const KINDS = [
  { name: 'null', canLose: false, make: () => ({ backend: createNullRenderer(), config: CONFIG }) },
  ...['mock-webgl2', 'mock-webgpu'].map((profile) => ({
    name: profile,
    canLose: true,
    make: () => {
      const { backend, control } = createMockBackend(profile);
      return { backend, config: MOCK_CONFIG, lose: () => control.loseDevice(), restore: () => control.restoreDevice() };
    },
  })),
];

test('C-01 the contract surface is exactly init/capabilities/resize/render/inspect/dispose', () => {
  const names = Object.getOwnPropertyNames(RendererBackend.prototype).filter((n) => n !== 'constructor').sort();
  assert.deepEqual(names, [...METHODS].sort());
  assert.deepEqual(Object.keys(createNullRenderer()), [], 'no public instance fields');
  assert.equal(CONTRACT_VERSION, '0.1.2-lab'); // M0.1B: was 0.1.0-lab; M0.1D: was 0.1.1-lab
});

test('C-01b STATE_TABLE equals the matrix written out in this test (the oracle is not the implementation)', () => {
  const E = ErrorCode;
  assert.deepEqual(JSON.parse(JSON.stringify(STATE_TABLE)), {
    created: { init: 'run', capabilities: 'run', resize: E.BAD_STATE, render: E.BAD_STATE, inspect: 'run', dispose: 'run' },
    ready: { init: E.BAD_STATE, capabilities: 'run', resize: 'run', render: 'run', inspect: 'run', dispose: 'run' },
    lost: { init: 'run', capabilities: 'run', resize: E.DEVICE_LOST, render: E.DEVICE_LOST, inspect: 'run', dispose: 'run' },
    disposed: { init: E.DISPOSED, capabilities: E.DISPOSED, resize: E.DISPOSED, render: E.DISPOSED, inspect: 'run', dispose: 'run' },
  });
  assert.deepEqual({ ...State }, { CREATED: 'created', READY: 'ready', LOST: 'lost', DISPOSED: 'disposed' });
  assert.deepEqual(Object.values(ErrorCode).sort(), ['E_ALLOC_FAILED', 'E_BAD_CONFIG', 'E_BAD_FRAME', 'E_BAD_RESIZE', 'E_BAD_STATE', 'E_BUDGET_EXCEEDED',
    'E_CAPABILITY_UNKNOWN', 'E_CAPABILITY_UNSUPPORTED', 'E_DEVICE_LOST', 'E_DISPOSED', 'E_DOUBLE_FREE', 'E_FRAME_NOT_SNAPSHOT', 'E_GENERATION_MISMATCH',
    'E_INTERNAL', 'E_OWNERSHIP_UNKNOWN', 'E_RECOVERY_DENIED', 'E_REENTRANT', 'E_RELEASE_FAILED', 'E_RESIZE_STORM', 'E_STALE_HANDLE']); // M0.1B: E_RELEASE_FAILED added; M0.1D: E_OWNERSHIP_UNKNOWN added
});

for (const kind of KINDS) {
  test(`C-02 [${kind.name}] lifecycle created -> ready -> disposed with observable state`, () => {
    const { backend, config } = kind.make();
    assert.equal(stateOf(backend), State.CREATED);
    const init = backend.init(config);
    assert.equal(init.ok, true);
    assert.equal(init.value.state, State.READY);
    assert.equal(init.value.generation, 1);
    assert.equal(init.value.recovered, false);
    assert.equal(stateOf(backend), State.READY);
    const frame = frameOf();
    const r = backend.render(frame);
    assert.equal(r.ok, true);
    assert.equal(r.value.tick, 42);
    assert.equal(r.value.worldId, 'synthetic-world');
    assert.equal(r.value.frameChecksum, frameChecksum(frame));
    const rs = backend.resize(800, 600, 2);
    assert.equal(rs.ok, true);
    assert.deepEqual({ ...rs.value.surface }, { width: 800, height: 600, dpr: 2, pixelWidth: 1600, pixelHeight: 1200 });
    const view = backend.inspect().value;
    assert.equal(view.counters.framesRendered, 1);
    assert.equal(view.counters.resizesApplied, 1);
    assert.equal(view.lastFrame.tick, 42);
    const d = backend.dispose();
    assert.equal(d.ok, true);
    assert.equal(d.value.alreadyDisposed, false);
    assert.equal(d.value.leakedByDriver, 0);
    assert.equal(stateOf(backend), State.DISPOSED);
  });

  test(`C-03 [${kind.name}] state x method matrix follows STATE_TABLE and rejected calls change nothing`, () => {
    const reach = {
      created: (k) => k,
      ready: (k) => (assert.equal(k.backend.init(k.config).ok, true), k),
      lost: (k) => {
        assert.equal(k.backend.init(k.config).ok, true);
        k.lose();
        return k;
      },
      disposed: (k) => (k.backend.init(k.config), k.backend.dispose(), k),
    };
    const args = (method, k) => ({
      init: [k.config], capabilities: [], resize: [320, 200, 1], render: [frameOf()], inspect: [], dispose: [],
    })[method];
    let checked = 0;
    for (const state of Object.keys(STATE_TABLE)) {
      if (state === 'lost' && !kind.canLose) continue; // the null backend has no device to lose
      for (const method of METHODS) {
        const k = reach[state](kind.make());
        assert.equal(stateOf(k.backend), state);
        const before = k.backend.inspect().value;
        const expected = STATE_TABLE[state][method];
        const result = k.backend[method](...args(method, k));
        assert.equal(isResult(result), true, `${state}.${method} returns a Result`);
        if (expected === 'run') {
          if (state === 'lost' && method === 'init') {
            // runs, but a plain config is not a recovery request
            assert.equal(result.error.code, ErrorCode.RECOVERY_DENIED);
            assert.equal(stateOf(k.backend), 'lost');
          } else {
            assert.equal(result.ok, true, `${state}.${method} should run`);
          }
        } else {
          assert.equal(result.ok, false);
          assert.equal(result.error.code, expected, `${state}.${method}`);
          const after = k.backend.inspect().value;
          assert.equal(after.state, state, 'a rejected call does not change state');
          assert.deepEqual(after.resources, before.resources, 'a rejected call does not touch resources');
          assert.deepEqual(after.surface, before.surface);
        }
        checked++;
      }
    }
    assert.equal(checked, kind.canLose ? 24 : 18);
  });

  test(`C-04 [${kind.name}] dispose is idempotent and later calls report E_DISPOSED`, () => {
    const { backend, config } = kind.make();
    backend.init(config);
    backend.render(frameOf());
    const first = backend.dispose();
    // M0.1B: the report also says what the device did not confirm, and every later call repeats it.
    assert.deepEqual({ ...first.value }, { alreadyDisposed: false, leakedByDriver: 0, leakedBytes: 0, closeError: null, unreleasedCount: 0, unreleasedBytes: 0, releaseRetries: 0 });
    for (let i = 0; i < 3; i++) {
      const again = backend.dispose();
      assert.equal(again.ok, true);
      assert.deepEqual({ ...again.value }, { ...first.value, alreadyDisposed: true });
    }
    const snapshot = JSON.stringify(backend.inspect().value.resources);
    for (let i = 0; i < 3; i++) {
      assert.equal(backend.init(config).error.code, ErrorCode.DISPOSED);
      assert.equal(backend.capabilities().error.code, ErrorCode.DISPOSED);
      assert.equal(backend.resize(10, 10, 1).error.code, ErrorCode.DISPOSED);
      assert.equal(backend.render(frameOf()).error.code, ErrorCode.DISPOSED);
    }
    const view = backend.inspect().value;
    assert.equal(view.state, State.DISPOSED);
    assert.equal(view.resources.liveCount, 0);
    assert.equal(view.resources.liveBytes, 0);
    assert.equal(JSON.stringify(view.resources), snapshot, 'calls after dispose allocate nothing');
    assert.equal(view.surface, null);
  });

  test(`C-05 [${kind.name}] dispose succeeds from every state`, () => {
    for (const state of ['created', 'ready', 'lost']) {
      if (state === 'lost' && !kind.canLose) continue;
      const k = kind.make();
      if (state !== 'created') k.backend.init(k.config);
      if (state === 'lost') k.lose();
      const d = k.backend.dispose();
      assert.equal(d.ok, true);
      assert.equal(stateOf(k.backend), State.DISPOSED);
      assert.equal(k.backend.inspect().value.resources?.liveCount ?? 0, 0);
    }
  });

  test(`C-06 [${kind.name}] every Result is deep-frozen plain data with a known error code`, () => {
    const { backend, config } = kind.make();
    const results = [
      backend.inspect(), backend.capabilities(), backend.render(frameOf()), backend.resize(1, 1, 1), backend.init(null),
      backend.init(config), backend.init(config), backend.capabilities(), backend.inspect(), backend.render(frameOf()),
      backend.render({}), backend.resize(0, 0, 0), backend.resize(100, 100, 1), backend.dispose(), backend.dispose(),
      backend.render(frameOf()), backend.inspect(),
    ];
    for (const r of results) {
      assert.equal(isResult(r), true);
      assertDeepFrozenData(r);
      if (!r.ok) assert.equal(isErrorCode(r.error.code), true, r.error.code);
    }
  });

  test(`C-07 [${kind.name}] garbage arguments never throw and never start or corrupt the backend`, () => {
    const hostile = new Proxy({}, { get() { throw new Error('trap'); }, ownKeys() { throw new Error('trap'); }, getPrototypeOf() { throw new Error('trap'); } });
    const garbage = [undefined, null, 0, -1, NaN, Infinity, 'x', '', true, Symbol('s'), 10n, [], [1], {}, { width: 1 }, () => {}, new Date(0), new Map(), hostile, Object.create(null)];
    for (const state of ['created', 'ready', 'disposed']) {
      const { backend, config } = kind.make();
      if (state !== 'created') backend.init(config);
      if (state === 'disposed') backend.dispose();
      for (const g of garbage) {
        for (const call of [() => backend.init(g), () => backend.render(g), () => backend.resize(g, g, g), () => backend.resize(10, g, 1), () => backend.resize(10, 10, g)]) {
          let r;
          assert.doesNotThrow(() => { r = call(); });
          assert.equal(isResult(r), true);
          assert.equal(r.ok, false);
        }
      }
      assert.equal(stateOf(backend), state, 'garbage does not move the state machine');
    }
  });

  test(`C-08 [${kind.name}] a second init is refused and the running backend is untouched`, () => {
    const { backend, config } = kind.make();
    backend.init(config);
    const before = backend.inspect().value;
    const again = backend.init({ ...config, width: 1, height: 1 });
    assert.equal(again.error.code, ErrorCode.BAD_STATE);
    assert.equal(again.error.reason, 'ALREADY_INITIALIZED');
    const after = backend.inspect().value;
    assert.deepEqual(after.surface, before.surface);
    assert.deepEqual(after.resources, before.resources);
    assert.equal(after.generation, 1);
  });

  test(`C-09 [${kind.name}] malformed configs are rejected with E_BAD_CONFIG and init can still succeed afterwards`, () => {
    const { backend, config } = kind.make();
    class Cfg { constructor() { Object.assign(this, config); } }
    const bad = [
      [undefined, 'CONFIG_TYPE'], [null, 'CONFIG_TYPE'], [7, 'CONFIG_TYPE'], ['cfg', 'CONFIG_TYPE'], [[], 'CONFIG_TYPE'],
      [new Cfg(), 'CONFIG_NOT_PLAIN'],
      [{ ...config, extra: 1 }, 'CONFIG_UNKNOWN_KEY'],
      [{ ...config, [Symbol('k')]: 1 }, 'CONFIG_UNKNOWN_KEY'],
      [Object.defineProperty({ height: 1, dpr: 1 }, 'width', { get: () => 1, enumerable: true }), 'CONFIG_ACCESSOR'],
      [{ height: 10, dpr: 1 }, 'SURFACE_WIDTH_TYPE'],
      [{ ...config, height: Infinity }, 'SURFACE_HEIGHT_NONFINITE'],
      [{ ...config, dpr: '1' }, 'SURFACE_DPR_TYPE'],
      [{ ...config, width: 0 }, 'SURFACE_WIDTH_RANGE'],
      [{ ...config, width: 1.5 }, 'SURFACE_WIDTH_NOT_INTEGER'],
      [{ ...config, height: 16385 }, 'SURFACE_HEIGHT_RANGE'],
      [{ ...config, dpr: NaN }, 'SURFACE_DPR_NONFINITE'],
      [{ ...config, dpr: 0 }, 'SURFACE_DPR_RANGE'],
      [{ ...config, acceptEvidence: 'mock' }, 'ACCEPT_EVIDENCE_TYPE'],
      [{ ...config, acceptEvidence: ['gpu'] }, 'ACCEPT_EVIDENCE_VALUE'],
      [{ ...config, requiredFeatures: ['raytracing'] }, 'REQUIRED_FEATURES_VALUE'],
      [{ ...config, requiredFeatures: {} }, 'REQUIRED_FEATURES_TYPE'],
      [{ ...config, budget: [] }, 'BUDGET_TYPE'],
      [{ ...config, budget: { maxBytes: 0 } }, 'BUDGET_MAX_BYTES'],
      [{ ...config, budget: { maxBytes: 2 ** 31 } }, 'BUDGET_MAX_BYTES'],
      [{ ...config, budget: { maxResources: 1.5 } }, 'BUDGET_MAX_RESOURCES'],
      [{ ...config, budget: { maxEntities: 4097 } }, 'BUDGET_MAX_ENTITIES'],
      [{ ...config, budget: { maxEvents: -1 } }, 'BUDGET_MAX_EVENTS'],
      [{ ...config, budget: { maxTextures: 1 } }, 'BUDGET_UNKNOWN_KEY'],
      [{ ...config, maxResizesPerFrame: 0 }, 'MAX_RESIZES_PER_FRAME'],
      [{ ...config, recovery: { explicit: true, lostGeneration: 0 } }, 'RECOVERY_WITHOUT_LOSS'],
    ];
    for (const [cfg, reason] of bad) {
      const r = backend.init(cfg);
      assert.equal(r.ok, false);
      assert.equal(r.error.code, ErrorCode.BAD_CONFIG, reason);
      assert.equal(r.error.reason, reason);
      assert.equal(stateOf(backend), State.CREATED);
      assert.equal(backend.inspect().value.resources, null, 'nothing allocated for a rejected config');
    }
    assert.equal(backend.init(config).ok, true);
  });

  test(`C-10 [${kind.name}] identical frames give identical receipts; the receipt only echoes the input tick`, () => {
    const a = kind.make();
    const b = kind.make();
    a.backend.init(a.config);
    b.backend.init(b.config);
    const f1 = frameOf();
    const f2 = frameOf(baselineInput());
    const ra = a.backend.render(f1);
    const rb = b.backend.render(f2);
    assert.deepEqual(ra, rb);
    assert.deepEqual(a.backend.render(f1), ra, 'rendering the same snapshot twice is allowed and stable');
    const older = createRenderFrame({ ...baselineInput(), tick: 3 }).value;
    assert.equal(a.backend.render(older).value.tick, 3, 'a lower tick is accepted: the renderer keeps no clock');
    assert.equal(a.backend.inspect().value.counters.framesRendered, 3);
  });
}

test('C-11 re-entrant contract calls from inside a driver are refused with E_REENTRANT', () => {
  const inner = [];
  let backend;
  backend = backendOf({
    draw(_ctx, frame) {
      inner.push(backend.render(frame), backend.dispose(), backend.inspect(), backend.resize(5, 5, 1), backend.init(CONFIG), backend.capabilities());
      return {};
    },
  });
  backend.init(CONFIG);
  const outer = backend.render(frameOf());
  assert.equal(outer.ok, true);
  assert.equal(inner.length, 6);
  for (const r of inner) assert.equal(r.error.code, ErrorCode.REENTRANT);
  assert.equal(stateOf(backend), State.READY, 'the re-entrant dispose did not take effect');
  assert.equal(backend.dispose().value.alreadyDisposed, false);
});

test('C-12 malformed drivers are rejected at construction time', () => {
  const bad = [null, undefined, 5, 'driver', {}, stubDriver({ kind: 'Has Space' }), stubDriver({ kind: 5 }), stubDriver({ baseFeatures: ['raytracing'] }),
    stubDriver({ baseFeatures: 'surface' }), stubDriver({ draw: null }), stubDriver({ probe: 1 }), stubDriver({ open: undefined }), stubDriver({ close: 'x' }), stubDriver({ resize: {} })];
  for (const d of bad) assert.throws(() => new RendererBackend(d), TypeError);
  assert.doesNotThrow(() => new RendererBackend(stubDriver()));
});

test('C-13 driver return values are reduced to a small frozen record of primitives', () => {
  const secret = { leak: true };
  const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, i]));
  const b1 = backendOf({ draw: () => ({ n: 1, s: 'ok', obj: secret, fn() {}, nan: NaN, inf: Infinity, long: 'x'.repeat(65), nul: null }) });
  b1.init(CONFIG);
  assert.deepEqual({ ...b1.render(frameOf()).value.stats }, { n: 1, s: 'ok' });
  const b2 = backendOf({ draw: () => many });
  b2.init(CONFIG);
  assert.equal(Object.keys(b2.render(frameOf()).value.stats).length, 16);
  for (const ret of [undefined, null, 5, 'str', [1, 2]]) {
    const b = backendOf({ draw: () => ret });
    b.init(CONFIG);
    const r = b.render(frameOf());
    assert.equal(r.ok, true);
    assertDeepFrozenData(r);
  }
});
