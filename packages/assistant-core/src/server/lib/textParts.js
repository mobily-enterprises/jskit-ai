const HIGH_SURROGATE = Object.freeze({ first: 0xd800, last: 0xdbff });
const LOW_SURROGATE = Object.freeze({ first: 0xdc00, last: 0xdfff });

/** Whether `index` falls between the two halves of one character (a surrogate pair) of `text`. */
function splitsCharacter(text, index) {
  if (index < 1 || index >= text.length) return false;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return before >= HIGH_SURROGATE.first && before <= HIGH_SURROGATE.last &&
    after >= LOW_SURROGATE.first && after <= LOW_SURROGATE.last;
}

/**
 * One part of a long text, as an action that reads on in it answers: at most `length` characters from `offset`
 * (JavaScript string positions, as `text.length` counts them), where the next part starts (`nextOffset`, null at
 * the end) and the whole text's length (`total`). A part never ends or starts between the two halves of a character
 * outside the Basic Multilingual Plane (an emoji): it ends one character earlier, or, when that character alone is
 * the part, one later; an offset inside one starts at it. An offset at or past the end answers an empty last part
 * at the end. Reading from 0 by each `nextOffset` until it is null gives the text exactly, with no gap or overlap.
 * @param {string} text
 * @param {number} offset
 * @param {number} length
 * @returns {{ text: string, offset: number, nextOffset: number | null, total: number }}
 */
function readTextPart(text, offset, length) {
  if (typeof text !== "string") throw new TypeError("readTextPart requires the text as a string.");
  if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError("readTextPart requires an offset of 0 or more.");
  if (!Number.isSafeInteger(length) || length < 1) throw new TypeError("readTextPart requires a length of 1 or more.");
  const total = text.length;
  const start = offset >= total ? total : offset - (splitsCharacter(text, offset) ? 1 : 0);
  let end = Math.min(total, start + length);
  if (splitsCharacter(text, end)) end += end - 1 > start ? -1 : 1;
  return Object.freeze({
    text: text.slice(start, end),
    offset: start,
    nextOffset: end < total ? end : null,
    total
  });
}

export { readTextPart };
