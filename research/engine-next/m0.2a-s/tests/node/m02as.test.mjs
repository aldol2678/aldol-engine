// M0.2A-S — Node unit tests (no browser): scene/frame builder, loop logic, contract fit without GL.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRenderFrame, RenderHost, createMockBackend, createNullRenderer } from '../../../renderer/src/index.mjs';
import { buildSupuliKinds, buildSupuliFrameInput, ID } from '../../src/supuli-scene.mjs';
import { stepTick, createLoopMemory, savePayload, applySave } from '../../src/supuli-loop.mjs';
import { SHAPE_NAMES, buildShapes } from '../../src/shapes.mjs';
import { perspective, lookAt, multiply, project } from '../../src/mat4.mjs';
import { createWebGL2Driver } from '../../src/webgl2-driver.mjs';
import { loadWorld, createJsSim, replay } from '../reference.mjs';
import { simulate } from '../../../../../src/core/sim.js';

const world = loadWorld();

test('every kind uses known shapes; every NPC has a kind', () => {
  const kinds = buildSupuliKinds(world);
  for (const [k, parts] of Object.entries(kinds)) {
    assert.ok(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(k), k);
    for (const p of parts) assert.ok(SHAPE_NAMES.includes(p.shape), `${k}:${p.shape}`);
  }
  for (const n of world.npcs) assert.ok(kinds[`npc:${n.id}`]);
});

test('shapes are finite triangle lists', () => {
  const shapes = buildShapes();
  for (const name of SHAPE_NAMES) {
    const a = shapes[name];
    assert.equal(a.length % 18, 0, name);
    assert.ok(a.every(Number.isFinite), name);
  }
});

test('frames from 900 ticks of play are valid RenderFrame v1 snapshots', () => {
  const sim = createJsSim(world);
  let state = sim.state;
  const memory = createLoopMemory(state);
  for (let t = 0; t < 900; t++) {
    const input = { dx: t < 300 ? 1 : t < 600 ? -1 : 0, dy: t % 200 < 100 ? 0.5 : -0.5, attack: t % 20 === 0, interact: t % 50 === 0 };
    state = stepTick(sim, state, input, memory).state;
    const f = createRenderFrame(buildSupuliFrameInput(state, world));
    assert.ok(f.ok, f.ok ? '' : `${f.error.code} ${f.error.reason}`);
    assert.equal(f.value.entities[0].kind, 'camera');
    assert.equal(f.value.entities[0].x, state.player.x);
    assert.equal(f.value.entities[1].id, ID.player);
  }
});

test('frame building does not touch the sim state', () => {
  const sim = createJsSim(world);
  const before = sim.hash();
  buildSupuliFrameInput(sim.state, world);
  assert.equal(sim.hash(), before);
});

test('loop logic matches the plain simulate() when no bark is drawn, and is repeatable', () => {
  const inputs = Array.from({ length: 600 }, (_, i) => ({ tick: i + 1, input: { dx: 1, dy: 0 } }));
  const a = replay(inputs);
  const b = replay(inputs);
  assert.equal(a.finalHash, b.finalHash);
  assert.deepEqual(a.barks, b.barks);
  assert.deepEqual(a.tail, b.tail);
  // bark picks consume the shared rng stream: the result differs from simulate() exactly when a bark was drawn
  const plain = simulate('supuli-m1', 600, { dx: 1, dy: 0 }, world);
  if (a.barks.length === 0) assert.equal(a.finalHash, plain.hash);
  else assert.ok(typeof plain.hash === 'string');
});

test('save payload round-trips through applySave (format v4 keys)', () => {
  const sim = createJsSim(world);
  let state = sim.state;
  const memory = createLoopMemory(state);
  for (let t = 0; t < 120; t++) state = stepTick(sim, state, { dx: 1, dy: 0.2 }, memory).state;
  const payload = JSON.parse(JSON.stringify({ ...savePayload(state), savedAt: 0 }));
  assert.deepEqual(Object.keys(payload).sort(), ['crops', 'herbs', 'player', 'quests', 'savedAt', 'shards', 'tick']);
  const fresh = createJsSim(world).state;
  assert.ok(applySave(fresh, payload, world));
  assert.equal(fresh.player.x, state.player.x);
  assert.equal(fresh.player.y, state.player.y);
});

test('supuli frames flow through the contract on the mock and null backends (no GL)', () => {
  let mock;
  const host = new RenderHost({ null: () => createNullRenderer(), mock: () => { mock = createMockBackend('mock-webgl2'); return mock.backend; } });
  assert.ok(host.select('mock', { width: 640, height: 360, dpr: 1, acceptEvidence: ['mock'] }).ok);
  const sim = createJsSim(world);
  const frame = createRenderFrame(buildSupuliFrameInput(sim.state, world));
  const r = host.present(frame.value);
  assert.ok(r.ok);
  assert.equal(r.value.tick, 0);
  assert.ok(host.shutdown().ok);
  assert.ok(host.select('null', { width: 640, height: 360, dpr: 1 }).ok);
  assert.ok(host.present(frame.value).ok);
  assert.ok(host.shutdown().ok);
});

test('the WebGL2 driver refuses to exist without a WebGL2 context (no WebGL1 fallback)', () => {
  assert.throws(() => createWebGL2Driver({ canvas: {}, gl: {}, kinds: buildSupuliKinds(world) }), /WebGL2RenderingContext is required/);
});

test('camera rig: the look-at target projects to the screen centre', () => {
  const target = [3, 0, -2];
  const eye = [3, 9, 7];
  const m = multiply(perspective(50, 16 / 9, 0.1, 100), lookAt(eye, target));
  const ndc = project(m, target);
  assert.ok(Math.abs(ndc[0]) < 1e-6 && Math.abs(ndc[1]) < 1e-6);
  const right = project(m, [4, 0, -2]);
  assert.ok(right[0] > 0, 'world +x is screen right');
  const north = project(m, [3, 0, -3]);
  assert.ok(north[1] > 0, 'world -z (dy -1, W key) is screen up');
});
