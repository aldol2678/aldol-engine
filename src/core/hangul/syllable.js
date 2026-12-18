/** Modern precomposed Hangul, U+AC00..U+D7A3. No implicit normalization. */
export const INITIALS = Object.freeze([...'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ']);
export const MEDIALS = Object.freeze([...'ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ']);
export const FINALS = Object.freeze(['', ...'ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ']);
export const FIRST_SYLLABLE = 0xAC00;
export const SYLLABLE_COUNT = 19 * 21 * 28;
export const LAST_SYLLABLE = FIRST_SYLLABLE + SYLLABLE_COUNT - 1;

export function indicesFromCodeUnit(code) {
  if (!Number.isInteger(code) || code < FIRST_SYLLABLE || code > LAST_SYLLABLE) return null;
  const n = code - FIRST_SYLLABLE;
  return { initial: Math.floor(n / 588), medial: Math.floor(n % 588 / 28), final: n % 28 };
}
export function composeIndices(initial, medial, final) {
  if (!Number.isInteger(initial) || initial < 0 || initial >= 19 ||
      !Number.isInteger(medial) || medial < 0 || medial >= 21 ||
      !Number.isInteger(final) || final < 0 || final >= 28) return null;
  return String.fromCharCode(FIRST_SYLLABLE + (initial * 21 + medial) * 28 + final);
}
export function partsFromCodeUnit(code) {
  const n = indicesFromCodeUnit(code);
  return n === null ? null : { initial: INITIALS[n.initial], medial: MEDIALS[n.medial], final: FINALS[n.final] };
}
export function decomposeSyllable(char) {
  if (typeof char !== 'string' || char.length !== 1) return null;
  return partsFromCodeUnit(char.charCodeAt(0));
}
export function composeSyllable(parts) {
  if (parts === null || typeof parts !== 'object' || Array.isArray(parts)) return null;
  const { initial, medial, final = '' } = parts;
  return composeIndices(INITIALS.indexOf(initial), MEDIALS.indexOf(medial), FINALS.indexOf(final));
}
