import assert from "node:assert/strict";
import test from "node:test";
import { answerChoiceFromLine, parseAnswerChoicePrompt } from "../src/shared/conversation/answerChoiceSugar.js";
import {
  numberedQuestionSubmissionText,
  parseNumberedQuestionPrompt
} from "../src/shared/conversation/numberedQuestionSugar.js";

const LONG_LABEL = "In the main area in place of the chat, with Chats one click away on the strip";

test("a recommendation with a reason keeps the answer as its value and the reason apart", () => {
  assert.deepEqual(
    answerChoiceFromLine("- No, remove it everywhere (recommended: one way to do things, and dragging covers \"beside the chats\")"),
    {
      label: "No, remove it everywhere",
      reason: "one way to do things, and dragging covers \"beside the chats\"",
      recommended: true,
      value: "No, remove it everywhere"
    }
  );
  assert.deepEqual(
    answerChoiceFromLine("- One; dragging another there swaps them (recommended: simpler, and the chat stays readable)"),
    {
      label: "One; dragging another there swaps them",
      reason: "simpler, and the chat stays readable",
      recommended: true,
      value: "One; dragging another there swaps them"
    }
  );
  assert.deepEqual(
    answerChoiceFromLine(`- ${LONG_LABEL} (recommended: it works the same as on a phone, and "beside the chats" is what dragging gives you)`),
    {
      label: LONG_LABEL,
      reason: "it works the same as on a phone, and \"beside the chats\" is what dragging gives you",
      recommended: true,
      value: LONG_LABEL
    }
  );
});

test("a recommendation's reason may follow a dash instead of a colon", () => {
  for (const separator of [" — ", " – ", " - ", "—"]) {
    assert.deepEqual(
      answerChoiceFromLine(`- Keep it (recommended${separator}fewer steps)`),
      { label: "Keep it", reason: "fewer steps", recommended: true, value: "Keep it" },
      separator
    );
  }
});

test("Label: value splits only at a colon outside brackets and quotes", () => {
  assert.deepEqual(answerChoiceFromLine("- Compact: use the compact density"), {
    label: "Compact",
    value: "use the compact density"
  });
  assert.deepEqual(answerChoiceFromLine("- Keep both (note: slower) and merge later"), {
    label: "Keep both (note: slower) and merge later",
    value: "Keep both (note: slower) and merge later"
  });
  assert.deepEqual(answerChoiceFromLine("- Say \"wait: later\" to the team"), {
    label: "Say \"wait: later\" to the team",
    value: "Say \"wait: later\" to the team"
  });
  assert.deepEqual(answerChoiceFromLine("- Both (a: b): send both"), {
    label: "Both (a: b)",
    value: "send both"
  });
});

test("a plain recommendation and other choices are unchanged", () => {
  assert.deepEqual(answerChoiceFromLine("- Yes (recommended)"), { label: "Yes", recommended: true, value: "Yes" });
  assert.deepEqual(answerChoiceFromLine("- `main` (the main branch)"), { label: "main", value: "main" });
  assert.deepEqual(answerChoiceFromLine("- Just this"), { label: "Just this", value: "Just this" });
  assert.deepEqual(parseAnswerChoicePrompt([
    "Which one?",
    "Possible answers:",
    "- Yes (recommended: it is quicker)",
    "- No"
  ].join("\n")).choices.map((choice) => choice.value), ["Yes", "No"]);
});

test("picking each recommended answer sends the answers, not their reasons", () => {
  const prompt = parseNumberedQuestionPrompt([
    "A few choices:",
    "",
    "[1] Where should the opened item go?",
    "Possible answers:",
    `- ${LONG_LABEL} (recommended: it works the same as on a phone, and "beside the chats" is what dragging gives you)`,
    "- Beside the chats",
    "[2] Keep the old button?",
    "Possible answers:",
    "- No, remove it everywhere (recommended: one way to do things, and dragging covers \"beside the chats\")",
    "- Yes, keep it",
    "[3] How many pinned items?",
    "Possible answers:",
    "- One; dragging another there swaps them (recommended: simpler, and the chat stays readable)",
    "- Several"
  ].join("\n"));

  assert.equal(prompt.questions.length, 3);
  const values = Object.fromEntries(prompt.questions.map((question) => {
    const recommended = question.choices.find((choice) => choice.recommended);
    return [question.name, recommended.value];
  }));
  assert.equal(numberedQuestionSubmissionText(prompt.questions, values), [
    `[1] ${LONG_LABEL}`,
    "[2] No, remove it everywhere",
    "[3] One; dragging another there swaps them"
  ].join("\n"));
  assert.equal(prompt.questions[1].choices[0].selectLabel, "No, remove it everywhere");
});
