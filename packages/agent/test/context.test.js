import assert from "node:assert/strict";
import test from "node:test";
import { HISTORY_MAX_TOKENS, SUMMARY_LIMITS, TURN_LIMITS, trimOldResults, windowLimits, withinBudget } from "../src/server/index.js";

// Room inside one long turn: past a size, the oldest tool results give way to a note, never the
// newest ones, until the request is back under the target; calls and the model's words stay, and
// what was left out stays left out.
const step = (n) => [
  { role: "assistant", content: [{ type: "text", text: `Reading part ${n}.` }, { type: "tool-call", toolCallId: `c${n}`, toolName: "read_file", input: { part: n } }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: `c${n}`, toolName: "read_file", output: { type: "text", value: "x".repeat(4000) } }] }
];
const results = (prompt) => prompt.filter((message) => message.role === "tool").map((message) => (message.content[0].output.value.includes("left out") ? "short" : "whole"));

test("old tool results give way inside a long turn, the newest never", () => {
  const limits = { trimAt: 5000, trimTo: 3000, keepRecent: 2 };
  const prompt = [{ role: "system", content: "You are a bot." }, { role: "user", content: [{ type: "text", text: "Read all six parts." }] }, ...[1, 2, 3, 4, 5, 6].flatMap(step)];
  const left = new Set();
  const trimmed = trimOldResults(prompt, left, limits);
  assert.deepEqual(results(trimmed), ["short", "short", "short", "short", "whole", "whole"]);
  assert.equal(trimmed.filter((message) => message.role === "assistant").length, 6, "the calls and words stay");
  assert.equal(results(prompt).join(), "whole,whole,whole,whole,whole,whole", "the stored messages are untouched");
  assert.equal(results(trimOldResults([...prompt.slice(0, 4)], left, { ...limits, trimAt: 1e9 })).join(), "short", "left out stays left out");
  assert.equal(trimOldResults(prompt, new Set(), { ...limits, trimAt: 1e9 }), prompt, "under the limit nothing changes");
});

// Inside a turn, a picture or file the person attached counts by its size, as in the history: its
// bytes written out as JSON made a 0.8 MB picture look like 700k tokens, so every older tool result
// but the newest twenty was left out on every step.
test("an attached picture does not make a turn's old results give way", () => {
  const prompt = [
    { role: "user", content: [{ type: "text", text: "Read all six parts of this." }, { type: "image", image: Buffer.alloc(900_000), mediaType: "image/png" },
      { type: "file", data: Buffer.alloc(900_000), mediaType: "application/pdf" }] },
    ...[1, 2, 3, 4, 5, 6].flatMap(step)
  ];
  const limits = { trimAt: 300_000, trimTo: 200_000, keepRecent: 2 };
  assert.equal(trimOldResults(prompt, new Set(), limits), prompt);
});

// A message of 100 estimated tokens (400 characters), named so its place can be told.
const said = (role, n) => ({ role, content: `${role} ${n} `.padEnd(400, ".") });

// The last-resort cut: when summarising falls behind, the oldest messages give way, never starting
// on a tool result whose call was cut, and the model is told.
test("an over-long history loses its oldest messages, never starts on a tool result, and the model is told", (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const history = [said("user", 1), said("assistant", 2), said("tool", 3), said("user", 4), said("assistant", 5)];
  const kept = withinBudget(history, 350);
  assert.equal(kept[0].role, "system");
  assert.match(kept[0].content, /earliest part of this conversation isn't shown/u, "the model is told");
  assert.notEqual(kept[1].role, "tool", "the cut does not start on a tool result");
  assert.deepEqual(kept.slice(1), history.slice(3), "the oldest messages go, the latest stay");
  assert.equal(withinBudget(history, 500), history, "within the budget nothing is cut");
  assert.deepEqual(logged.mock.calls.map((call) => call.arguments), [["A reply's history was cut by 3 messages: summarising didn't keep up."]], "the cut is logged once, and only the cut");
});

// A model with a smaller window than a million tokens gets every size in proportion; the share is
// held between 0.01 and 1, so a huge window keeps the full sizes and a tiny one still has room.
test("windowLimits scales the history, turn and summary sizes to the window, within a share of 0.01 to 1", () => {
  const share = 128_000 / 1048576;
  const scaled = (value) => Math.floor(value * share);
  assert.deepEqual(windowLimits(128_000), {
    history: scaled(HISTORY_MAX_TOKENS),
    turn: { trimAt: scaled(700000), trimTo: scaled(500000), keepRecent: 20 },
    summaries: { ...SUMMARY_LIMITS, compactAt: scaled(450000), summariseNowAt: scaled(550000), keepTokens: scaled(125000), minTokens: scaled(3000), readTokens: scaled(500000) }
  });
  assert.equal(windowLimits(128_000).history, 73242);
  const full = { history: HISTORY_MAX_TOKENS, turn: TURN_LIMITS, summaries: SUMMARY_LIMITS };
  assert.deepEqual(windowLimits(), full, "the default window keeps the sizes as written");
  assert.deepEqual(windowLimits(4_000_000), full, "a larger window does not grow them");
  assert.deepEqual(windowLimits("not a number"), full, "an unreadable window keeps the sizes as written");
  assert.deepEqual(windowLimits(1000), {
    history: 6000,
    turn: { trimAt: 7000, trimTo: 5000, keepRecent: 20 },
    summaries: { ...SUMMARY_LIMITS, compactAt: 4500, summariseNowAt: 5500, keepTokens: 1250, minTokens: 30, readTokens: 5000 }
  }, "a tiny window is held at a hundredth");
});
