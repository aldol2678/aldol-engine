import { INITIALS, indicesFromCodeUnit } from './syllable.js';

/** Strict core text API. Optional NFC is explicit; default preserves input bytes/code units. */
export function normalizeText(text, normalization = 'none') {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  if (normalization === 'none') return text;
  if (normalization === 'NFC') return text.normalize('NFC');
  throw new RangeError('normalization must be none or NFC');
}
export function initialFromCodeUnit(code) {
  const n = indicesFromCodeUnit(code);
  return n === null ? null : INITIALS[n.initial];
}
export function initialsOf(text, { normalization = 'none' } = {}) {
  return Array.from(normalizeText(text, normalization), ch => initialFromCodeUnit(ch.charCodeAt(0)) ?? ch).join('');
}
/** null: no qualifying modern Hangul; 0: a modern syllable without a final. */
export function lastJongIndex(text, { policy = 'last-hangul', normalization = 'none' } = {}) {
  const s = normalizeText(text, normalization);
  if (policy === 'last-char') return indicesFromCodeUnit(s.charCodeAt(s.length - 1))?.final ?? null;
  if (policy !== 'last-hangul') throw new RangeError('unknown final-character policy');
  for (let i = s.length - 1; i >= 0; i--) {
    const n = indicesFromCodeUnit(s.charCodeAt(i));
    if (n !== null) return n.final;
  }
  return null;
}
export function chooseParticle(text, { withFinal, withoutFinal, rieulException = false, policy = 'last-hangul', normalization = 'none' }) {
  if (typeof withFinal !== 'string' || typeof withoutFinal !== 'string') throw new TypeError('particles must be strings');
  const j = lastJongIndex(text, { policy, normalization });
  return j === null || j === 0 || (rieulException && j === 8) ? withoutFinal : withFinal;
}
