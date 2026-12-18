import assert from 'node:assert/strict';
import {
  composeIndices, composeSyllable, decomposeSyllable, initialsOf,
  lastJongIndex, normalizeText, chooseParticle, replaceSlot,
} from '../src/core/hangul/index.js';

for (let code = 0xAC00; code <= 0xD7A3; code++) {
  const char = String.fromCharCode(code);
  const canonical = [...char.normalize('NFD')];
  const i = canonical[0].charCodeAt(0) - 0x1100;
  const m = canonical[1].charCodeAt(0) - 0x1161;
  const f = canonical.length === 3 ? canonical[2].charCodeAt(0) - 0x11A7 : 0;
  assert.equal(composeIndices(i, m, f), char);
  assert.equal(composeSyllable(decomposeSyllable(char)), char);
  assert.equal(lastJongIndex(char), f);
}
assert.deepEqual(decomposeSyllable('한'), { initial: 'ㅎ', medial: 'ㅏ', final: 'ㄴ' });
assert.equal(decomposeSyllable('한'), null);
assert.equal(decomposeSyllable('😀'), null);
assert.equal(composeSyllable({ initial: 'ㄱ', medial: 'ㅏ' }), '가');
assert.equal(composeSyllable({ initial: 'ㄱ', medial: 'ㅏ', final: ' ' }), null);
assert.equal(normalizeText('한'), '한');
assert.equal(initialsOf('한글🙂', { normalization: 'NFC' }), 'ㅎㄱ🙂');
assert.equal(lastJongIndex('길!'), 8);
assert.equal(lastJongIndex('길!', { policy: 'last-char' }), null);
assert.equal(lastJongIndex('가'), 0);
const particle = { withFinal: '으로', withoutFinal: '로', rieulException: true };
assert.deepEqual(['집', '길', '바다'].map(word => chooseParticle(word, particle)), ['으로', '로', '로']);
assert.equal(replaceSlot('😀별', { index: 1, slot: 'final' }, ''), '😀벼');
assert.equal(replaceSlot('😀별', { index: 2, slot: 'final' }, '', { indexMode: 'utf16' }), '😀벼');
assert.equal(replaceSlot('별', { index: 0, slot: 'final' }, 'ㄹ'), null);
assert.equal(replaceSlot('별', { index: 0, slot: 'final' }, 'ㄹ', { noOp: 'keep' }), '별');
console.log('PASS Hangul: 11,172 modern syllables and 15 boundary cases');
