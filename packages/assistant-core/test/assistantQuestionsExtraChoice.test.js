import assert from "node:assert/strict";
import test from "node:test";
import { useAssistantQuestions } from "../src/client/conversation/useAssistantQuestions.js";

const message = [
  "Before I build it:",
  "[1] Which page should hold the form?",
  "Possible answers:",
  "- The home page",
  "- A page of its own"
].join("\n");

test("an extra choice written as the guide shows it is labelled in the answer select like the parsed choices", () => {
  for (const extraChoice of [
    { label: "I am not sure", value: "I am not sure" },
    { title: "I am not sure", value: "I am not sure" },
    { value: "I am not sure" }
  ]) {
    const questions = useAssistantQuestions({ message, extraChoice });
    const [name] = Object.keys(questions.selectItems.value);
    const items = questions.selectItems.value[name];
    assert.deepEqual(items.map(item => item.selectLabel), ["The home page", "A page of its own", "I am not sure"],
      `${JSON.stringify(extraChoice)} is labelled in the select`);
    assert.equal(items.at(-1).value, "I am not sure");
    assert.equal(items.at(-1).label, "I am not sure");
  }
});

test("an extra choice the parsed choices already hold is not added twice", () => {
  const questions = useAssistantQuestions({ message, extraChoice: { label: "Home", value: "the home page" } });
  const [name] = Object.keys(questions.selectItems.value);
  assert.equal(questions.selectItems.value[name].length, 2);
});
