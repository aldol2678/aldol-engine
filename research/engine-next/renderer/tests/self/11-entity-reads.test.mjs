// render-cost G-RC01: an entity is asked for its keys exactly once. A Proxy that shows an extra key to one
// question and hides it from the next must be refused, whichever question sees it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRenderFrame } from '../../src/index.mjs';

const entity = () => ({ id: 1, kind: 'a', x: 0, y: 0, z: 0, yaw: 0, scale: 1 });
const frame = (e) => ({ version: 1, tick: 1, worldId: 'w', entities: [e], events: [] });
/** ownKeys answers with `extra` added on the calls listed in `on` (1-based), plainly otherwise. */
function shifty(target, extra, on) {
  const seen = { calls: 0 };
  const proxy = new Proxy(target, { ownKeys(t) { seen.calls++; return on.includes(seen.calls) ? [...Reflect.ownKeys(t), extra] : Reflect.ownKeys(t); } });
  return { proxy, seen };
}

test('F-RC01 an extra key shown only to the first ownKeys call is refused', () => {
  for (const extra of [Symbol('extra'), 'extra']) {
    const { proxy, seen } = shifty(entity(), extra, [1]);
    const r = createRenderFrame(frame(proxy));
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'E_BAD_FRAME');
    assert.equal(r.error.reason, 'F_UNKNOWN_KEY');
    assert.equal(r.error.message, 'F_UNKNOWN_KEY at frame.entities[0]: unexpected extra keys');
    assert.equal(seen.calls, 1);
  }
});

test('F-RC02 a symbol or an unknown name in place of a known key is refused at the key check', () => {
  for (const extra of [Symbol('extra'), 'extra']) {
    const e = entity();
    delete e.yaw;
    const { proxy, seen } = shifty(e, extra, [1]);
    const r = createRenderFrame(frame(proxy));
    assert.equal(r.error?.message, 'F_UNKNOWN_KEY at frame.entities[0]: unexpected key');
    assert.equal(seen.calls, 1);
  }
});

test('F-RC03 the key list is read once also for an accepted entity', () => {
  const { proxy, seen } = shifty(entity(), 'late', [2, 3]);
  assert.equal(createRenderFrame(frame(proxy)).ok, true);
  assert.equal(seen.calls, 1);
});
