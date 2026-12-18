// M0.2A-S — the per-tick game logic of games/supuli/index.html, minus rendering.
//
// The baseline page consumes the sim rng for bark lines inside its step loop (sim.pick on an NPC
// state change, on a new hit, on a completed quest). That consumption changes later sim steps, so a
// renderer swap must keep it bit-for-bit. This module is a faithful copy of that loop body, in the
// same order, as a pure function over a sim object ({ step, pick, state }) so that the candidate
// page and the Node reference run exactly the same logic. It does no I/O itself: side effects
// (bark text, sounds, saves) are returned as a list for the caller to perform.

export const BARKS = Object.freeze({
  patrol: ['오늘 날씨 참 좋지.', '마을은 평화로워야 해.', '길을 잃었나? 마을은 작아.'],
  chase: ['어? 누구야, 거기!', '잠깐, 너 누구야?', '이쪽으로 와 봐.'],
  approach: ['어, 안녕!', '무슨 일 있어?', '얘기 좀 하자.'],
  flee: ['살려줘! 도망가야 해!', '너무 무서워…', '저리 가!'],
  boar: ['꿀꿀!', '크르릉…', '꿀꿀꿀!'],
  guardian: ['크아아!', '숲을 더럽히지 마!', '돌아가라, 침입자야!'],
  hit: ['맞혔다!', '제대로 들어갔어!'],
  quest: ['고마워! 마을을 잘 부탁해.', '너라면 수풀을 지킬 수 있을 거야.'],
});

/** Mutable cross-tick memory of the baseline loop (prevHitTick, prevHerbsConsumed). */
export function createLoopMemory(state) {
  return { prevHitTick: null, prevHerbsConsumed: state.herbs.filter((h) => h.consumed).length };
}

/**
 * One fixed step, same order as the baseline page. Returns { state, effects } where effects is an
 * ordered list of { type: 'bark'|'sound'|'save', value } the caller performs.
 */
export function stepTick(sim, state, input, memory) {
  const effects = [];
  const before = new Map(state.npcs.map((n) => [n.id, n.state]));
  const wasDone = new Map(state.quests.map((q) => [q.id, q.done]));
  const hpBefore = state.player.hp;
  const next = sim.step(input);
  for (const n of next.npcs) {
    if (n.state !== before.get(n.id)) {
      const pool = n.id === 'guardian-1' ? BARKS.guardian : n.interaction === 'hostile' ? BARKS.boar : BARKS[n.state];
      effects.push({ type: 'bark', value: sim.pick(pool) });
    }
  }
  if (next.lastHit && (!memory.prevHitTick || next.lastHit.tick !== memory.prevHitTick)) {
    memory.prevHitTick = next.lastHit.tick;
    effects.push({ type: 'sound', value: 'hit' });
    effects.push({ type: 'bark', value: sim.pick(BARKS.hit) });
  }
  for (const q of next.quests) {
    if (q.done && !wasDone.get(q.id)) {
      effects.push({ type: 'sound', value: 'quest' });
      effects.push({ type: 'bark', value: sim.pick(BARKS.quest) });
      effects.push({ type: 'save', value: '의뢰 완료, 저장됨' });
    }
  }
  const herbsNow = next.herbs.filter((h) => h.consumed).length;
  if (herbsNow > memory.prevHerbsConsumed) {
    memory.prevHerbsConsumed = herbsNow;
    effects.push({ type: 'sound', value: 'heal' });
    effects.push({ type: 'bark', value: '약초를 먹었어. 체력이 회복됐어!' });
  }
  if (next.player.hp < hpBefore) {
    effects.push({ type: 'sound', value: 'hurt' });
    effects.push({ type: 'bark', value: '아야! 멧돼지에게 받혔어!' });
  }
  return { state: next, effects };
}

/** Same save payload shape as the baseline (save format v4), minus the wall-clock savedAt. */
export function savePayload(state) {
  return {
    player: state.player,
    quests: state.quests.map((q) => ({ id: q.id, done: q.done, progress: q.progress })),
    shards: state.shards.map((s) => ({ id: s.id, collected: s.collected })),
    crops: state.crops.map((c) => ({ id: c.id, collected: c.collected })),
    herbs: state.herbs.map((h) => ({ id: h.id, consumed: h.consumed })),
    tick: state.tick,
  };
}

/** Applies a v4 save to a fresh state in place, same rules as the baseline. Returns true if applied. */
export function applySave(state, saved, world) {
  if (!saved || !saved.player) return false;
  state.player.x = saved.player.x;
  state.player.y = saved.player.y;
  state.player.hp = saved.player.hp ?? world.combat.playerHp;
  const merge = (list, savedList, apply) => {
    if (!Array.isArray(savedList)) return;
    for (const s of savedList) {
      const item = list.find((x) => x.id === s.id);
      if (item) apply(item, s);
    }
  };
  merge(state.quests, saved.quests, (q, s) => { q.done = !!s.done; q.progress = s.progress || 0; });
  merge(state.shards, saved.shards, (x, s) => { x.collected = !!s.collected; });
  merge(state.crops, saved.crops, (x, s) => { x.collected = !!s.collected; });
  merge(state.herbs, saved.herbs, (x, s) => { x.consumed = !!s.consumed; });
  return true;
}
