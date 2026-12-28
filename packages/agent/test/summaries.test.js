import assert from "node:assert/strict";
import test from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { REASONING, SUMMARY_LIMITS as LIMITS, compactMessages, cutPoint, estimateTokens, transcriptText, writeSummary } from "../src/server/index.js";

// Compaction's pure parts: where to cut, what the summariser reads, and how an earlier reply's tool
// calls are replayed.
const turn = (id, text) => ({ id: String(id), kind: "text", role: "user", body: { text } });
const answer = (id, text) => ({ id: String(id), kind: "text", role: "bot", body: { text } });

test("the latest turns stay word for word, fewer when they're big", () => {
  const messages = [turn(1, "a"), answer(2, "b"), turn(3, "c"), answer(4, "d"), turn(5, "e"), answer(6, "f"), turn(7, "g"), answer(8, "h")];
  const small = messages.map(() => 10);
  assert.equal(cutPoint(messages, small, { ...LIMITS, keepTurns: 2 }), 4, "keeps the last two turns");
  assert.equal(cutPoint(messages, small, { ...LIMITS, keepTurns: 10 }), 2, "always leaves the first turn to summarise");
  const bigLast = [10, 10, 10, 10, 10, 10, 10, 5000];
  assert.equal(cutPoint(messages, bigLast, { ...LIMITS, keepTurns: 3, keepTokens: 1000 }), 6, "at least the last turn, even when it's big");
  assert.equal(cutPoint([turn(1, "only")], [10], LIMITS), 0, "a single turn has nothing to summarise");
  assert.equal(cutPoint([answer(1, "x"), answer(2, "y")], [10, 10], LIMITS), 0, "no turn boundary, no cut");
});

test("the summariser reads each message as a line, tool calls with their arguments, results shortened", () => {
  const transcript = [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "openWebPage", input: { url: "https://example.com" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "openWebPage", output: { type: "text", value: "x".repeat(20000) } }] },
    { role: "assistant", content: [{ type: "text", text: "The page says hello." }] }
  ];
  // The model messages an app replays for "Open it" and the reply that answered it.
  const history = [{ role: "user", content: "Open it" }, ...transcript];
  const text = transcriptText(history);
  assert.match(text, /^Person: Open it$/mu);
  assert.match(text, /Bot used openWebPage\(\{"url":"https:\/\/example\.com"\}\)/u);
  assert.match(text, /Result of openWebPage: x{100}/u);
  assert.match(text, /^Bot: The page says hello\.$/mu);
  assert.ok(!text.includes("x".repeat(900)), "the summariser reads results shortened");
  assert.ok(estimateTokens(history) > 5000 && estimateTokens(history) < 5500, "the replayed history counts the whole result");
  const named = transcriptText([{ role: "user", content: "Ada: what's next?" }, { role: "assistant", content: "Plan step 2." }, { role: "user", content: [{ type: "image", image: "data" }] }], { named: true });
  assert.equal(named, "Ada: what's next?\nBot: Plan step 2.\nPerson: [a picture]", "in a group, people's lines already say who");
});

// A message of 100 estimated tokens (400 characters), named so its place can be told.
const said = (role, n) => ({ role, content: `${role} ${n} `.padEnd(400, ".") });

// A summariser that keeps what it was asked and numbers its summaries.
function summarizer() {
  const calls = [];
  const summarize = async ({ previous, text }) => {
    calls.push({ previous, text });
    return `Summary ${calls.length}`;
  };
  return { calls, summarize };
}

// Compacting a conversation kept elsewhere: past `compactAt`, all but the latest turns are folded
// into the summary, `readTokens` at a time; `saved` is reused while the history beneath it is the
// same, and a changed history is summarised afresh.
test("compactMessages folds all but the latest turns into the summary, reuses what it saved, and starts again when the history changed", async () => {
  const messages = [1, 2, 3, 4, 5].flatMap((n) => [said("user", n), said("assistant", n)]);
  const limits = { ...LIMITS, compactAt: 500, keepTurns: 2, keepTokens: 1e9, readTokens: 1e9 };
  const { calls, summarize } = summarizer();
  let compacting = 0;
  const onCompacting = () => {
    compacting += 1;
  };

  const first = await compactMessages({ messages, limits, summarize, onCompacting });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].previous, "");
  assert.equal(calls[0].text.split("\n").length, 6, "the three oldest turns are read");
  assert.equal(first.summary, "Summary 1");
  assert.deepEqual(first.messages, messages.slice(6), "the latest two turns stay word for word");
  assert.equal(first.saved.covers, 6);
  assert.equal(first.saved.summary, "Summary 1");
  assert.equal(compacting, 1);

  const again = await compactMessages({ messages, saved: first.saved, limits, summarize, onCompacting });
  assert.equal(calls.length, 1, "an unchanged history reuses what was saved");
  assert.equal(compacting, 1, "nothing to compact, so nobody hears of it");
  assert.equal(again.summary, "Summary 1");
  assert.deepEqual(again.messages, messages.slice(6));

  const changed = messages.map((item, index) => (index === 1 ? { ...item, content: "Edited." } : item));
  const afresh = await compactMessages({ messages: changed, saved: first.saved, limits, summarize, onCompacting });
  assert.equal(calls.length, 2, "a history that changed underneath is summarised again");
  assert.equal(calls[1].previous, "", "from the start, not on top of the old summary");
  assert.match(calls[1].text, /Edited\./u);
  assert.equal(afresh.saved.covers, 6);
  assert.notEqual(afresh.saved.check, first.saved.check);
});

test("compactMessages reads at most readTokens a piece, each piece on top of the last summary, and is heard once", async () => {
  const messages = [1, 2, 3, 4, 5].flatMap((n) => [said("user", n), said("assistant", n)]);
  const limits = { ...LIMITS, compactAt: 500, keepTurns: 2, keepTokens: 1e9, readTokens: 250 };
  const { calls, summarize } = summarizer();
  let compacting = 0;
  const result = await compactMessages({ messages, limits, summarize, onCompacting: () => {
    compacting += 1;
  } });
  assert.deepEqual(calls.map(({ text }) => text.split("\n").length), [2, 2, 2], "each piece is one turn of 200 tokens");
  assert.deepEqual(calls.map(({ previous }) => previous), ["", "Summary 1", "Summary 2"]);
  assert.equal(compacting, 1);
  assert.equal(result.summary, "Summary 3");
  assert.deepEqual(result.messages, messages.slice(6));
  assert.equal(result.saved.covers, 6);
});

// The summariser's own call: one request without tools or reasoning, its output capped at `summaryTokens`, folding the
// messages into the summary so far when there is one; its answer comes back trimmed.
const summarising = (answer) => new MockLanguageModelV4({
  doGenerate: async () => ({ content: [{ type: "text", text: answer }], finishReason: { unified: "stop", raw: "stop" }, warnings: [],
    usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } })
});
const asked = (call) => call.prompt.find((message) => message.role === "user").content.map((part) => part.text).join("");

test("writeSummary asks once without reasoning, folds into the summary so far, and returns the summary trimmed", async () => {
  const model = summarising("  Ada wants the report by Friday.\n");
  assert.equal(await writeSummary({ model, app: "Acme", text: "Person: The report by Friday, please." }), "Ada wants the report by Friday.");
  const [first] = model.doGenerateCalls;
  assert.match(first.prompt[0].content, /^You keep the memory of a long conversation between a person and their assistant bot in Acme\./u);
  assert.equal(asked(first), "The messages to fold in, oldest first:\n<<messages>>\nPerson: The report by Friday, please.\n<<end messages>>\n\nWrite the summary of these messages.");
  assert.equal(first.maxOutputTokens, LIMITS.summaryTokens);
  assert.deepEqual(first.providerOptions, REASONING.off);
  assert.equal(first.tools, undefined);

  await writeSummary({ model, app: "Acme", previous: "Ada is planning a trip.", text: "Person: Book it.", limits: { ...LIMITS, summaryTokens: 123 } });
  const second = model.doGenerateCalls[1];
  assert.equal(asked(second), [
    "The summary so far, of everything before the messages below:\n<<summary>>\nAda is planning a trip.\n<<end summary>>",
    "The messages to fold in, oldest first:\n<<messages>>\nPerson: Book it.\n<<end messages>>",
    "Write the new summary: the summary so far brought up to date with these messages, keeping everything from it that still matters."
  ].join("\n\n"));
  assert.equal(second.maxOutputTokens, 123);
});

test("compactMessages summarises with the model by default, and refuses a summary that comes back empty", async () => {
  const messages = [1, 2, 3, 4, 5].flatMap((n) => [said("user", n), said("assistant", n)]);
  const limits = { ...LIMITS, compactAt: 500, keepTurns: 2, keepTokens: 1e9, readTokens: 1e9, summaryTokens: 321 };
  const model = summarising(" Summary of turns one to three. ");
  const result = await compactMessages({ model, app: "Acme", messages, previous: "Earlier: hello.", limits });
  assert.equal(result.summary, "Summary of turns one to three.");
  assert.deepEqual(result.messages, messages.slice(6));
  assert.equal(model.doGenerateCalls.length, 1);
  const [call] = model.doGenerateCalls;
  assert.match(call.prompt[0].content, /assistant bot in Acme\./u);
  assert.equal(asked(call), [
    "The summary so far, of everything before the messages below:\n<<summary>>\nEarlier: hello.\n<<end summary>>",
    `The messages to fold in, oldest first:\n<<messages>>\n${transcriptText(messages.slice(0, 6))}\n<<end messages>>`,
    "Write the new summary: the summary so far brought up to date with these messages, keeping everything from it that still matters."
  ].join("\n\n"));
  assert.equal(call.maxOutputTokens, 321);
  await assert.rejects(compactMessages({ model: summarising("  "), messages, limits }), { message: "The summary came back empty." });
});
