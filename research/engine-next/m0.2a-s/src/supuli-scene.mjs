// M0.2A-S — Supuli scene description for the WebGL2 adapter. Pure functions (no DOM, no GL,
// no clock, no randomness), testable in Node.
//
//   buildSupuliKinds(world)          -> kind table (composition-time data for the driver)
//   buildSupuliFrameInput(state, world) -> plain RenderFrame v1 input (pass to createRenderFrame)
//
// The look mirrors games/supuli/index.html (the three.js baseline, left untouched): same colours,
// sizes and positions. Visibility rules are the same (defeated NPCs, collected shards/crops and
// consumed herbs are left out). The baseline spins shards/herbs with wall-clock dt; here the spin is
// derived from the sim tick so a frame is a pure function of the sim state.

export const WORLD_ID_FALLBACK = 'supuli-village';

export const NPC_STYLE = Object.freeze({
  'villager-1': { color: 0xe67e22, scale: 1 },
  'boar-1': { color: 0x5d4037, scale: 1.15 },
  'elder-1': { color: 0x5b7fa6, scale: 1 },
  'guardian-1': { color: 0x6a1b9a, scale: 1.3 },
  'farmer-1': { color: 0xb5892d, scale: 1 },
});

// Stable entity id blocks (RenderFrame v1 needs unique ascending uint32 ids, 0 reserved).
export const ID = Object.freeze({
  camera: 1, player: 2,
  npc: 1000, shard: 2000, crop: 3000, herb: 4000, house: 5000, tree: 6000, scarecrow: 7000, waypoint: 8000,
  ground: 9000, patchForest: 9001, patchDeep: 9002, patchFarm: 9003,
});

const person = (color) => [
  // capsule body (THREE.CapsuleGeometry(0.32, 0.7)) as cylinder + two spheres
  { shape: 'cyl8', size: [0.32, 0.7, 0.32], offset: [0, 0.75, 0], color },
  { shape: 'sphere', size: [0.32, 0.32, 0.32], offset: [0, 1.1, 0], color },
  { shape: 'sphere', size: [0.32, 0.32, 0.32], offset: [0, 0.4, 0], color },
  { shape: 'sphere', size: [0.26, 0.26, 0.26], offset: [0, 1.55, 0], color: 0xf2c9a0 },
];

export function npcKind(id) {
  return `npc:${id}`;
}

export function buildSupuliKinds(world) {
  const b = world.bounds;
  const kinds = {
    ground: [{ shape: 'quad', size: [b.maxX - b.minX, 1, b.maxY - b.minY], color: 0x5da85d }],
    'patch-forest': [{ shape: 'quad', size: [6, 1, 10], color: 0x3d7a3d }],
    'patch-deep': [{ shape: 'quad', size: [8, 1, 10], color: 0x2e5d2e }],
    'patch-farm': [{ shape: 'quad', size: [12, 1, 6], color: 0x8a6d3b }],
    waypoint: [{ shape: 'disc', size: [0.28, 1, 0.28], color: 0xffe066, emissive: 0x332a10 }],
    house: [
      { shape: 'box', size: [2.2, 1.6, 2], offset: [0, 0.8, 0], color: 0xd8b58c },
      { shape: 'cone4', size: [1.9, 1.1, 1.9], offset: [0, 2.15, 0], yaw: Math.PI / 4, color: 0xa34d2d },
    ],
    tree: [
      { shape: 'cyl8', size: [0.215, 1.2, 0.215], offset: [0, 0.6, 0], color: 0x7a4a21 },
      { shape: 'cone8', size: [1.1, 2.2, 1.1], offset: [0, 2.1, 0], color: 0x2e6b2e },
    ],
    crop: [
      { shape: 'cyl6', size: [0.08, 0.7, 0.08], offset: [0, 0.35, 0], color: 0x4e7a2e },
      { shape: 'sphere', size: [0.32, 0.32, 0.32], offset: [0, 0.85, 0], color: 0xe8a33d },
    ],
    herb: [{ shape: 'octa', size: [0.4, 0.4, 0.4], color: 0x7fff7f, emissive: 0x228822 }],
    scarecrow: [
      { shape: 'cyl6', size: [0.08, 1.8, 0.08], offset: [0, 0.9, 0], color: 0x6b4a2a },
      { shape: 'box', size: [1.0, 0.5, 0.3], offset: [0, 1.3, 0], color: 0xc9a86a },
      { shape: 'cone8', size: [0.45, 0.4, 0.45], offset: [0, 1.85, 0], color: 0x8d6e3f },
    ],
    shard: [{ shape: 'octa', size: [0.45, 0.45, 0.45], color: 0xffd700, emissive: 0xaa8800 }],
    player: person(0x2e7d32),
  };
  for (const n of world.npcs) {
    const style = NPC_STYLE[n.id] || { color: 0xe67e22, scale: 1 };
    kinds[npcKind(n.id)] = person(style.color);
  }
  return kinds;
}

const ent = (id, kind, x, y, z, yaw = 0, scale = 1) => ({ id, kind, x, y, z, yaw, scale });

/** Plain RenderFrame v1 input for one sim state. Entities sorted by ascending id. */
export function buildSupuliFrameInput(state, world) {
  const spin = (state.tick / 60) * 2; // tick-derived spin (baseline: += dt * 2 per frame)
  const b = world.bounds;
  const entities = [
    ent(ID.camera, 'camera', state.player.x, 0, state.player.y),
    ent(ID.player, 'player', state.player.x, 0, state.player.y),
  ];
  const npcIndex = new Map();
  world.npcs.forEach((n, i) => npcIndex.set(n.id, i));
  state.npcs.forEach((n, i) => {
    if (n.state === 'defeated') return;
    const style = NPC_STYLE[n.id] || { scale: 1 };
    entities.push(ent(ID.npc + i, npcKind(n.id), n.x, 0, n.y, 0, style.scale));
  });
  state.shards.forEach((s, i) => { if (!s.collected) entities.push(ent(ID.shard + i, 'shard', s.x, 0.9, s.y, spin)); });
  state.crops.forEach((c, i) => { if (!c.collected) entities.push(ent(ID.crop + i, 'crop', c.x, 0, c.y)); });
  state.herbs.forEach((h, i) => { if (!h.consumed) entities.push(ent(ID.herb + i, 'herb', h.x, 0.7, h.y, spin)); });
  world.houses.forEach((h, i) => entities.push(ent(ID.house + i, 'house', h.x, 0, h.y)));
  world.trees.forEach((t, i) => entities.push(ent(ID.tree + i, 'tree', t.x, 0, t.y)));
  (world.scarecrows || []).forEach((s, i) => entities.push(ent(ID.scarecrow + i, 'scarecrow', s.x, 0, s.y)));
  world.waypoints.forEach((w, i) => entities.push(ent(ID.waypoint + i, 'waypoint', w.x, 0.02, w.y)));
  entities.push(ent(ID.ground, 'ground', (b.minX + b.maxX) / 2, 0, (b.minY + b.maxY) / 2));
  entities.push(ent(ID.patchForest, 'patch-forest', 13, 0.01, 3));
  entities.push(ent(ID.patchDeep, 'patch-deep', 20, 0.01, 3));
  entities.push(ent(ID.patchFarm, 'patch-farm', 0, 0.01, -5));
  entities.sort((a, c) => a.id - c.id);

  const events = [];
  if (state.lastHit && state.lastHit.tick === state.tick) {
    const i = state.npcs.findIndex((n) => n.id === state.lastHit.npcId);
    if (i >= 0) {
      const n = state.npcs[i];
      events.push({ seq: state.tick % 0x100000000, type: 'hit', entityId: ID.npc + i, x: n.x, y: 0, z: n.y, seed: 0 });
    }
  }
  return { version: 1, tick: state.tick, worldId: state.worldId || WORLD_ID_FALLBACK, entities, events };
}
