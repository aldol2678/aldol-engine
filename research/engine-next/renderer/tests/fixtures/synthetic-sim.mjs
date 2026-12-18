// SYNTHETIC FIXTURE — not the ALDOL engine and not derived from it. A tiny deterministic
// fixed-tick simulation that owns its own state, RNG and tick, used to prove that attaching a
// renderer does not change simulation results. Integer state only; floats appear only in the
// exported render snapshot and only through exact dyadic divisions.

import { createHash } from 'node:crypto';

const KINDS = ['unit', 'tree', 'rock', 'crate', 'npc'];
const BOUND = 4096;

export class SyntheticSim {
  constructor({ seed, entities = 32, cap = 64, worldId = 'synthetic-world' }) {
    if (!Number.isInteger(seed) || seed < 1 || seed > 0xffffffff) throw new RangeError('seed must be a uint32 >= 1');
    this.cap = cap;
    this.state = { worldId, tick: 0, rng: seed >>> 0, rngCalls: 0, nextId: 1, eventSeq: 0, entities: [], events: [] };
    for (let i = 0; i < entities; i++) this.#spawn();
  }

  #rand() {
    const s = this.state;
    let x = s.rng;
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    s.rng = x;
    s.rngCalls++;
    return x;
  }

  #spawn() {
    const s = this.state;
    s.entities.push({
      id: s.nextId++,
      kind: KINDS[this.#rand() % KINDS.length],
      x: (this.#rand() % (2 * BOUND)) - BOUND,
      y: this.#rand() % 64,
      z: (this.#rand() % (2 * BOUND)) - BOUND,
      vx: (this.#rand() % 9) - 4,
      vz: (this.#rand() % 9) - 4,
      heading: this.#rand() % 256,
      scale: 8 + (this.#rand() % 24),
    });
  }

  /** Advances exactly one tick. `input` is -1, 0 or 1. */
  step(input) {
    if (input !== -1 && input !== 0 && input !== 1) throw new RangeError('input must be -1, 0 or 1');
    const s = this.state;
    s.tick++;
    s.events = [];
    for (const e of s.entities) {
      if ((s.tick + e.id) % 16 === 0) e.vz = (this.#rand() % 9) - 4;
      e.vx = Math.max(-8, Math.min(8, e.vx + input));
      e.x += e.vx;
      e.z += e.vz;
      if (e.x > BOUND || e.x < -BOUND) { e.vx = -e.vx; e.x += 2 * e.vx; }
      if (e.z > BOUND || e.z < -BOUND) { e.vz = -e.vz; e.z += 2 * e.vz; }
      e.heading = (e.heading + 1) % 256;
    }
    if (s.tick % 11 === 0 && s.entities.length > 0) {
      const gone = s.entities.splice(this.#rand() % s.entities.length, 1)[0];
      s.events.push({ seq: s.eventSeq++, type: 'despawn', entityId: 0, x: gone.x, y: gone.y, z: gone.z, seed: this.#rand() });
    }
    if (s.tick % 7 === 0 && s.entities.length < this.cap) this.#spawn();
    if (s.tick % 5 === 0 && s.entities.length > 0) {
      const src = s.entities[this.#rand() % s.entities.length];
      s.events.push({ seq: s.eventSeq++, type: 'spark', entityId: src.id, x: src.x, y: src.y, z: src.z, seed: this.#rand() });
    }
  }

  /** SHA-256 over the complete authoritative state (entities, RNG word, RNG call count, tick). */
  stateHash() {
    return createHash('sha256').update(JSON.stringify(this.state)).digest('hex');
  }

  /** Fresh plain-object render input for createRenderFrame(). Shares nothing with the sim state. */
  frameInput() {
    const s = this.state;
    return {
      version: 1,
      tick: s.tick,
      worldId: s.worldId,
      entities: s.entities.map((e) => ({ id: e.id, kind: e.kind, x: e.x / 16, y: e.y / 16, z: e.z / 16, yaw: e.heading / 64, scale: e.scale / 16 })),
      events: s.events.map((e) => ({ seq: e.seq, type: e.type, entityId: e.entityId, x: e.x / 16, y: e.y / 16, z: e.z / 16, seed: e.seed })),
    };
  }
}

/** Deterministic input track: -1, 0, 1 pattern derived from the tick only. */
export const inputAt = (tick) => ((tick * 7 + 3) % 3) - 1;

/**
 * Runs `ticks` ticks. `afterStep(sim, tick)` is where a renderer may be attached.
 * Returns the per-tick state hashes.
 */
export function runSim({ seed, ticks, entities = 32, afterStep = null, inputs = inputAt }) {
  const sim = new SyntheticSim({ seed, entities });
  const hashes = [];
  for (let t = 1; t <= ticks; t++) {
    sim.step(inputs(t));
    if (afterStep !== null) afterStep(sim, t);
    hashes.push(sim.stateHash());
  }
  return { hashes, final: sim.stateHash(), sim };
}
