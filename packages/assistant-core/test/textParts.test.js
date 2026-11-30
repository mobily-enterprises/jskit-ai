import assert from "node:assert/strict";
import test from "node:test";
import { readTextPart } from "@jskit-ai/assistant-core/server";

/** Every part of `text` read from 0 by each nextOffset, `length` at a time. */
function readAll(text, length) {
  const parts = [readTextPart(text, 0, length)];
  while (parts.at(-1).nextOffset !== null) parts.push(readTextPart(text, parts.at(-1).nextOffset, length));
  return parts;
}

test("a text's parts from offset 0 by each nextOffset hold the whole text, with no gap or overlap", () => {
  const text = "Dear agent,\nthe ship berths at 06:00. ".repeat(40);
  const parts = readAll(text, 100);
  assert.equal(parts.map((part) => part.text).join(""), text);
  for (const [index, part] of parts.entries()) {
    assert.equal(part.total, text.length);
    assert.equal(part.offset, index === 0 ? 0 : parts[index - 1].nextOffset, "each part starts where the one before ended");
    assert.ok(part.text.length <= 100);
  }
  assert.deepEqual(parts.slice(0, -1).map((part) => part.text.length), parts.slice(0, -1).map(() => 100));
});

test("offset 0 of a short text is the whole text, and its nextOffset is null", () => {
  assert.deepEqual(readTextPart("Short.", 0, 2000), { text: "Short.", offset: 0, nextOffset: null, total: 6 });
  assert.deepEqual(readTextPart("", 0, 10), { text: "", offset: 0, nextOffset: null, total: 0 });
});

test("the part that reaches the end says so, and one at or past the end is an empty last part at the end", () => {
  const text = "abcdefghij";
  assert.deepEqual(readTextPart(text, 6, 4), { text: "ghij", offset: 6, nextOffset: null, total: 10 });
  assert.deepEqual(readTextPart(text, 6, 3), { text: "ghi", offset: 6, nextOffset: 9, total: 10 });
  assert.deepEqual(readTextPart(text, 10, 4), { text: "", offset: 10, nextOffset: null, total: 10 });
  assert.deepEqual(readTextPart(text, 25, 4), { text: "", offset: 10, nextOffset: null, total: 10 });
});

test("a part never splits a character outside the Basic Multilingual Plane, and reading on still gives every character", () => {
  // "🚢" is two JavaScript characters; at length 3 the first part would end between its halves.
  const text = "ab🚢cd🚢🚢e";
  const first = readTextPart(text, 0, 3);
  assert.deepEqual(first, { text: "ab", offset: 0, nextOffset: 2, total: text.length });
  // A part that is that one character alone takes it whole, one over its length.
  assert.deepEqual(readTextPart(text, 2, 1), { text: "🚢", offset: 2, nextOffset: 4, total: text.length });
  // An offset between the halves starts at the character.
  assert.deepEqual(readTextPart(text, 3, 4), { text: "🚢cd", offset: 2, nextOffset: 6, total: text.length });
  for (const length of [1, 2, 3, 4, 5]) {
    const parts = readAll(text, length);
    assert.equal(parts.map((part) => part.text).join(""), text, `length ${length}`);
    for (const part of parts) assert.equal(part.text, part.text.toWellFormed(), `no part holds half a character (length ${length})`);
  }
  // Other multi-byte characters are one JavaScript character each, and cut anywhere.
  assert.deepEqual(readTextPart("€é漢字", 1, 2), { text: "é漢", offset: 1, nextOffset: 3, total: 4 });
});

test("a part's offset and length are whole numbers, and its text a string", () => {
  assert.throws(() => readTextPart("text", -1, 10), TypeError);
  assert.throws(() => readTextPart("text", 1.5, 10), TypeError);
  assert.throws(() => readTextPart("text", 0, 0), TypeError);
  assert.throws(() => readTextPart(null, 0, 10), TypeError);
});
