import { answerChoiceHeadingLine, isSingleTextareaMessageField, optionalValueMatches } from "./messageInputSugar.js";

const UI_ANSWER_CHOICE_FIELD = "__ui_answer_choice";
const ANSWER_CHOICE_MIN_COUNT = 2;
const ANSWER_CHOICE_MAX_COUNT = 6;
const ANSWER_CHOICE_LABEL_MAX_LENGTH = 96;
const ANSWER_CHOICE_VALUE_MAX_LENGTH = 320;
const LABEL_COLON_OPENERS = Object.freeze({ "(": ")", "[": "]", "{": "}", "\"": "\"", "“": "”", "`": "`" });

function inactiveAnswerChoiceSugar() {
  return {
    choices: []
  };
}

function normalizedChoiceText(value = "") {
  return String(value || "").trim().replace(/\s+/gu, " ");
}

function canRenderAnswerChoiceSugar({
  fields = [],
  fieldName = "response",
  intentId = "",
  requiredIntentId = "",
  requiredStepStatus = "",
  stepStatus = ""
} = {}) {
  return Boolean(
    isSingleTextareaMessageField(fields, fieldName) &&
    optionalValueMatches(intentId, requiredIntentId) &&
    optionalValueMatches(stepStatus, requiredStepStatus)
  );
}

function answerChoiceLineText(line = "") {
  const match = String(line || "").trim().match(/^[-*]\s+(.+)$/u);
  return match ? normalizedChoiceText(match[1]) : "";
}

// The first colon followed by a space that is outside brackets and quotes, so
// "Keep both (note: slower)" is one answer, not a label and a value.
function labelColonIndex(text = "") {
  const closers = [];
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === closers.at(-1)) {
      closers.pop();
    } else if (LABEL_COLON_OPENERS[character]) {
      closers.push(LABEL_COLON_OPENERS[character]);
    } else if (character === ":" && !closers.length) {
      return /\s/u.test(text[index + 1] || "") ? index : -1;
    }
  }
  return -1;
}

function answerChoiceFromLine(line = "") {
  const text = answerChoiceLineText(line);
  if (!text || text.length > ANSWER_CHOICE_VALUE_MAX_LENGTH) {
    return null;
  }

  // "(recommended)", or with its reason after a colon or a dash: the reason is shown, never sent.
  const recommendedMatch = text.match(/^(.{1,96}?)\s+\(recommended(?:\s*(?::|[—–]|\s-)\s*(.+))?\)$/iu);
  if (recommendedMatch) {
    const label = normalizedChoiceText(recommendedMatch[1]);
    const reason = normalizedChoiceText(recommendedMatch[2]);
    return label ? { label, ...(reason ? { reason } : {}), recommended: true, value: label } : null;
  }

  const colonIndex = labelColonIndex(text);
  if (colonIndex > 0 && colonIndex <= ANSWER_CHOICE_LABEL_MAX_LENGTH) {
    const label = normalizedChoiceText(text.slice(0, colonIndex));
    const value = normalizedChoiceText(text.slice(colonIndex + 1));
    return label && value ? { label, value } : null;
  }

  const parentheticalMatch = text.match(/^(.{1,96}?)\s+\(([^()]+)\)$/u);
  if (parentheticalMatch) {
    const rawLabel = normalizedChoiceText(parentheticalMatch[1]);
    const markdownTokenMatch = rawLabel.match(/^(?:`([^`]+)`|\*\*([^*]+)\*\*)$/u);
    const label = normalizedChoiceText(
      markdownTokenMatch?.[1] || markdownTokenMatch?.[2] || rawLabel
    );
    if (markdownTokenMatch) {
      return label ? { label, value: label } : null;
    }
    const value = normalizedChoiceText(parentheticalMatch[2]);
    return label && value ? { label, value } : null;
  }

  return {
    label: text,
    value: text
  };
}

function validAnswerChoice(choice = {}) {
  return Boolean(
    choice &&
    choice.label &&
    choice.value &&
    choice.label.length <= ANSWER_CHOICE_LABEL_MAX_LENGTH &&
    choice.value.length <= ANSWER_CHOICE_VALUE_MAX_LENGTH
  );
}

function parseAnswerChoicePrompt(value = "") {
  const lines = String(value || "").replace(/\r\n/gu, "\n").split("\n");
  if (lines.some((line) => {
    const match = String(line || "").trim().match(/^\[(?:Q)?\d+\]\s+(.+)/iu);
    return match && /\?(?:[*_`”"'’)\]]*)$/u.test(match[1].trim());
  })) {
    return inactiveAnswerChoiceSugar();
  }
  const headingIndex = lines.findIndex(answerChoiceHeadingLine);
  if (headingIndex < 0) {
    return inactiveAnswerChoiceSugar();
  }

  const choices = [];
  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (!String(line || "").trim()) {
      continue;
    }
    const choice = answerChoiceFromLine(line);
    if (!choice) {
      if (choices.length) {
        break;
      }
      return inactiveAnswerChoiceSugar();
    }
    choices.push(choice);
  }

  const uniqueValues = new Set(choices.map((choice) => choice.value));
  if (
    choices.length < ANSWER_CHOICE_MIN_COUNT ||
    choices.length > ANSWER_CHOICE_MAX_COUNT ||
    uniqueValues.size !== choices.length ||
    choices.some((choice) => !validAnswerChoice(choice))
  ) {
    return inactiveAnswerChoiceSugar();
  }

  return {
    choices
  };
}

function answerChoiceSugarForMessageInput({
  fields = [],
  fieldName = "response",
  intentId = "",
  message = "",
  requiredIntentId = "",
  requiredStepStatus = "",
  stepStatus = ""
} = {}) {
  if (!canRenderAnswerChoiceSugar({
    fields,
    fieldName,
    intentId,
    requiredIntentId,
    requiredStepStatus,
    stepStatus
  })) {
    return inactiveAnswerChoiceSugar();
  }
  return parseAnswerChoicePrompt(message);
}

function answerChoiceInputFields(choices = []) {
  return [
    {
      choices,
      kind: "answer_choices",
      name: UI_ANSWER_CHOICE_FIELD,
      required: false
    }
  ];
}

function answerChoiceSubmissionFields(choiceValue = "", fieldName = "response") {
  return {
    [fieldName]: normalizedChoiceText(choiceValue)
  };
}

export {
  UI_ANSWER_CHOICE_FIELD,
  answerChoiceFromLine,
  answerChoiceInputFields,
  answerChoiceSubmissionFields,
  answerChoiceSugarForMessageInput,
  canRenderAnswerChoiceSugar,
  parseAnswerChoicePrompt
};
