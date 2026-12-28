import assert from "node:assert/strict";
import test from "node:test";
import { isAssistantProgressOnlyText } from "../src/shared/assistantResponseText.js";

test("text made only of progress sentences is progress", () => {
  for (const text of [
    "Let me check the calendar.",
    "I'll first quickly look up the account. Searching the records now…",
    "I’m going to run the report!",
    "Okay, one moment.",
    "Sure — please wait while I fetch it.",
    "  Checking\n  the   invoices.  ",
    "Verifying"
  ]) {
    assert.equal(isAssistantProgressOnlyText(text), true, text);
  }
});

test("text with any sentence that is not progress is an answer", () => {
  for (const text of [
    "Let me check the calendar. You have two meetings today.",
    "The invoice is paid.",
    "Let me tell you a story.",
    "Okay.",
    "Sure",
    "Rechecking the totals."
  ]) {
    assert.equal(isAssistantProgressOnlyText(text), false, text);
  }
});

test("empty input and progress text over 600 characters are not progress", () => {
  for (const value of ["", "   ", null, undefined]) {
    assert.equal(isAssistantProgressOnlyText(value), false, String(value));
  }
  const atLimit = `Checking ${"x".repeat(591)}`;
  assert.equal(atLimit.length, 600);
  assert.equal(isAssistantProgressOnlyText(atLimit), true);
  assert.equal(isAssistantProgressOnlyText(`${atLimit}x`), false);
});
