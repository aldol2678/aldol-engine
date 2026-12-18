// ALDOL ENGINE NEXT M0.1B — minimal example (Gate A lab). Run: node examples/minimal.mjs
// Shows the one-way flow: simulation-owned data -> immutable snapshot -> replaceable backend.
import { RenderHost, createNullRenderer, createMockBackend, createRenderFrame, encodeFrame, RECOVERY_CONFIRMATION } from '../src/index.mjs';

const show = (label, result) => console.log(label.padEnd(34), result.ok ? `ok ${JSON.stringify(result.value)}` : `${result.error.code} (${result.error.reason})`);

// 1. The host owns which backend runs. Nothing is chosen implicitly.
let mock;
const host = new RenderHost({
  null: () => createNullRenderer(),
  'mock-webgl2': () => { mock = createMockBackend('mock-webgl2'); return mock.backend; },
});

// 2. A mock device is refused unless the host says, explicitly, that mock evidence is acceptable.
show('select mock (default evidence)', host.select('mock-webgl2', { width: 640, height: 360, dpr: 1 }));
show('select mock (accept mock)', host.select('mock-webgl2', { width: 640, height: 360, dpr: 1, acceptEvidence: ['mock'] }));

// 3. The simulation side hands over plain data; the renderer only ever sees a frozen copy.
const simulationOwned = {
  version: 1, tick: 1, worldId: 'example-world',
  entities: [{ id: 1, kind: 'unit', x: 0, y: 0, z: 0, yaw: 0, scale: 1 }, { id: 2, kind: 'tree', x: 4, y: 0, z: -2, yaw: 1.5, scale: 2 }],
  events: [{ seq: 0, type: 'spark', entityId: 2, x: 4, y: 0, z: -2, seed: 2678 }],
};
const snapshot = createRenderFrame(simulationOwned);
console.log('snapshot bytes'.padEnd(34), encodeFrame(snapshot.value).length, 'frozen:', Object.isFrozen(snapshot.value));
show('present', host.present(snapshot.value));

// 4. Malformed input is rejected at the boundary with a reason.
show('bad frame (NaN position)', createRenderFrame({ ...simulationOwned, entities: [{ ...simulationOwned.entities[0], x: NaN }], events: [] }));
show('present raw object', host.present(simulationOwned));

// 5. Device loss: submission stops, nothing restarts by itself, recovery is an explicit host decision.
mock.control.loseDevice();
show('present after loss', host.present(snapshot.value));
mock.control.restoreDevice();
show('present (device back, no request)', host.present(snapshot.value));
show('recovery without confirmation', host.requestRecovery({ lostGeneration: 1 }));
show('explicit recovery', host.requestRecovery({ confirm: RECOVERY_CONFIRMATION, lostGeneration: 1 }));
show('present after recovery', host.present(snapshot.value));

// 6. (M0.1B) A release the device does not confirm is never hidden. The shutdown fails, the device
//    object stays listed, no other backend can be selected, and a later shutdown() retries.
mock.control.failFrees({ count: 4 }); // three releases at shutdown and the first retry are refused
show('shutdown (device refuses a release)', host.shutdown());
const stuck = host.status();
console.log('still held by the device'.padEnd(34), JSON.stringify(stuck.backendView.ledger), '| device says:', JSON.stringify(mock.control.liveObjects()));
show('select null (blocked)', host.select('null', { width: 640, height: 360, dpr: 1 }));
show('shutdown (retry, refused again)', host.shutdown());

// 7. Switching to the null backend is explicit and only possible once everything is released.
show('shutdown (retry)', host.shutdown());
console.log('device after shutdown'.padEnd(34), JSON.stringify(mock.control.liveObjects()));
show('select null', host.select('null', { width: 640, height: 360, dpr: 1 }));
show('present on null', host.present(snapshot.value));
show('shutdown', host.shutdown());
console.log('simulation-owned data untouched:'.padEnd(34), JSON.stringify(simulationOwned).length, 'chars, tick', simulationOwned.tick);
