// ALDOL ENGINE NEXT M0.1 — Null Renderer: the reference backend. It needs no device, allocates
// nothing and draws nothing; it only walks the snapshot and reports what a real backend would be
// asked to draw. It claims no GPU capability at all.

import { RendererBackend } from './backend.mjs';
import { KNOWN_FEATURES, Support, Evidence } from './capabilities.mjs';

export function createNullDriver() {
  const features = Object.freeze(Object.fromEntries(KNOWN_FEATURES.map((f) => [f, Support.UNSUPPORTED])));
  return Object.freeze({
    kind: 'null',
    baseFeatures: Object.freeze([]),
    probe: () => ({ evidence: Evidence.NONE, features }),
    open() {},
    resize() {},
    draw(_ctx, frame) {
      const kinds = new Set();
      for (const e of frame.entities) kinds.add(e.kind);
      return { drawCalls: 0, entities: frame.entities.length, events: frame.events.length, kinds: kinds.size };
    },
    close() {},
  });
}

export function createNullRenderer() {
  return new RendererBackend(createNullDriver());
}
