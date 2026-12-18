// M0.2A-S — Node reference replay (pure JS sim, no browser, no renderer).
// Replays a recorded per-tick input list through the JS sim with the baseline's rng stream
// (Rng(SEED + '::bark'), the sim-loader JS path) and the baseline's bark rng consumption
// (supuli-loop.stepTick). Returns per-tick hashes, the bark sequence and an rng tail.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Rng } from '../../../../src/core/rng.js';
import { stateHash } from '../../../../src/core/state-hash.js';
import { createInitialState, step } from '../../../../src/core/sim.js';
import { worldToSim } from '../../../../src/core/worldforge.js';
import { stepTick, createLoopMemory } from '../src/supuli-loop.mjs';

export const SEED = 'supuli-m1';

export function loadWorld() {
  const path = fileURLToPath(new URL('../../../../games/supuli/world.json', import.meta.url));
  return worldToSim(JSON.parse(readFileSync(path, 'utf8')));
}

export function createJsSim(world, seed = SEED) {
  let state = createInitialState(seed, world);
  const rng = new Rng(seed + '::bark');
  return {
    get state() { return state; },
    step(input) { state = step(state, input, rng, world); return state; },
    pick(arr) { return arr[Math.floor(rng.next() * arr.length)]; },
    hash() { return stateHash(state); },
    rngNext() { return rng.next(); },
  };
}

/** @param {{tick:number,input:object}[]} tickInputs consecutive ticks starting at 1 */
export function replay(tickInputs, { world = loadWorld(), rngTail = 16 } = {}) {
  const sim = createJsSim(world);
  let state = sim.state;
  const memory = createLoopMemory(state);
  const hashes = new Map([[0, sim.hash()]]);
  const barks = [];
  for (const { tick, input } of tickInputs) {
    const r = stepTick(sim, state, input, memory);
    state = r.state;
    if (state.tick !== tick) throw new Error(`replay tick mismatch: expected ${tick}, got ${state.tick}`);
    hashes.set(tick, sim.hash());
    for (const fx of r.effects) if (fx.type === 'bark') barks.push({ tick, text: fx.value });
  }
  const tail = Array.from({ length: rngTail }, () => sim.rngNext());
  return { hashes, barks, tail, finalTick: state.tick, finalHash: sim.hash() };
}
