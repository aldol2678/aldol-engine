import { decomposeSyllable, composeSyllable } from './syllable.js';
const SLOTS = ['initial', 'medial', 'final'];

/** Returns edited word or null. Coordinates and no-op handling are explicit. */
export function replaceSlot(word, { index, slot } = {}, glyph, { indexMode = 'code-point', noOp = 'reject' } = {}) {
  if (typeof word !== 'string' || !Number.isInteger(index) || index < 0 || !SLOTS.includes(slot) || typeof glyph !== 'string') return null;
  if (indexMode !== 'code-point' && indexMode !== 'utf16') throw new RangeError('unknown indexMode');
  if (noOp !== 'reject' && noOp !== 'keep') throw new RangeError('unknown noOp policy');
  const chars = indexMode === 'code-point' ? [...word] : word.split('');
  const old = decomposeSyllable(chars[index]);
  if (old === null || (old[slot] === glyph && noOp === 'reject')) return null;
  const composed = composeSyllable({ ...old, [slot]: glyph });
  if (composed === null) return null;
  chars[index] = composed;
  return chars.join('');
}
