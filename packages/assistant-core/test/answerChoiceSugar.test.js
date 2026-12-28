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

function choicePrompt(choices) {
  return ["Which one?", "Possible answers:", ...choices.map((choice) => `- ${choice}`)].join("\n");
}

test("an answer choice prompt offers two to six distinct choices", () => {
  const choices = ["Red", "Green", "Blue", "Cyan", "Magenta", "Yellow", "Black"];
  assert.deepEqual(parseAnswerChoicePrompt(choicePrompt(choices.slice(0, 1))), { choices: [] });
  assert.deepEqual(parseAnswerChoicePrompt(choicePrompt(choices.slice(0, 2))), {
    choices: [{ label: "Red", value: "Red" }, { label: "Green", value: "Green" }]
  });
  assert.deepEqual(
    parseAnswerChoicePrompt(choicePrompt(choices.slice(0, 6))).choices.map((choice) => choice.value),
    choices.slice(0, 6)
  );
  assert.deepEqual(parseAnswerChoicePrompt(choicePrompt(choices)), { choices: [] });
  assert.deepEqual(parseAnswerChoicePrompt(choicePrompt(["Red", "Crimson: Red", "Blue"])), { choices: [] });
});

test("an answer choice prompt that also asks a numbered question offers no choices", () => {
  assert.deepEqual(parseAnswerChoicePrompt([
    "[1] Which colour should it be?",
    "Possible answers:",
    "- Red",
    "- Blue"
  ].join("\n")), { choices: [] });
  assert.deepEqual(parseAnswerChoicePrompt([
    "[1] Pick a colour.",
    "Possible answers:",
    "- Red",
    "- Blue"
  ].join("\n")).choices.map((choice) => choice.value), ["Red", "Blue"]);
});

test("numbered questions on one line become separate questions", () => {
  assert.deepEqual(parseNumberedQuestionPrompt("Before I start: [1] Which page? [Q2] Which colour?"), {
    intro: "Before I start:",
    outro: "",
    questions: [
      { choices: [], label: "Which page?", name: "__ui_question_1", number: 1 },
      { choices: [], label: "Which colour?", name: "__ui_question_2", number: 2 }
    ]
  });
});

test("numbered questions out of order, zero-padded or without a question are refused", () => {
  const none = { intro: "", outro: "", questions: [] };
  // An inline run refused as numbered questions is read as one question holding the whole line.
  for (const prompt of ["[1] Which page? [3] Which colour?", "[1] Which page? [2] A colour"]) {
    assert.deepEqual(parseNumberedQuestionPrompt(prompt).questions.map((question) => question.label), [prompt.slice(4)], prompt);
  }
  for (const prompt of [
    "[2] Which page? [1] Which colour?",
    "[01] Which page? [02] Which colour?",
    "[1] Which page?\n[3] Which colour?",
    "[01] Which page?",
    "[1] Pick a page",
    "[1] Which page?\nPossible answers:\n- Home\n- About\nChoices:\n- One\n- Two"
  ]) {
    assert.deepEqual(parseNumberedQuestionPrompt(prompt), none, prompt);
  }
  assert.equal(parseNumberedQuestionPrompt("[1] Pick a page\nPossible answers:\n- Home\n- About").questions[0].choices.length, 2);
});
