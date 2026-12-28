import assert from "node:assert/strict";
import test from "node:test";
import { normalizeNullableText } from "../src/server/conversation/normalize.js";
import { normalizeConversationMessage } from "../src/shared/conversation/patches.js";

test("conversation text normalization blanks only null and undefined", () => {
  assert.equal(normalizeNullableText(null), "");
  assert.equal(normalizeNullableText(undefined), "");
  assert.equal(normalizeNullableText(0), "0");
  assert.equal(normalizeNullableText(false), "false");
  assert.equal(normalizeNullableText("  id  "), "id");
});

test("a thinking message loses its Thinking heading lines and is dropped when nothing else remains", () => {
  const at = "2026-10-01T01:00:00.000Z";
  for (const heading of ["Thinking", "Thinking...", "thinking…", "THINKING:", "Thinking\n  Thinking:"]) {
    assert.equal(normalizeConversationMessage({ role: "thinking", at, text: `  ${heading}\n` }), null, heading);
    assert.deepEqual(normalizeConversationMessage({ role: "thinking", at, text: `${heading}\r\nPlanning the query.\nThinking` }), {
      at, role: "thinking", text: "Planning the query.\nThinking"
    }, heading);
  }
  assert.equal(normalizeConversationMessage({ role: "thinking", at, text: "Thinking hard about it" }).text, "Thinking hard about it");
  assert.equal(normalizeConversationMessage({ role: "assistant", at, text: "Thinking" }).text, "Thinking");
});
