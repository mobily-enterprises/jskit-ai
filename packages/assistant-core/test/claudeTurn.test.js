import assert from "node:assert/strict";
import test from "node:test";
import { Duplex } from "node:stream";
import { createClaudeJsonClient } from "../src/server/conversation/claudeClient.js";
import { setTimeout as delay } from "node:timers/promises";
import { createClaudeConversationOwner, runClaudeRenewalTurn, waitForClaudeConversationTurn } from "../src/server/conversation/claudeTurn.js";
import { createClaudeConversationTurn } from "../src/server/conversation/claudeNativeTurn.js";
import { claudeNativeMessageId, readClaudeHistory } from "../src/server/conversation/claudeHistory.js";
import { nativeOutputKey } from "../src/server/conversation/nativeOutputCursor.js";
import { exploreHostWaits } from "./fixtures/hostWaits.js";
import { holdDeadlines } from "./fixtures/heldDeadlines.js";
import { mkdtemp, mkdir, rm, readFile, writeFile, appendFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { conversationStop, createConversationRuntime, createMemoryConversationStorage, createConversationTranscript } from "../src/server/conversation/index.js";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createSchema } from "json-rest-schema";

function fixture() {
  const events = [];
  const turn = createClaudeConversationTurn({ conversationId: "native-session", onEvent: async event => events.push(event) });
  const client = { async send(_message, { messageId }) {
    await turn.receive({ type: "user", uuid: messageId, session_id: "native-session" });
  }, async interrupt() {} };
  const send = (id = "first", options = {}) => turn.send(client, "Hello", {
    messageId: claudeNativeMessageId(id), accept: async () => {}, ...options
  });
  turn.begin({ id: "turn-1" });
  return { turn, events, client, send };
}

test("native local command output retains protocol provenance through transcript storage", async () => {
  const { createConversationTranscript, createMemoryConversationStorage } = await import("../src/server/conversation/index.js");
  const { turn, send, events } = fixture();
  await send();
  await turn.receive({ type: "system", subtype: "local_command_output", uuid: "goal-confirmation", content: "Goal cleared: Finish checks" });
  const message = events.find(event => event.type === "message").message;
  assert.deepEqual(message.data, { native: { engineId: "claude", type: "system", subtype: "local_command_output" } });
  const storage = createMemoryConversationStorage();
  const transcript = createConversationTranscript({ storage });
  await transcript.writeConversationUserMessage("test", { messageId: "user", text: "/goal clear" });
  await transcript.writeConversationCommentaryMessage("test", { ...message, messageId: message.id });
  const [saved] = await transcript.readConversationLog("test");
  assert.deepEqual(saved.commentary[0].data, message.data);
  message.data.native.subtype = "changed";
  assert.equal((await transcript.readConversationLog("test"))[0].commentary[0].data.native.subtype, "local_command_output");
  turn.stop();
});

test("actual Claude synthetic goal confirmations retain command provenance without relabelling ordinary replies", async () => {
  const { turn, send, events } = fixture();
  await send();
  // Captured from Claude 2.1.289's stream-json /goal clear operation. Native
  // history stores system/local_command, but the live protocol uses assistant.
  await turn.receive({ type: "assistant", uuid: "clear-confirmation", local_command_run: { command: "goal", args: "clear" },
    local_command_source: "<local-command-stdout>No goal set</local-command-stdout>",
    message: { id: "synthetic-command", model: "<synthetic>", stop_reason: "end_turn", content: [{ type: "text", text: "No goal set" }] } });
  await turn.receive({ type: "result", subtype: "success", local_command: "goal", result: "No goal set" });
  const output = events.filter(event => event.type === "message" && event.message.complete);
  assert.equal(output.length, 1, "The result does not duplicate its synthetic assistant carrier");
  assert.deepEqual(output[0].message.data, { native: { engineId: "claude", type: "assistant", command: "goal", output: "stdout" } });
  const transcript = createConversationTranscript({ storage: createMemoryConversationStorage() });
  await transcript.writeConversationUserMessage("test", { messageId: "clear", text: "/goal clear" });
  await transcript.writeConversationAssistantMessage("test", { ...output[0].message, messageId: output[0].message.id });
  assert.deepEqual((await transcript.readConversationLog("test"))[0].assistant.data, output[0].message.data);
  turn.begin({ id: "ordinary" });
  await send("ordinary");
  await turn.receive({ type: "assistant", uuid: "ordinary-answer", message: { id: "ordinary-api", model: "haiku", stop_reason: "end_turn",
    content: [{ type: "text", text: "Goal set: I will work through the checks." }] } });
  assert.equal(events.findLast(event => event.type === "message").message.data, undefined);
  turn.stop();
});

test("Claude native no-response placeholders are excluded from live and cold replies without hiding errors or model answers", async t => {
  const { turn, send, events } = fixture();
  t.after(() => turn.stop());
  await send();
  // SAS26: native 2.1.289 appends this placeholder after a stopped request
  // when changing models. Its own lI classifier uses this exact provenance.
  const placeholder = { type: "assistant", uuid: "b53b36f5-0eca-4fea-9e70-5b8f67353256", isApiErrorMessage: false,
    message: { id: "79b0fcfc-0510-4fd7-8f41-7623dba7697a", model: "<synthetic>", stop_reason: "stop_sequence",
      usage: { input_tokens: 0, output_tokens: 0 }, content: [{ type: "text", text: "No response requested." }] } };
  const frames = [placeholder,
    { ...placeholder, uuid: "real-answer", message: { ...placeholder.message, id: "real-api", model: "claude-haiku-4-5-20251001" } },
    { ...placeholder, uuid: "api-error", isApiErrorMessage: true, message: { ...placeholder.message, id: "error-api" } },
    { ...placeholder, uuid: "other-synthetic", message: { ...placeholder.message, id: "other-api", content: [{ type: "text", text: "Different native notice" }] } }
  ];
  for (const frame of frames) await turn.receive(frame);
  const expected = ["claude_real-answer_0", "claude_api-error_0", "claude_other-synthetic_0"];
  assert.deepEqual(events.filter(event => event.type === "message").map(event => event.message.id), expected);
  const root = await mkdtemp(path.join(os.tmpdir(), "claude-placeholder-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "projects", root.replace(/[^a-zA-Z0-9]/gu, "-"));
  await mkdir(directory, { recursive: true });
  const conversationId = "669021a9-a56e-48e8-b752-44e6accb1300";
  await writeFile(path.join(directory, `${conversationId}.jsonl`), [
    { type: "user", uuid: "original-request", message: { content: "Original request" } }, ...frames
  ].map(JSON.stringify).join("\n") + "\n");
  const history = await readClaudeHistory({ configRoot: root, workdir: root, conversationId });
  assert.deepEqual(history.messages.map(message => message.id), expected);
  assert.ok(history.messages.every(message => message.userId === "original-request"));
  assert.deepEqual(history.userIds, ["original-request"]);
});

// The live turn shows Claude's answer to a message steered into its tool loop
// as a reply (claudeAssistantRoles.js); a read of Claude's saved history, as
// delivery recovery after an editor restart makes, classifies it the same way.
test("Claude's saved history keeps the answer to a message typed while it works a reply, and its narration progress", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "claude-steer-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "projects", root.replace(/[^a-zA-Z0-9]/gu, "-"));
  await mkdir(directory, { recursive: true });
  const conversationId = "0d8f3c55-5b1e-4a63-9f0e-2f4c1a7b9e10";
  const tool = id => ({ type: "tool_use", id, name: "Bash", input: { command: "true" } });
  // Claude saves one frame per block of an API message.
  const step = (id, text, toolId) => [
    { type: "assistant", uuid: `${id}-text`, message: { id, content: [{ type: "text", text }] } },
    ...(toolId ? [{ type: "assistant", uuid: `${id}-tool`, message: { id, content: [tool(toolId)] } },
      { type: "user", uuid: `${id}-result`, message: { content: [{ type: "tool_result", tool_use_id: toolId, content: "ok" }] } }] : [])
  ];
  const user = (uuid, text) => ({ type: "user", uuid, message: { content: text } });
  await writeFile(path.join(directory, `${conversationId}.jsonl`), [
    user("first", "Run the data pass."),
    ...step("api-1", "Checking the indexes.", "tool-1"),
    user("question", "Which pass are you on?"),
    ...step("api-2", "Done: Security. Now: Data. Next: Speed.", "tool-2"),
    ...step("api-3", "Now checking the migrations.", "tool-3"),
    ...step("api-4", "The Data pass is done."),
    user("next", "Now the speed pass."),
    ...step("api-5", "Measuring the suite.", "tool-5"),
    user("stop", "[Request interrupted by user for tool use]"),
    user("after-stop", "Check the build instead."),
    ...step("api-6", "Reading the build log.", "tool-6"),
    { type: "user", uuid: "task", origin: { kind: "task-notification" },
      message: { content: "<task-notification><status>completed</status></task-notification>" } },
    ...step("api-6b", "Reading the test output.", "tool-6b"),
    ...step("api-7", "The build is fine.")
  ].map(JSON.stringify).join("\n") + "\n");
  const history = await readClaudeHistory({ configRoot: root, workdir: root, conversationId });
  assert.deepEqual(history.messages.map(message => [message.role, message.text, message.userId]), [
    ["commentary", "Checking the indexes.", "first"],
    ["assistant", "Done: Security. Now: Data. Next: Speed.", "question"],
    ["commentary", "Now checking the migrations.", "question"],
    ["assistant", "The Data pass is done.", "question"],
    ["commentary", "Measuring the suite.", "next"],
    ["commentary", "Reading the build log.", "after-stop"],
    ["commentary", "Reading the test output.", "task"],
    ["assistant", "The build is fine.", "task"]
  ], "Only the steered message's answer is a reply; a message sent once the loop ended or was stopped starts its own, and Claude's own task notification is no message to answer");
});

test("Claude successful native clear removes a failed goal without a clearing sentinel", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "claude-clear-goal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "projects", root.replace(/[^a-zA-Z0-9]/gu, "-"));
  await mkdir(directory, { recursive: true });
  const conversationId = "cde87511-7341-4f9e-9d8a-6fe849a953a5";
  const file = path.join(directory, `${conversationId}.jsonl`);
  const failed = { type: "attachment", uuid: "failed", timestamp: "2026-10-16T18:08:11.407Z",
    attachment: { type: "goal_status", condition: "Finish checks", met: false, failed: true } };
  // Actual Claude 2.1.289 history after Cancel on an impossible goal. It emits
  // no goal_status sentinel because its native checker already removed the goal.
  const cleared = { type: "system", subtype: "local_command", uuid: "cleared",
    timestamp: "2026-10-16T18:09:31.206Z", commandRun: { command: "goal", args: "clear" },
    content: "<local-command-stdout>No goal set</local-command-stdout>" };
  const frames = [failed,
    { ...cleared, type: "assistant", uuid: "quoted", message: { content: "No goal set" } },
    { ...cleared, uuid: "nested", parent_tool_use_id: "child" },
    { ...cleared, uuid: "sidechain", isSidechain: true },
    { ...cleared, uuid: "meta", isMeta: true },
    { ...cleared, uuid: "other-command", commandRun: { command: "help", args: "clear" } },
    { ...cleared, uuid: "status-only", commandRun: { command: "goal", args: "" } },
    { ...cleared, uuid: "error", content: "<local-command-stderr>No goal set</local-command-stderr>" }
  ];
  await writeFile(file, frames.map(JSON.stringify).join("\n") + "\n");
  const options = { configRoot: root, workdir: root, conversationId };
  assert.equal((await readClaudeHistory(options)).goal.status, "blocked", "quotes, nested commands and failures cannot clear the goal");
  await writeFile(file, JSON.stringify(cleared) + "\n", { flag: "a" });
  const original = await readFile(file, "utf8");
  assert.equal((await readClaudeHistory(options)).goal, null);
  assert.equal((await readClaudeHistory(options)).goal, null, "a fresh read cannot resurrect the failed goal");
  assert.equal(await readFile(file, "utf8"), original, "projection does not mutate native history");
  await writeFile(file, JSON.stringify({ ...failed, uuid: "next", timestamp: "2026-10-16T18:10:00.000Z",
    attachment: { type: "goal_status", condition: "Next checks", met: false, sentinel: true } }) + "\n", { flag: "a" });
  assert.equal((await readClaudeHistory(options)).goal.objective, "Next checks", "a later goal still wins");
});

// Frame shapes from a hosted Claude goal's history (Claude 2.1.3xx, 2026-11-11):
// the /goal command's sentinel comes first in the file, its authored command
// (a string with command tags) names it as parent with a slightly earlier
// timestamp, and an auto-compaction re-attaches the goal with a sentinel that
// no command follows, after a summary timestamped before its boundary.
function claudeGoalFrames(condition) {
  const at = (seconds) => new Date(Date.parse("2026-11-11T07:00:00.000Z") + seconds * 1000).toISOString();
  const sentinel = (uuid, parentUuid, seconds) => ({ type: "attachment", uuid, parentUuid, timestamp: at(seconds),
    attachment: { type: "goal_status", condition, met: false, sentinel: true } });
  const command = (uuid, parentUuid, seconds, args = condition) => ({ type: "user", uuid, parentUuid, timestamp: at(seconds),
    isMeta: false, promptId: `prompt-${uuid}`, message: { role: "user", content: `<command-name>/goal</command-name>\n            <command-message>goal</command-message>\n            <command-args>${args}</command-args>` } });
  const local = (uuid, parentUuid, seconds, args, output) => ({ type: "system", subtype: "local_command", uuid, parentUuid,
    timestamp: at(seconds), isMeta: false, level: "info", commandRun: { command: "goal", args }, content: `<local-command-stdout>${output}</local-command-stdout>` });
  const answer = (uuid, parentUuid, seconds, content = [{ type: "text", text: "Progress report" }]) => ({ type: "assistant", uuid, parentUuid,
    timestamp: at(seconds), message: { id: `api-${uuid}`, role: "assistant", content } });
  const attachment = (uuid, parentUuid, seconds, type) => ({ type: "attachment", uuid, parentUuid, timestamp: at(seconds), attachment: { type } });
  const set = (prefix, parent, seconds) => [sentinel(`${prefix}-sentinel`, parent, seconds + 0.002),
    command(`${prefix}-command`, `${prefix}-sentinel`, seconds),
    local(`${prefix}-set`, `${prefix}-command`, seconds + 0.003, condition, `Goal set: ${condition}`),
    { type: "user", uuid: `${prefix}-meta`, parentUuid: `${prefix}-set`, timestamp: at(seconds + 0.004), isMeta: true, message: { role: "user", content: "Work on the goal." } }];
  return { at, set, answer, attachment, command, local, sentinel,
    // Claude 2.1.322 saves this when it starts again after a request a restart cut off.
    placeholder: (uuid, parentUuid, seconds) => ({ type: "assistant", uuid, parentUuid, timestamp: at(seconds), isApiErrorMessage: false,
      message: { id: `api-${uuid}`, model: "<synthetic>", role: "assistant", content: [{ type: "text", text: "No response requested." }] } }),
    toolUse: (uuid, parentUuid, seconds) => answer(uuid, parentUuid, seconds, [{ type: "tool_use", id: `tool-${uuid}`, name: "Bash", input: { command: "npm test" } }]),
    toolResult: (uuid, parentUuid, seconds) => ({ type: "user", uuid, parentUuid, timestamp: at(seconds),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: `tool-${parentUuid}`, content: "ok" }] }, toolUseResult: { stdout: "ok" } }),
    message: (uuid, parentUuid, seconds, text) => ({ type: "user", uuid, parentUuid, timestamp: at(seconds), message: { role: "user", content: text } }),
    compaction: (parent, seconds) => [
      { type: "system", subtype: "compact_boundary", uuid: "boundary", parentUuid: null, logicalParentUuid: parent, timestamp: at(seconds + 0.295), compactMetadata: { trigger: "auto" } },
      attachment("instructions", "boundary", seconds + 0.296, "instructions"),
      { type: "user", uuid: "summary", parentUuid: "instructions", timestamp: at(seconds - 0.069), isCompactSummary: true, isVisibleInTranscriptOnly: true,
        message: { role: "user", content: "This session is being continued from a previous conversation." } },
      attachment("model", "summary", seconds + 0.2, "model"),
      sentinel("reattached", "model", seconds + 0.203),
      attachment("credential", "reattached", seconds + 0.204, "credential_org")] };
}

test("a Claude goal Claude re-attaches after compacting its context stays the same goal; only its own /goal command starts it again", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "claude-goal-compaction-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "projects", root.replace(/[^a-zA-Z0-9]/gu, "-"));
  await mkdir(directory, { recursive: true });
  const conversationId = "1d6f6949-185c-46b2-9475-a9f080d505f3";
  const file = path.join(directory, `${conversationId}.jsonl`);
  const options = { configRoot: root, workdir: root, conversationId };
  const append = (...frames) => writeFile(file, frames.flat().map(JSON.stringify).join("\n") + "\n", { flag: "a" });
  const f = claudeGoalFrames("Continue till all of the pending items are at 100%");
  await append(f.set("first", "start", 0), f.answer("first-answer", "first-meta", 60));
  // The person's Resume while it was active sends the same objective again: a new start.
  await append(f.set("resumed", "first-answer", 600), f.toolUse("working", "resumed-meta", 700));
  const resumed = await readClaudeHistory(options);
  assert.equal(resumed.goal.createdAt, Date.parse(f.at(600.002)) / 1000);
  assert.equal(resumed.goalCommandId, "resumed-command");
  await append(f.compaction("working", 9000), f.answer("after-compaction", "credential", 9100));
  const compacted = await readClaudeHistory(options);
  assert.equal(compacted.goal.status, "active");
  assert.equal(compacted.goal.createdAt, resumed.goal.createdAt, "the re-attached goal keeps the identity a restart's recovery saved");
  assert.equal(compacted.goalCommandId, "resumed-command");
  // A /goal command for the same objective after the compaction starts it again.
  await append(f.set("again", "after-compaction", 9200));
  const again = await readClaudeHistory(options);
  assert.equal(again.goal.createdAt, Date.parse(f.at(9200.002)) / 1000);
  assert.equal(again.goalCommandId, "again-command");
  // An ordinary message after a sentinel is not that sentinel's /goal command.
  await append(f.sentinel("bare", "again-meta", 9300), f.message("bare-reply", "bare", 9301, "Goal noted"));
  assert.equal((await readClaudeHistory(options)).goal.createdAt, again.goal.createdAt);
});

test("a Claude goal's running time counts only the time Claude spent working, carried across a restart, a compaction, Pause and Resume", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "claude-goal-time-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "projects", root.replace(/[^a-zA-Z0-9]/gu, "-"));
  await mkdir(directory, { recursive: true });
  const conversationId = "6b1f2c9e-4d3a-4c1b-9e7f-2a5d8c0b1e3f";
  const file = path.join(directory, `${conversationId}.jsonl`);
  const options = { configRoot: root, workdir: root, conversationId };
  const append = (...frames) => writeFile(file, frames.flat().map(JSON.stringify).join("\n") + "\n", { flag: "a" });
  const f = claudeGoalFrames("Finish all checks");
  const read = async () => (await readClaudeHistory(options)).goal;
  // Ten seconds' thinking, a one-minute tool run and thirty seconds' answer.
  await append(f.set("set", "start", 0), f.toolUse("tool", "set-meta", 10), f.toolResult("result", "tool", 70), f.answer("report", "result", 100));
  assert.equal(Math.round((await read()).timeUsedSeconds), 100);
  // An hour between turns waits for the person's next message and does not count.
  await append(f.message("next", "report", 3600, "Keep going"));
  let goal = await read();
  assert.equal(Math.round(goal.timeUsedSeconds), 100);
  assert.equal(goal.updatedAt, Date.parse(f.at(3600)) / 1000, "its running time is current as of the latest history");
  await append(f.answer("next-answer", "next", 3630));
  // The server stopped mid-turn; its restart sends the goal again an hour later. That gap does not
  // count, though Claude saves its no-response placeholder for the cut-off request just before.
  await append(f.toolUse("cut", "next-answer", 3640), f.placeholder("cut-placeholder", "cut", 7199.7),
    f.set("restart", "cut-placeholder", 7200), f.answer("restart-answer", "restart-meta", 7260));
  assert.equal(Math.round((await read()).timeUsedSeconds), 100 + 40 + 60);
  // Compacting the context is work, and timestamps running backwards subtract nothing.
  await append(f.compaction("restart-answer", 7300), f.answer("compacted", "credential", 7320));
  assert.equal(Math.round((await read()).timeUsedSeconds), 200 + 60);
  // Pause clears Claude's checker; Resume sends it again half an hour later. Neither wait counts.
  await append(f.command("pause", "compacted", 7400, "clear"), f.local("cleared", "pause", 7400.01, "clear", "Goal cleared: Finish all checks"));
  assert.equal(await read(), null);
  await append(f.set("resume", "cleared", 9000), f.answer("resume-answer", "resume-meta", 9030));
  goal = await read();
  assert.equal(goal.status, "active");
  assert.equal(Math.round(goal.timeUsedSeconds), 260 + 30);
  assert.equal(goal.updatedAt, Date.parse(f.at(9030)) / 1000);
  // Finishing keeps the total; a new goal starts from zero.
  await append({ type: "attachment", uuid: "done", parentUuid: "resume-answer", timestamp: f.at(9040),
    attachment: { type: "goal_status", condition: "Finish all checks", met: true } });
  goal = await read();
  assert.equal(goal.status, "complete");
  assert.equal(Math.round(goal.timeUsedSeconds), 300);
  await append(claudeGoalFrames("Write the release notes").set("other", "done", 9100), f.answer("other-answer", "other-meta", 9110));
  goal = await read();
  assert.equal(goal.objective, "Write the release notes");
  assert.equal(Math.round(goal.timeUsedSeconds), 10);
});

// Claude 2.1.308 history at a hosted goal's usage limit (2026-11-10), and the
// message Claude Code writes when the account's credit balance is too low.
test("Claude's own limit message makes its goal wait, with the reset time, until a later answer", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "claude-limit-goal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "projects", root.replace(/[^a-zA-Z0-9]/gu, "-"));
  await mkdir(directory, { recursive: true });
  const conversationId = "1d6f6949-185c-46b2-9475-a9f080d505f2";
  const file = path.join(directory, `${conversationId}.jsonl`);
  const options = { configRoot: root, workdir: root, conversationId };
  const append = (...frames) => writeFile(file, frames.map(JSON.stringify).join("\n") + "\n", { flag: "a" });
  const limit = { type: "assistant", uuid: "limit", timestamp: "2026-11-10T04:54:47.014Z", isApiErrorMessage: true,
    error: "rate_limit", apiError: "usage_limit_reached",
    apiErrorParams: { rate_limit_info: { status: "rejected", resetsAt: 1794286800, rateLimitType: "five_hour" } },
    message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text: "You've hit your session limit · resets 5am (UTC)" }] } };
  const answer = { type: "assistant", uuid: "answer", timestamp: "2026-11-10T05:01:00.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "Continuing the checks." }] } };
  await append({ type: "attachment", uuid: "goal", timestamp: "2026-11-10T04:00:00.000Z",
    attachment: { type: "goal_status", condition: "Finish all checks", met: false, sentinel: true } },
  { ...limit, uuid: "nested", parent_tool_use_id: "child" }, { ...limit, uuid: "sidechain", isSidechain: true },
  { ...limit, uuid: "other-error", apiError: "max_output_tokens" });
  assert.equal((await readClaudeHistory(options)).goal.status, "active", "a helper's limit or another API error is not the goal's");
  await append(limit);
  const waiting = (await readClaudeHistory(options)).goal;
  assert.equal(waiting.status, "usageLimited");
  assert.equal(waiting.resetsAt, 1794286800);
  assert.equal(waiting.objective, "Finish all checks");
  await append(answer);
  const resumed = (await readClaudeHistory(options)).goal;
  assert.equal(resumed.status, "active", "an answer after the reset shows the account working again");
  assert.equal("resetsAt" in resumed, false);
  await append({ ...limit, uuid: "credit", error: "billing_error", apiError: undefined, apiErrorParams: undefined,
    message: { ...limit.message, content: [{ type: "text", text: "Credit balance is too low" }] } });
  const credit = (await readClaudeHistory(options)).goal;
  assert.equal(credit.status, "usageLimited");
  assert.equal(credit.outOfCredit, true);
  assert.equal("resetsAt" in credit, false);
});

test("Claude local-command error output stays distinguishable and result-only success retains provenance", async () => {
  const { turn, send, events } = fixture();
  await send();
  await turn.receive({ type: "assistant", uuid: "command-error", local_command_run: { command: "goal", args: "invalid" },
    local_command_source: "<local-command-stderr>Goal cannot be changed</local-command-stderr>",
    message: { id: "error-command", stop_reason: "end_turn", content: [{ type: "text", text: "Goal cannot be changed" }] } });
  assert.deepEqual(events.find(event => event.type === "message").message.data,
    { native: { engineId: "claude", type: "assistant", command: "goal", output: "stderr" } });
  turn.stop();
  turn.begin({ id: "result-only" });
  await send("result-only");
  await turn.receive({ type: "result", subtype: "success", local_command: "goal", result: "Goal cleared: Previous objective" });
  assert.deepEqual(events.findLast(event => event.type === "message").message.data,
    { native: { engineId: "claude", type: "result", command: "goal", output: "stdout" } });
});

test("a pipe write is not admission; queued and replayed acknowledgements persist the user exactly once", async () => {
  const { turn, client, send, events } = fixture();
  client.send = async () => {};
  let saved = 0;
  let delivered = false;
  const sending = send("first", { accept: async () => { saved += 1; } }).then(() => { delivered = true; });
  await turn.receive({ type: "user", uuid: "tool-result" });
  await Promise.resolve();
  assert.equal(delivered, false);
  const uuid = claudeNativeMessageId("first");
  await turn.receive({ type: "command_lifecycle", command_uuid: uuid, state: "queued" });
  await sending;
  await turn.receive({ type: "user", uuid });
  assert.equal(saved, 1);
  assert.equal(events.filter(event => event.type === "admitted").length, 2);
  turn.stop();
});

for (const lifecycle of [true, false]) test(`steering queues behind the running tool without an interrupt and one joined result completes both inputs, lifecycle=${lifecycle}`, async () => {
  const { turn, send, client, events } = fixture();
  const first = claudeNativeMessageId("first");
  const followUp = claudeNativeMessageId("follow-up");
  const writes = [];
  let interrupts = 0;
  client.interrupt = async () => { interrupts++; };
  // Claude Code 2.1.307 acknowledges streamed input as queued at once and
  // replays it only when its loop reads it; older CLIs only replay it.
  client.send = async (_message, input) => {
    writes.push(input);
    if (lifecycle) await turn.receive({ type: "command_lifecycle", command_uuid: input.messageId, state: "queued" });
  };
  const sending = send();
  if (lifecycle) await turn.receive({ type: "command_lifecycle", command_uuid: first, state: "started" });
  await turn.receive({ type: "user", uuid: first });
  await sending;
  await turn.receive({ type: "assistant", uuid: "tool-call", message: { id: "tool-api", stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "deploy", name: "Bash", input: { command: "eb deploy" } }] } });
  await turn.prepareSteering();
  // Without lifecycle frames the replay is the only receipt, so it waits for the tool.
  const steering = send("follow-up");
  if (lifecycle) await steering;
  assert.equal(interrupts, 0, "A mid-turn message never interrupts the running tool");
  assert.deepEqual(writes.map(input => Object.keys(input).sort()), [["messageId", "sessionId"], ["messageId", "sessionId"]],
    "The follow-up is a plain user message, never Send now");
  assert.equal(turn.read().active, true);
  // Captured order: the tool finishes, Claude reads the queued input inside
  // the same loop, answers both, then completes the queued and original input.
  await turn.receive({ type: "user", uuid: "tool-result", message: { content: [{ type: "tool_result", tool_use_id: "deploy", content: "Deployed" }] } });
  await turn.receive({ type: "user", uuid: followUp });
  await steering;
  if (lifecycle) await turn.receive({ type: "command_lifecycle", command_uuid: followUp, state: "started" });
  await turn.receive({ type: "assistant", uuid: "answer", message: { id: "answer-api", stop_reason: "end_turn",
    content: [{ type: "text", text: "Deployed; still on track." }] } });
  if (lifecycle) {
    await turn.receive({ type: "command_lifecycle", command_uuid: followUp, state: "completed" });
    assert.equal(turn.read().active, true, "The queued input's completion cannot settle the running loop");
  }
  await turn.receive({ type: "result", subtype: "success", terminal_reason: "completed", result: "Deployed; still on track." });
  if (lifecycle) await turn.receive({ type: "command_lifecycle", command_uuid: first, state: "completed" });
  assert.deepEqual([turn.read().active, turn.read().status, turn.read().text, turn.read().pendingCommands],
    [false, "completed", "Deployed; still on track.", 0]);
  assert.equal(events.filter(event => event.type === "settled").length, 1);
  const answer = events.findLast(event => event.type === "message" && event.message.complete && event.message.role === "assistant");
  assert.equal(answer.message.userId, followUp, "The joined answer belongs to the newest accepted input");
  assert.equal(interrupts, 0);
});

// A message sent while Claude works can be queued, read and answered by Claude Code after the host's admission window
// on a busy machine. The window measures Claude, not the host: it starts once the prompt is written, an
// acknowledgement counts as it arrives, and one uncertain steer never ends a running turn or stops its tools.
// The window runs on the test's fake clock: the steer is returned written with its window open, and passWindow()
// moves the clock past it, so Claude's silence through the window is exact rather than a guess at a sleep.
async function steerWhileToolRuns(t, { timeoutMs, write = async () => {} }) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { turn, send, client, events } = fixture();
  const first = claudeNativeMessageId("first");
  const followUp = claudeNativeMessageId("follow-up");
  client.send = async (_message, input) => {
    if (input.messageId === first) return turn.receive({ type: "user", uuid: first });
    return write(input);
  };
  await send();
  await turn.receive({ type: "assistant", uuid: "tool-call", message: { id: "tool-api", stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "deploy", name: "Bash", input: { command: "eb deploy" } }] } });
  await turn.prepareSteering();
  let accepted = 0;
  let outcome = "pending";
  const steering = send("follow-up", { steer: true, timeoutMs, accept: async () => { accepted += 1; } })
    .then(() => { outcome = "delivered"; }, error => { outcome = error; });
  // The steer's write and the window it opens settle as promises: by the next turn of the event loop both are done.
  await new Promise(resolve => setImmediate(resolve));
  /** Claude's window passes unanswered: the clock moves past it and what its timer starts settles. */
  async function passWindow() {
    t.mock.timers.tick(timeoutMs);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(steeringUncertain(events), 1, "Claude's window passed without an acknowledgement");
  }
  return { turn, events, followUp, steering, passWindow, accepted: () => accepted, outcome: () => outcome };
}

const steeringUncertain = events => events.filter(event => event.type === "diagnostic" && event.stage === "steering_uncertain").length;

test("a steer acknowledged after its window, while a tool runs, is delivered and never ends the turn", async t => {
  const f = await steerWhileToolRuns(t, { timeoutMs: 20 });
  await f.passWindow();
  assert.equal(f.outcome(), "pending", "An unanswered window marks the steer, it does not fail it");
  assert.equal(f.turn.read().active, true, "The running turn and its tool go on");
  assert.equal(f.turn.read().status, "inProgress");
  // Claude had the message all along: it reads it when the tool returns.
  await f.turn.receive({ type: "user", uuid: "tool-result", message: { content: [{ type: "tool_result", tool_use_id: "deploy", content: "Deployed" }] } });
  await f.turn.receive({ type: "user", uuid: f.followUp });
  await f.steering;
  assert.equal(f.outcome(), "delivered");
  assert.equal(f.accepted(), 1);
  await f.turn.receive({ type: "assistant", uuid: "answer", message: { id: "answer-api", stop_reason: "end_turn",
    content: [{ type: "text", text: "Deployed, and noted." }] } });
  await f.turn.receive({ type: "result", subtype: "success", terminal_reason: "completed", result: "Deployed, and noted." });
  assert.deepEqual([f.turn.read().active, f.turn.read().status], [false, "completed"]);
});

test("a steer Claude never acknowledges stays uncertain on its own; the turn still finishes and settles", async t => {
  const f = await steerWhileToolRuns(t, { timeoutMs: 20 });
  await f.passWindow();
  assert.equal(f.outcome(), "pending");
  await f.turn.receive({ type: "user", uuid: "tool-result", message: { content: [{ type: "tool_result", tool_use_id: "deploy", content: "Deployed" }] } });
  await f.turn.receive({ type: "assistant", uuid: "answer", message: { id: "answer-api", stop_reason: "end_turn",
    content: [{ type: "text", text: "Deployed." }] } });
  await f.turn.receive({ type: "result", subtype: "success", terminal_reason: "completed", result: "Deployed." });
  await f.steering;
  assert.deepEqual([f.turn.read().active, f.turn.read().status], [false, "completed"], "The turn completed, not interrupted");
  assert.equal(f.outcome().code, "assistant_claude_admission_unknown");
  assert.equal(f.outcome().delivery, "uncertain");
  assert.equal(f.accepted(), 0);
});

test("the acknowledgement window starts once the prompt is written, so a slow write does not count", async t => {
  const written = Promise.withResolvers();
  const f = await steerWhileToolRuns(t, { timeoutMs: 20, async write(input) {
    await written.promise;
    await f.turn.receive({ type: "command_lifecycle", command_uuid: input.messageId, state: "queued" });
  } });
  // The write takes three windows' time before it returns.
  t.mock.timers.tick(60);
  written.resolve();
  await f.steering;
  assert.equal(f.outcome(), "delivered");
  assert.equal(steeringUncertain(f.events), 0, "The slow write did not count against Claude's window");
});

test("an acknowledgement counts as it arrives, even while its frame waits behind slower ones", async t => {
  const f = await steerWhileToolRuns(t, { timeoutMs: 20 });
  const queued = { type: "command_lifecycle", command_uuid: f.followUp, state: "queued" };
  // The client reads the frame at once; its processing waits behind earlier frames' store writes.
  f.turn.notice(queued);
  t.mock.timers.tick(60);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.outcome(), "pending");
  assert.equal(steeringUncertain(f.events), 0, "The window closed when the frame was read, not when it is processed");
  await f.turn.receive(queued);
  await f.steering;
  assert.equal(f.outcome(), "delivered");
});

// Frames are read (noticed) in stream order ahead of their processing. A late acknowledgement already read reclaims its
// steer, so a settling frame read before it can neither retire the steer as uncertain nor settle the turn without it.
test("a late acknowledgement already read keeps its steer from being retired by a settling frame processed before it", async t => {
  const f = await steerWhileToolRuns(t, { timeoutMs: 20 });
  await f.passWindow();
  const result = { type: "result", subtype: "success", terminal_reason: "completed", result: "Deployed." };
  const queued = { type: "command_lifecycle", command_uuid: f.followUp, state: "queued" };
  f.turn.notice(result);
  f.turn.notice(queued);
  await f.turn.receive(result);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.outcome(), "pending", "Claude has the steer: it is not retired as uncertain");
  assert.equal(f.turn.read().active, true, "The turn goes on to answer the steer");
  await f.turn.receive(queued);
  await f.steering;
  assert.equal(f.outcome(), "delivered");
  assert.equal(f.accepted(), 1);
  f.turn.stop();
});

// Claude acknowledges a prompt by its queued lifecycle or its user echo, the frames that settle its admission. A started
// or completed lifecycle alone neither closes its window nor reclaims it, so the prompt is never left waiting forever.
test("a steer Claude reports only as started and completed is retired as uncertain as its turn settles", async t => {
  const f = await steerWhileToolRuns(t, { timeoutMs: 20 });
  const started = { type: "command_lifecycle", command_uuid: f.followUp, state: "started" };
  const completed = { ...started, state: "completed" };
  f.turn.notice(started);
  f.turn.notice(completed);
  await f.passWindow();
  await f.turn.receive(started);
  await f.turn.receive(completed);
  await f.turn.receive({ type: "result", subtype: "success", terminal_reason: "completed", result: "Deployed." });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.outcome().delivery, "uncertain");
  assert.deepEqual([f.turn.read().active, f.turn.read().status], [false, "completed"]);
});

test("Stop retires a steer already marked uncertain as uncertain, not as a plain turn failure", async t => {
  const f = await steerWhileToolRuns(t, { timeoutMs: 20 });
  await f.passWindow();
  f.turn.stop("Stopped.");
  await f.steering;
  assert.equal(f.outcome().code, "assistant_claude_admission_unknown");
  assert.equal(f.outcome().delivery, "uncertain");
});

// One API message as Claude Code streams it: with --include-partial-messages its
// text streams first, then one native frame per content block arrives before
// that block's stop event, then the message's stop reason. Without partial
// messages one frame carries the whole message.
async function receiveClaudeApiMessage(turn, { id, text = "", tool = "", partial = true }) {
  const content = [...(text ? [{ type: "text", text }] : []),
    ...(tool ? [{ type: "tool_use", id: tool, name: "Bash", input: { command: tool } }] : [])];
  if (!partial) {
    await turn.receive({ type: "assistant", uuid: `${id}-frame`, message: { id, content, stop_reason: tool ? "tool_use" : "end_turn" } });
    return;
  }
  await turn.receive({ type: "stream_event", event: { type: "message_start", message: { id } } });
  for (const [index, block] of content.entries()) {
    await turn.receive({ type: "stream_event", event: { type: "content_block_start", index,
      content_block: block.type === "text" ? { type: "text", text: "" } : { type: "tool_use", id: block.id, name: block.name, input: {} } } });
    if (block.type === "text") await turn.receive({ type: "stream_event", event: { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } } });
    await turn.receive({ type: "assistant", uuid: `${id}-${index}`, apiBlockIndex: index, message: { id, content: [block], stop_reason: null } });
    await turn.receive({ type: "stream_event", event: { type: "content_block_stop", index } });
  }
  await turn.receive({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn" } } });
}

const completeClaudeMessages = events => events.filter(event => event.type === "message" && event.message.complete && event.message.role !== "thinking")
  .map(event => [event.message.role, event.message.text]);

// The owner, 2026-11-26: a question typed while a pass worked was answered in
// the turn, but shown only as a folded progress update, never as a reply.
// Captured 2.1.307 order (see the steering test above): Claude acknowledges the
// message as queued, replays it once the running tool call returns, answers it
// and works on, often with a tool call in the same API message.
for (const partial of [true, false]) test(`the text Claude answers a message typed while it works with is a reply, and its later narration stays progress, partial=${partial}`, async () => {
  const { turn, send, client, events } = fixture();
  const first = claudeNativeMessageId("first");
  const question = claudeNativeMessageId("question");
  client.send = async (_message, input) => {
    await turn.receive({ type: "command_lifecycle", command_uuid: input.messageId, state: "queued" });
  };
  await send();
  await turn.receive({ type: "command_lifecycle", command_uuid: first, state: "started" });
  await turn.receive({ type: "user", uuid: first });
  await receiveClaudeApiMessage(turn, { id: "work-api", text: "Checking the indexes.", tool: "indexes", partial });
  await turn.prepareSteering();
  await send("question", { steer: true });
  await turn.receive({ type: "user", uuid: "indexes-result", message: { content: [{ type: "tool_result", tool_use_id: "indexes", content: "ok" }] } });
  await turn.receive({ type: "user", uuid: question });
  await turn.receive({ type: "command_lifecycle", command_uuid: question, state: "started" });
  await receiveClaudeApiMessage(turn, { id: "reply-api", text: "Done: Security. Now: Data. Next: Speed.", tool: "migrations", partial });
  await turn.receive({ type: "user", uuid: "migrations-result", message: { content: [{ type: "tool_result", tool_use_id: "migrations", content: "ok" }] } });
  await receiveClaudeApiMessage(turn, { id: "narration-api", text: "Now checking the migrations.", tool: "constraints", partial });
  await turn.receive({ type: "user", uuid: "constraints-result", message: { content: [{ type: "tool_result", tool_use_id: "constraints", content: "ok" }] } });
  await receiveClaudeApiMessage(turn, { id: "final-api", text: "The Data pass is done.", partial });
  await turn.receive({ type: "command_lifecycle", command_uuid: question, state: "completed" });
  await turn.receive({ type: "result", subtype: "success", terminal_reason: "completed", result: "The Data pass is done." });
  await turn.receive({ type: "command_lifecycle", command_uuid: first, state: "completed" });
  assert.deepEqual(completeClaudeMessages(events), [
    ["commentary", "Checking the indexes."],
    ["assistant", "Done: Security. Now: Data. Next: Speed."],
    ["commentary", "Now checking the migrations."],
    ["assistant", "The Data pass is done."]
  ], "Only the answer to the typed message becomes a reply; the pass's narration stays progress");
  const reply = events.find(event => event.type === "message" && event.message.complete && event.message.text.startsWith("Done:"));
  assert.equal(reply.message.userId, question, "The reply belongs to the message it answers");
  assert.deepEqual([turn.read().status, turn.read().text], ["completed", "The Data pass is done."]);
  assert.equal(events.filter(event => event.type === "settled").length, 1);
});

test("a message Claude runs as its own loop, after the running one ended, narrates as progress before its answer", async () => {
  const { turn, send, client, events } = fixture();
  const first = claudeNativeMessageId("first");
  const next = claudeNativeMessageId("next");
  client.send = async (_message, input) => {
    await turn.receive({ type: "command_lifecycle", command_uuid: input.messageId, state: "queued" });
  };
  await send();
  await turn.receive({ type: "command_lifecycle", command_uuid: first, state: "started" });
  await turn.receive({ type: "user", uuid: first });
  await receiveClaudeApiMessage(turn, { id: "story-api", text: "Story" });
  await turn.prepareSteering();
  await send("next", { steer: true });
  await turn.receive({ type: "result", subtype: "success", terminal_reason: "completed", result: "Story" });
  await turn.receive({ type: "command_lifecycle", command_uuid: first, state: "completed" });
  await turn.receive({ type: "command_lifecycle", command_uuid: next, state: "started" });
  await turn.receive({ type: "user", uuid: next });
  await receiveClaudeApiMessage(turn, { id: "look-api", text: "Looking at the files.", tool: "read" });
  await turn.receive({ type: "user", uuid: "read-result", message: { content: [{ type: "tool_result", tool_use_id: "read", content: "ok" }] } });
  await receiveClaudeApiMessage(turn, { id: "next-api", text: "Next answer" });
  await turn.receive({ type: "result", subtype: "success", terminal_reason: "completed", result: "Next answer" });
  await turn.receive({ type: "command_lifecycle", command_uuid: next, state: "completed" });
  assert.deepEqual(completeClaudeMessages(events), [
    ["assistant", "Story"], ["commentary", "Looking at the files."], ["assistant", "Next answer"]
  ], "A message that starts its own loop is answered by that loop's final reply");
});

test("Claude output before a queued follow-up keeps its input identity after the follow-up is accepted", async t => {
  const f = await publishedClaudeFixture(t);
  await f.owner.send(f.entry, { messageId: "first", message: "First request" });
  const native = f.processes.at(-1);
  await native.options.onEvent({ type: "stream_event", event: { type: "message_start", message: { id: "first-api" } } });
  await native.options.onEvent({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  await native.options.onEvent({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { text: "FIRST-PARTIAL" } } });
  await native.options.onEvent({ type: "assistant", uuid: "first-output", message: { id: "first-api", stop_reason: "tool_use", content: [{ type: "text", text: "FIRST-PARTIAL" }] } });
  native.client.interrupt = async () => assert.fail("A follow-up is queued, never an interrupt");
  await f.owner.send(f.entry, { messageId: "second", message: "Second request" });
  await native.options.onEvent({ type: "assistant", uuid: "second-output", message: { id: "second-api", content: [{ type: "text", text: "SECOND-OK" }], stop_reason: "end_turn" } });
  await native.options.onEvent({ type: "result", subtype: "success", result: "SECOND-OK" });
  const read = await f.owner.read(f.entry, { messageId: "second", requestMessageIds: ["first", "second"] });
  assert.equal(read.messages.find(message => message.text === "FIRST-PARTIAL").requestMessageId, "first");
  assert.equal(read.messages.find(message => message.text === "FIRST-PARTIAL").role, "commentary");
  assert.equal(read.messages.find(message => message.text === "SECOND-OK").requestMessageId, "second");
  // A cold read uses the original native input identities, without live state.
  const directory = path.join(f.context.workdir, "projects", f.context.workdir.replace(/[^a-zA-Z0-9]/gu, "-"));
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, `${f.conversationId}.jsonl`), [
    { type: "user", uuid: claudeNativeMessageId("first"), message: { content: "First request" } },
    { type: "assistant", uuid: "first-output", message: { id: "first-api", content: [{ type: "text", text: "FIRST-PARTIAL" }] } },
    { type: "user", uuid: claudeNativeMessageId("second"), message: { content: "Second request" } },
    { type: "assistant", uuid: "second-output", message: { id: "second-api", content: [{ type: "text", text: "SECOND-OK" }] } }
  ].map(JSON.stringify).join("\n") + "\n");
  f.entry.nativeTurn.reset();
  const restored = await f.owner.read(f.entry, { messageId: "second", requestMessageIds: ["first", "second"] });
  assert.deepEqual(restored.messages.map(message => [message.text, message.requestMessageId]),
    [["FIRST-PARTIAL", "first"], ["SECOND-OK", "second"]]);
});

// A Temporary chat's Claude read after the record's native output cursor returns the messages from the cursor's on,
// naming each one's request among the read's request ids: the same messages at 50 turns as at 5,000. A cursor whose
// message is not at its settled place returns every message, so the scoped conversation reconciles in full.

/** Claude's saved history of `size` answered requests, `request-1` to `request-<size>`, as a cold read finds it. */
async function writeClaudeHistory(f, size) {
  const directory = path.join(f.context.workdir, "projects", f.context.workdir.replace(/[^a-zA-Z0-9]/gu, "-"));
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, `${f.conversationId}.jsonl`);
  const turn = index => [
    { type: "user", uuid: claudeNativeMessageId(`request-${index}`), message: { content: `Question ${index}` } },
    { type: "assistant", uuid: `answer-${index}`, message: { id: `api-${index}`, content: [{ type: "text", text: `Answer ${index}` }] } }
  ];
  await writeFile(file, Array.from({ length: size }, (_, index) => turn(index + 1)).flat().map(JSON.stringify).join("\n") + "\n");
  return { append: index => appendFile(file, turn(index).map(JSON.stringify).join("\n") + "\n") };
}

const claudeCursorAt = (messages, settled) => ({ settled, lastId: nativeOutputKey(messages[settled - 1]) });

test("a Claude read after the cursor returns the same messages at 50 turns as at 5,000, naming their requests", async t => {
  const returned = {};
  for (const size of [50, 5_000]) {
    const f = await publishedClaudeFixture(t);
    const history = await writeClaudeHistory(f, size);
    const whole = (await f.owner.read(f.entry, { messageId: `request-${size}` })).messages;
    assert.equal(whole.length, size);
    await history.append(size + 1);
    const read = await f.owner.read(f.entry, { messageId: `request-${size + 1}`, after: claudeCursorAt(whole, whole.length),
      requestMessageIds: [`request-${size}`, `request-${size + 1}`] });
    returned[size] = read.messages.length;
    assert.equal(read.fromCursor, true);
    assert.deepEqual(read.messages.map(message => [message.text, message.requestMessageId]),
      [[`Answer ${size}`, `request-${size}`], [`Answer ${size + 1}`, `request-${size + 1}`]]);
    assert.equal(read.admitted, true);
  }
  assert.deepEqual(returned[5_000], returned[50]);
});

test("a Claude reply after the cursor to a request the read does not name names none, so every request is read for it", async t => {
  const f = await publishedClaudeFixture(t);
  await writeClaudeHistory(f, 30);
  const whole = (await f.owner.read(f.entry, {})).messages;
  const read = await f.owner.read(f.entry, { after: claudeCursorAt(whole, 28), requestMessageIds: ["request-30"] });
  assert.deepEqual(read.messages.map(message => [message.text, message.requestMessageId]),
    [["Answer 28", ""], ["Answer 29", ""], ["Answer 30", "request-30"]]);
});

test("a Claude cursor whose message moved from its settled place, or a new conversation's empty one, returns every message", async t => {
  const f = await publishedClaudeFixture(t);
  await writeClaudeHistory(f, 30);
  const whole = (await f.owner.read(f.entry, {})).messages;
  // A message the cursor did not see came before its own: the cursor's message is one place later.
  const moved = await f.owner.read(f.entry, { after: { settled: 29, lastId: nativeOutputKey(whole[29]) } });
  assert.equal(moved.fromCursor, undefined);
  assert.equal(moved.messages.length, 30);
  const fresh = await f.owner.read(f.entry, { after: { settled: 0, lastId: "" } });
  assert.equal(fresh.fromCursor, undefined);
  assert.equal(fresh.messages.length, 30);
});

test("a Claude steer's tail after the cursor stays incomplete while it streams, names the steer, and keeps its identity once complete", async t => {
  const f = await publishedClaudeFixture(t);
  await writeClaudeHistory(f, 30);
  const whole = (await f.owner.read(f.entry, {})).messages;
  const after = claudeCursorAt(whole, whole.length);
  const reading = { messageId: "steer", after, requestMessageIds: ["next", "steer"] };
  await f.owner.startTurn(f.entry, { message: "Check the logs", messageId: "next", persistent: true });
  const native = f.entry.process;
  await native.options.onEvent({ type: "assistant", uuid: "looking", message: { id: "looking-api", stop_reason: "tool_use",
    content: [{ type: "text", text: "Looking at the logs." }] } });
  await f.owner.startTurn(f.entry, { message: "Only today's", messageId: "steer", steer: true });
  await native.options.onEvent({ type: "stream_event", event: { type: "message_start", message: { id: "steered-api" } } });
  await native.options.onEvent({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  await native.options.onEvent({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { text: "Today's logs are clean." } } });
  const during = await f.owner.read(f.entry, reading);
  assert.equal(during.fromCursor, true);
  assert.deepEqual(during.messages.slice(1).map(message => [message.text, message.complete, message.requestMessageId]),
    [["Looking at the logs.", true, "next"], ["Today's logs are clean.", false, "steer"]]);
  await native.options.onEvent({ type: "assistant", uuid: "steered", message: { id: "steered-api", stop_reason: "end_turn",
    content: [{ type: "text", text: "Today's logs are clean." }] } });
  await native.options.onEvent({ type: "result", subtype: "success", result: "Today's logs are clean." });
  const ended = await f.owner.read(f.entry, reading);
  assert.deepEqual(ended.messages.slice(1).map(message => [message.text, message.complete, message.requestMessageId]),
    [["Looking at the logs.", true, "next"], ["Today's logs are clean.", true, "steer"]]);
  assert.equal(nativeOutputKey(ended.messages[2]), nativeOutputKey(during.messages[2]), "the completed block keeps the identity the cursor compares");
});

// A person's Stop ends the turn as Esc does in Claude Code (owner, 2026-11-23).
// A Stop that also stopped the process ended a background Agent the person
// was waiting for.
test("a person's Stop ends Claude's turn and keeps its process, where a background task runs on and reports", async t => {
  const f = await publishedClaudeFixture(t);
  await f.send("stopped-request");
  await f.frame({ type: "stream_event", event: { type: "message_start", message: { id: "stopped-api" } } });
  await f.startTask("background-agent");
  const native = f.entry.process;
  assert.equal((await f.owner.interrupt(f.entry)).interrupted, true);
  assert.equal(f.behavior.requests.filter(request => request.subtype === "interrupt").length, 1,
    "Stop is Claude's own interrupt, once");
  assert.equal(native.stops, 0, "Stop does not stop the Claude process");
  assert.equal(f.entry.process, native);
  assert.deepEqual([f.entry.turn.state, f.entry.turn.active], ["interrupted", false]);
  assert.equal(f.entry.nativeTurn.read().backgroundTasks, 1, "The background agent still runs, and is counted");
  await f.frame({ type: "system", subtype: "task_updated", task_id: "background-agent", patch: { status: "running" } });
  assert.equal(f.entry.turn.active, false, "Its progress does not reopen the stopped turn");
  // Its report reaches the same process, and Claude answers it in a loop of its own.
  await f.frame({ type: "system", subtype: "task_notification", task_id: "background-agent", status: "completed" });
  await f.frame({ type: "user", uuid: "agent-report", origin: { kind: "task-notification" } });
  assert.equal(f.entry.turn.active, true);
  await f.frame({ type: "result", subtype: "success", result: "The background agent finished." });
  assert.deepEqual([f.entry.turn.state, f.entry.nativeTurn.read().backgroundTasks, native.stops], ["completed", 0, 0]);
});

test("a background task's report Claude starts right after the interrupted turn does not hold up the Stop", { timeout: 5_000 }, async t => {
  const f = await publishedClaudeFixture(t);
  await f.send("stopped-before-report");
  await f.frame({ type: "stream_event", event: { type: "message_start", message: { id: "stopped-api" } } });
  f.behavior.reportAfterInterrupt = true;
  const native = f.entry.process;
  await f.owner.interrupt(f.entry);
  // Waiting for the report's loop too would run out the Stop's time and stop the process.
  assert.equal(native.stops, 0, "Stop waits for the interrupted loop only");
  assert.equal(f.entry.turn.state, "interrupted");
  // Claude's answer to the report reopens the turn on the same process.
  await f.frame({ type: "assistant", uuid: "report-answer", message: { id: "report-api", stop_reason: "end_turn",
    content: [{ type: "text", text: "The agent's report is in." }] } });
  assert.equal(f.entry.turn.active, true);
  await f.frame({ type: "result", subtype: "success", result: "The agent's report is in." });
  assert.deepEqual([f.entry.turn.state, native.stops], ["completed", 0]);
});

for (const answer of ["never", "without ending the turn"]) test(`a Stop Claude does not answer in time stops the process instead, answered ${answer}`, { timeout: 5_000 }, async t => {
  const f = await publishedClaudeFixture(t);
  await f.send("unanswered-stop");
  await f.frame({ type: "stream_event", event: { type: "message_start", message: { id: "unanswered-api" } } });
  const native = f.entry.process;
  native.client.interrupt = answer === "never" ? () => new Promise(() => {}) : async () => ({});
  const deadlines = holdDeadlines(t, stopDeadlineMs);
  let timer;
  try {
    await Promise.race([deadlines.expire(f.owner.interrupt(f.entry)), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Stop waited on an interrupt Claude never answered")), 2_000);
    })]);
  } finally { clearTimeout(timer); }
  assert.equal(native.stops, 1, "The process stops when its interrupt does not end the turn");
  assert.equal(f.entry.process, null);
  assert.deepEqual([f.entry.turn.state, f.entry.turn.active], ["interrupted", false]);
});

test("a Stop withdraws a queued steer first, so Claude never runs it after the interrupted turn", async t => {
  const f = await publishedClaudeFixture(t);
  await f.send("running-request");
  await f.frame({ type: "stream_event", event: { type: "message_start", message: { id: "running-api" } } });
  f.queue();
  assert.equal((await f.send("queued-steer")).deliveryMode, "steer");
  const steer = claudeNativeMessageId("queued-steer");
  assert.deepEqual([...f.behavior.queued.keys()], [steer], "Claude holds the steer behind its running tool call");
  const native = f.entry.process;
  await f.owner.interrupt(f.entry);
  assert.deepEqual(f.behavior.requests.filter(request => ["cancel_async_message", "interrupt"].includes(request.subtype))
    .map(request => request.message_uuid || request.subtype), [steer, "interrupt"], "Withdrawn before the interrupt, in order on the pipe");
  assert.deepEqual(f.behavior.ran || [], [], "Claude's drain loop runs nothing after the Stop");
  assert.equal(native.stops, 0);
  assert.deepEqual([f.entry.turn.state, f.entry.nativeTurn.read().pendingCommands], ["interrupted", 0]);
});

// Auto routes the message after a Stop fresh, often from Junior to Senior: here
// the same model at a higher effort, which Claude applies to the running process.
test("after a Stop the next message goes to the same process, which switches selection in place", async t => {
  const f = await publishedClaudeFixture(t);
  f.behavior.selection = { model: "opus", effort: "medium" };
  await f.send("junior-request");
  const native = f.entry.process;
  await f.owner.interrupt(f.entry);
  f.behavior.selection = { model: "opus", effort: "high" };
  const before = f.behavior.requests.length;
  await f.send("senior-request");
  assert.equal(f.processes.length, 1, "No second Claude process");
  assert.equal(f.entry.process, native);
  assert.equal(native.stops, 0);
  assert.deepEqual(f.behavior.requests.slice(before).filter(request => ["apply_flag_settings", "set_model"].includes(request.subtype))
    .map(({ process, ...request }) => (assert.equal(process, native), request)), [
    { subtype: "apply_flag_settings", settings: { effortLevel: "high" } },
    { subtype: "set_model", model: "opus" }
  ]);
  assert.equal(f.behavior.nativeInputs.length, 2, "Both messages were written to the one process");
  assert.equal(f.entry.nativeTurn.read().active, true);
});

for (const savedFrame of [false, true]) test(`verified Claude Stop retains partial output for transcript reads, savedFrame=${savedFrame}`, async t => {
  const f = await publishedClaudeFixture(t);
  await f.send("stopped-request");
  await f.frame({ type: "stream_event", event: { type: "message_start", message: { id: "stopped-api" } } });
  await f.frame({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  await f.frame({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { text: "Already visible partial answer" } } });
  if (savedFrame) await f.frame({ type: "assistant", uuid: "stopped-output", message: { id: "stopped-api",
    content: [{ type: "text", text: "Already visible partial answer" }] } });
  // The control acknowledgement need not deliver a terminal generation frame
  // before the managed process is drained, as observed in the live Stop case.
  const native = f.entry.process;
  native.client.interrupt = async () => {};
  native.stop = async () => ({ scopeEmpty: false, exited: false });
  const deadlines = holdDeadlines(t, stopDeadlineMs);
  await deadlines.expire(assert.rejects(f.owner.interrupt(f.entry), { code: "claude_stop_unconfirmed" }));
  const unconfirmed = await f.owner.read(f.entry, { messageId: "stopped-request" });
  assert.equal(unconfirmed.messages.find(m => m.text === "Already visible partial answer").complete, false);
  native.stop = async () => ({ scopeEmpty: true, exited: true });
  await f.owner.interrupt(f.entry);
  const stopped = await f.owner.read(f.entry, { messageId: "stopped-request" });
  assert.equal(stopped.status, "interrupted");
  assert.equal(stopped.messages.length, 1, "Saved-frame and streaming aliases are one interrupted output");
  assert.deepEqual(stopped.messages.map(m => ({ text: m.text, role: m.role, complete: m.complete,
    requestMessageId: m.requestMessageId, outputId: m.outputId })), [{
    text: "Already visible partial answer", role: "commentary", complete: true,
    requestMessageId: "stopped-request", outputId: "claude_stopped-api_0"
  }]);
  assert.equal(f.final(), null, "An interrupted partial is never a completed answer receipt");
  await f.owner.interrupt(f.entry);
  assert.deepEqual((await f.owner.read(f.entry, { messageId: "stopped-request" })).messages, stopped.messages);
  const { readPersistentConversation, projectStoredPersistentConversation } = await import("../src/server/conversation/providers/scoped.js");
  const transcript = createConversationTranscript({ storage: createMemoryConversationStorage() });
  const store = Object.fromEntries(Object.entries(transcript).map(([name, operation]) =>
    [name, (scope, ...args) => operation(JSON.stringify([scope.sessionId, scope.conversationId]), ...args)]));
  store.readConversationStream = () => ({ messages: [] });
  const scope = { sessionId: "session", conversationId: "temporary" };
  await store.writeConversationUserMessage(scope, { messageId: "stopped-request", text: "Explain" });
  const options = { ...scope, store, context: {},
    record: { conversationId: "temporary", providerConversationId: f.conversationId, messageId: "stopped-request", status: "interrupted" },
    operations: { readConversation: (_sessionId, input) => f.owner.read(f.entry, input) },
    records: { input: (record, input) => ({ ...record, ...input }), save: async (_context, record, patch) => ({ ...record, ...patch }) },
    receipts: { persisted: () => true },
    projection: { context: context => context, messageScope: (_context, scope) => scope,
      message: message => message, messageMetadata: () => ({}), snapshot: value => value }, publish: async () => {}
  };
  await readPersistentConversation(options);
  await readPersistentConversation(options);
  f.entry.nativeTurn.reset();
  const restored = await projectStoredPersistentConversation(options);
  assert.deepEqual(restored.messages.map(m => [m.role, m.text]), [
    ["user", "Explain"], ["commentary", "Already visible partial answer"]
  ], "Canonical history retains exactly one interrupted partial after live state is gone");
});

for (const historyFirst of [true, false]) test(`stopped Claude output and late native history remain one output, historyFirst=${historyFirst}`, async t => {
  const f = await publishedClaudeFixture(t);
  await f.send("stopped-race");
  await f.frame({ type: "stream_event", event: { type: "message_start", message: { id: "race-api" } } });
  await f.frame({ type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } });
  await f.frame({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { text: "Already visible" } } });
  f.entry.process.client.interrupt = async () => {};
  const deadlines = holdDeadlines(t, stopDeadlineMs);
  await deadlines.expire(f.owner.interrupt(f.entry));
  const saveNative = async () => {
    const directory = path.join(f.context.workdir, "projects", f.context.workdir.replace(/[^a-zA-Z0-9]/gu, "-"));
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, `${f.conversationId}.jsonl`), [
      { type: "user", uuid: claudeNativeMessageId("stopped-race"), message: { content: "Explain" } },
      { type: "assistant", uuid: "race-saved", apiBlockIndex: 1,
        message: { id: "race-api", stop_reason: "end_turn", content: [{ type: "text", text: "Already visible, with later native text" }] } }
    ].map(JSON.stringify).join("\n") + "\n");
  };
  if (historyFirst) await saveNative();
  const read = await f.owner.read(f.entry, { messageId: "stopped-race" });
  assert.equal(read.messages.length, 1, "One native API block cannot become both a saved answer and a live partial");
  assert.equal(read.messages[0].role, "commentary");
  assert.equal(read.messages[0].outputId, "claude_race-api_1");
  assert.equal(read.messages[0].text, historyFirst ? "Already visible, with later native text" : "Already visible");
  assert.equal(f.final(), null);
  const { readPersistentConversation } = await import("../src/server/conversation/providers/scoped.js");
  const transcript = createConversationTranscript({ storage: createMemoryConversationStorage() });
  const store = Object.fromEntries(Object.entries(transcript).map(([name, operation]) =>
    [name, (scope, ...args) => operation(JSON.stringify([scope.sessionId, scope.conversationId]), ...args)]));
  store.readConversationStream = () => ({ messages: [] });
  const scope = { sessionId: "session", conversationId: "temporary" };
  await store.writeConversationUserMessage(scope, { messageId: "stopped-race", text: "Explain" });
  const options = { ...scope, store, context: {},
    record: { conversationId: "temporary", providerConversationId: f.conversationId, messageId: "stopped-race", status: "interrupted" },
    operations: { readConversation: (_sessionId, input) => f.owner.read(f.entry, input) },
    records: { input: (record, input) => ({ ...record, ...input }), save: async (_context, record, patch) => ({ ...record, ...patch }) },
    receipts: { persisted: () => true },
    projection: { context: context => context, messageScope: (_context, scope) => scope,
      message: message => message, messageMetadata: () => ({}), snapshot: value => value }, publish: async () => {}
  };
  await readPersistentConversation(options);
  if (!historyFirst) await saveNative();
  await readPersistentConversation(options);
  f.entry.nativeTurn.reset();
  await readPersistentConversation(options);
  const turns = await store.readConversationLog(scope);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].assistant, null, "Reload cannot promote an already retained interruption into an answer");
  assert.equal(turns[0].commentary.length, 1, "Later native identity cannot duplicate the saved output");
  assert.equal(turns[0].commentary[0].text, read.messages[0].text);
});

// Claude 2.1.289 folds internal commands into the outer turn. Their lifecycle
// completes before result; the original input's completion follows result.
for (const background of [false, true]) test(`folded native command cannot strand its outer input, background=${background}`, async () => {
  const { turn, send, events } = fixture();
  await send();
  const outer = claudeNativeMessageId("first");
  await turn.receive({ type: "command_lifecycle", command_uuid: outer, state: "started" });
  if (background) await turn.receive({ type: "system", subtype: "task_started", task_id: "background" });
  await turn.receive({ type: "command_lifecycle", command_uuid: "internal-notification", state: "started" });
  await turn.receive({ type: "command_lifecycle", command_uuid: "internal-notification", state: "completed" });
  assert.equal(turn.read().active, true, "A folded command's completion does not complete its outer generation");
  await turn.receive({ type: "result", subtype: "success", result: "Done" });
  await turn.receive({ type: "command_lifecycle", command_uuid: outer, state: "completed" });
  assert.equal(turn.read().pendingCommands, 0);
  assert.equal(turn.read().active, background);
  if (background) {
    await turn.receive({ type: "system", subtype: "task_notification", task_id: "background", status: "completed" });
    assert.equal(turn.read().active, true, "The main model still needs to consume the worker result");
    await turn.receive({ type: "result", subtype: "success", result: "Worker checked" });
  }
  assert.equal(turn.read().status, "completed");
  assert.equal(events.filter(event => event.type === "settled").length, 1);
});

test("a steer queued during the final reply runs next; neither that result nor folded work settles it", async () => {
  const { turn, send, client, events } = fixture();
  client.interrupt = async () => assert.fail("A mid-turn message never interrupts");
  client.send = async (_message, input) => {
    await turn.receive({ type: "command_lifecycle", command_uuid: input.messageId, state: "queued" });
  };
  const first = claudeNativeMessageId("first");
  const goal = claudeNativeMessageId("goal");
  await send();
  await turn.receive({ type: "command_lifecycle", command_uuid: first, state: "started" });
  await turn.receive({ type: "user", uuid: first });
  await turn.receive({ type: "command_lifecycle", command_uuid: "internal-notification", state: "started" });
  await turn.receive({ type: "command_lifecycle", command_uuid: "internal-notification", state: "completed" });
  await turn.receive({ type: "assistant", uuid: "story", message: { id: "story-api", stop_reason: "end_turn", content: [{ type: "text", text: "Story" }] } });
  await turn.prepareSteering();
  await send("goal");
  // Captured 2.1.307 order when input arrives after the last model request.
  await turn.receive({ type: "result", subtype: "success", terminal_reason: "completed", result: "Story" });
  await turn.receive({ type: "command_lifecycle", command_uuid: first, state: "completed" });
  assert.equal(turn.read().active, true, "The queued input still needs its own run");
  await turn.receive({ type: "command_lifecycle", command_uuid: goal, state: "started" });
  await turn.receive({ type: "user", uuid: goal });
  await turn.receive({ type: "assistant", uuid: "goal-answer", message: { id: "goal-api", stop_reason: "end_turn", content: [{ type: "text", text: "Goal accepted" }] } });
  await turn.receive({ type: "result", subtype: "success", terminal_reason: "completed", result: "Goal accepted" });
  await turn.receive({ type: "command_lifecycle", command_uuid: goal, state: "completed" });
  assert.equal(turn.read().pendingCommands, 0);
  assert.deepEqual([turn.read().status, turn.read().text], ["completed", "Goal accepted"]);
  assert.equal(events.filter(event => event.type === "settled").length, 1);
});

test("late input completion cannot settle a newer native continuation", async () => {
  const { turn, send } = fixture();
  await send();
  await turn.receive({ type: "result", subtype: "success", result: "First answer" });
  await turn.receive({ type: "command_lifecycle", command_uuid: "native-successor", state: "started" });
  await turn.receive({ type: "command_lifecycle", command_uuid: claudeNativeMessageId("first"), state: "completed" });
  assert.equal(turn.read().active, true);
  await turn.receive({ type: "result", subtype: "success", result: "Successor answer" });
  assert.equal(turn.read().status, "completed");
});

test("Claude native follow-ups reactivate a completed turn without admitting another human message", async () => {
  for (const start of [
    { type: "user", uuid: "notification", origin: { kind: "task-notification" } },
    { type: "stream_event", event: { type: "message_start", message: { id: "continued-message" } } },
    { type: "assistant", uuid: "continued-answer", message: { content: [{ type: "text", text: "Still working" }] } }
  ]) {
    const { turn, send, events } = fixture();
    await send();
    await turn.receive({ type: "result", subtype: "success", result: "Background work launched" });
    assert.equal(turn.read().active, false);
    const admitted = events.filter(event => event.type === "admitted").length;
    await turn.receive(start);
    assert.equal(turn.read().active, true);
    assert.equal(turn.read().status, "inProgress");
    assert.equal(turn.read().text, "");
    assert.equal(events.filter(event => event.type === "continued").length, 1);
    assert.equal(events.filter(event => event.type === "admitted").length, admitted);
    await turn.receive({ type: "system", subtype: "status", status: null });
    assert.equal(turn.read().active, true, "The previous result cannot complete the follow-up");
    await turn.receive({ type: "result", subtype: "success", result: "Background work finished" });
    assert.equal(turn.read().active, false);
    assert.equal(turn.read().text, "Background work finished");
    turn.stop();
    await turn.receive(start);
    assert.equal(turn.read().active, false, "Late native frames cannot restart stopped work");
  }
});

test("Claude authoritative task snapshots repair membership and ignore ambient work", async () => {
  const { turn, send, events } = fixture();
  await send();
  await turn.receive({ type: "system", subtype: "task_started", task_id: "missed-completion", task_type: "local_agent" });
  await turn.receive({ type: "system", subtype: "background_tasks_changed", tasks: [
    { task_id: "build", task_type: "local_bash" }, { task_id: "remote", task_type: "remote_agent" },
    { task_id: "watcher", task_type: "local_bash", ambient: true }
  ] });
  assert.equal(turn.read().backgroundTasks, 2);
  await turn.receive({ type: "result", subtype: "success", result: "Launched" });
  assert.equal(turn.read().active, true);
  await turn.receive({ type: "system", subtype: "background_tasks_changed", tasks: [
    { task_id: "watcher", task_type: "local_bash", ambient: true }
  ] });
  assert.equal(turn.read().active, true);
  await turn.receive({ type: "result", subtype: "success", result: "Background work checked" });
  assert.equal(turn.read().active, false);
  await turn.receive({ type: "system", subtype: "status", status: null });
  await turn.receive({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  assert.equal(events.filter(event => event.type === "settled").length, 1);
  await turn.receive({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "late", task_type: "local_bash" }] });
  assert.equal(turn.read().active, true, "A later task snapshot restores the working state");
  await turn.receive({ type: "system", subtype: "task_updated", task_id: "late", patch: { status: "completed" } });
  assert.equal(turn.read().active, true);
  await turn.receive({ type: "result", subtype: "success", result: "Late worker checked" });
  assert.equal(turn.read().active, false);
});

test("Claude reports a final reply that waits only for background tasks as the background phase", async () => {
  const { turn, send, events } = fixture();
  const phases = () => events.filter(event => event.type === "phase").map(event => event.phase);
  await send();
  await turn.receive({ type: "system", subtype: "task_started", task_id: "build", task_type: "local_bash" });
  await turn.receive({ type: "system", subtype: "task_started", task_id: "helper", task_type: "local_bash" });
  await turn.receive({ type: "result", subtype: "success", result: "Started" });
  assert.deepEqual([turn.read().active, turn.read().phase], [true, "background"]);
  await turn.receive({ type: "system", subtype: "status", status: null });
  assert.equal(turn.read().phase, "background", "An idle status keeps the background wait");
  await turn.receive({ type: "system", subtype: "task_notification", task_id: "build", status: "completed" });
  assert.equal(turn.read().phase, "", "A finished task means Claude is working on it again");
  await turn.receive({ type: "stream_event", event: { type: "message_start", message: { id: "report" } } });
  await turn.receive({ type: "result", subtype: "success", result: "Report" });
  assert.deepEqual([turn.read().active, turn.read().phase, turn.read().text], [true, "background", "Report"]);
  // A killed task is not answered: the finished turn settles with its result,
  // and an answer Claude still writes reopens it.
  await turn.receive({ type: "system", subtype: "task_notification", task_id: "helper", status: "killed" });
  assert.deepEqual([turn.read().active, turn.read().phase, turn.read().status], [false, "", "completed"]);
  await turn.receive({ type: "user", uuid: "notice", origin: { kind: "task-notification" } });
  assert.deepEqual([turn.read().active, turn.read().phase], [true, ""]);
  await turn.receive({ type: "result", subtype: "success", result: "Helper stopped" });
  assert.deepEqual([turn.read().active, turn.read().phase], [false, ""]);
  assert.deepEqual(phases(), ["background", "", "background"]);
});

test("Claude can steer background-only work without waiting for an already completed generation", async () => {
  const { turn, send, client } = fixture();
  await send();
  await turn.receive({ type: "system", subtype: "task_started", task_id: "build", task_type: "local_bash" });
  await turn.receive({ type: "result", subtype: "success", result: "Build started" });
  client.interrupt = () => assert.fail("There is no active generation to interrupt");
  await turn.prepareSteering();
  await send("follow-up");
  await turn.receive({ type: "system", subtype: "task_notification", task_id: "build", status: "completed" });
  assert.equal(turn.read().active, true, "The new human input still needs its own result");
  await turn.receive({ type: "result", subtype: "success", result: "Revised answer" });
  assert.equal(turn.read().status, "completed");
});

test("interruption does not claim process exit or complete work on a control acknowledgement", async () => {
  const { turn, send, client, events } = fixture();
  await send();
  await turn.receive({ type: "system", subtype: "status", status: "compacting" });
  await turn.interrupt(client);
  await turn.receive({ type: "result", subtype: "success", terminal_reason: "aborted_tools", result: "" });
  assert.equal(turn.read().active, true);
  assert.equal(events.some(event => event.type === "settled"), false);
  turn.stop("Owned process scope drained.");
  assert.equal(turn.read().active, false);
  assert.equal(turn.read().phase, "");
  assert.equal(turn.read().status, "interrupted");
  turn.begin({ id: "next" });
  await send("next");
  await turn.receive({ type: "result", subtype: "success", result: "Resumed" });
  assert.equal(turn.read().text, "Resumed");
});

test("Claude steering survives background completion while the follow-up is being prepared", async () => {
  const { turn, send, client, events } = fixture();
  await send();
  await turn.receive({ type: "system", subtype: "task_started", task_id: "build", task_type: "local_bash" });
  await turn.receive({ type: "result", subtype: "success", result: "Build started" });
  client.interrupt = () => assert.fail("The generation has already completed");
  await turn.prepareSteering();
  await turn.receive({ type: "system", subtype: "task_notification", task_id: "build", status: "completed" });
  assert.equal(events.some(event => event.type === "settled"), false, "The reserved steering input still needs admission");
  await send("follow-up");
  await turn.receive({ type: "result", subtype: "success", result: "Revised answer" });
  assert.equal(turn.read().status, "completed");
  assert.equal(turn.read().text, "Revised answer");
});

// A turn whose host holds one publication, as its storage or checkpoint does,
// so the test can steer, stop or replace the turn while a frame waits on it.
function heldPublicationFixture() {
  const events = [];
  let hold = null;
  const turn = createClaudeConversationTurn({ conversationId: "native-session", async onEvent(event) {
    events.push(event);
    if (!hold?.matches(event)) return;
    const current = hold;
    hold = null;
    current.entered.resolve(event);
    await current.release.promise;
  } });
  const client = { async send() {}, async interrupt() {} };
  function holdAt(matches) {
    hold = { matches, entered: Promise.withResolvers(), release: Promise.withResolvers() };
    return hold;
  }
  async function deliver(id, options = {}) {
    const uuid = claudeNativeMessageId(id);
    const sending = turn.send(client, id, { messageId: uuid, accept: async () => {}, ...options });
    await turn.receive({ type: "command_lifecycle", command_uuid: uuid, state: "queued" });
    await sending;
    await turn.receive({ type: "command_lifecycle", command_uuid: uuid, state: "started" });
  }
  turn.begin({ id: "turn-1" });
  return { turn, events, holdAt, deliver };
}

test("a steer prepared while a background-only result is being published neither breaks that frame nor settles the turn with it", async () => {
  const f = heldPublicationFixture();
  await f.deliver("first");
  await f.turn.receive({ type: "system", subtype: "task_started", task_id: "build", task_type: "local_bash" });
  const held = f.holdAt(event => event.type === "phase" && event.phase === "background");
  const receiving = f.turn.receive({ type: "result", subtype: "success", result: "Build started" });
  await held.entered.promise;
  // A person's message arrives while the host is still saving the background phase.
  await f.turn.prepareSteering();
  held.release.resolve();
  await receiving;
  assert.deepEqual([f.turn.read().active, f.turn.read().phase], [true, "background"]);
  assert.equal(f.events.some(event => event.type === "settled"), false, "The steer owns this turn's completion now");
  await f.deliver("steer", { steer: true });
  await f.turn.receive({ type: "system", subtype: "task_notification", task_id: "build", status: "completed" });
  assert.equal(f.turn.read().active, true);
  await f.turn.receive({ type: "result", subtype: "success", result: "Steered answer" });
  assert.deepEqual([f.turn.read().active, f.turn.read().status, f.turn.read().text], [false, "completed", "Steered answer"]);
  assert.equal(f.events.filter(event => event.type === "settled").length, 1);
});

for (const [name, setup, frame, matches] of [
  ["a background task's native event", [], { type: "system", subtype: "task_started", task_id: "late", task_type: "local_bash" },
    event => event.type === "provider-event"],
  ["a background-only result's phase", [{ type: "system", subtype: "task_started", task_id: "build", task_type: "local_bash" }],
    { type: "result", subtype: "success", result: "Build started" }, event => event.type === "phase"],
  ["an answer's first block", [], { type: "assistant", uuid: "old-answer", message: { content: [
    { type: "text", text: "Old one" }, { type: "text", text: "Old two" }] } }, event => event.type === "message"],
  ["a final answer's first flushed block", [], { type: "assistant", uuid: "old-final", message: { id: "old-api", stop_reason: "end_turn",
    content: [{ type: "text", text: "Old one" }, { type: "text", text: "Old two" }] } }, event => event.type === "message"]
]) test(`a frame resuming after Stop and the next turn's start leaves that turn alone: ${name}`, async () => {
  const f = heldPublicationFixture();
  await f.deliver("first");
  for (const earlier of setup) await f.turn.receive(earlier);
  const held = f.holdAt(matches);
  const receiving = f.turn.receive(frame);
  await held.entered.promise;
  // The host stops this turn and begins the next one while the frame waits.
  f.turn.stop("Stopped.");
  f.turn.begin({ id: "turn-2" });
  const begun = f.events.length;
  held.release.resolve();
  await receiving;
  assert.deepEqual(f.events.slice(begun), [], "Nothing of the stopped turn is published into the next one");
  const next = f.turn.read();
  assert.deepEqual([next.turnId, next.active, next.status, next.text, next.phase, next.messages, next.pendingCommands, next.backgroundTasks],
    ["turn-2", true, "inProgress", "", "", [], 0, 0]);
  await f.deliver("next");
  await f.turn.receive({ type: "result", subtype: "success", result: "Next answer" });
  assert.deepEqual([f.turn.read().active, f.turn.read().status, f.turn.read().text], [false, "completed", "Next answer"]);
});

// Claude's frames for a turn that answers at once, and for one that starts a
// build in the background, answers, and answers again once the build is done.
const claudeTurnScripts = {
  foreground: first => [
    { type: "assistant", uuid: "answer", message: { id: "answer-api", stop_reason: "end_turn", content: [{ type: "text", text: "Done" }] } },
    { type: "result", subtype: "success", result: "Done" },
    { type: "command_lifecycle", command_uuid: first, state: "completed" }
  ],
  background: first => [
    { type: "system", subtype: "task_started", task_id: "build", task_type: "local_bash" },
    { type: "assistant", uuid: "started", message: { id: "started-api", stop_reason: "end_turn", content: [{ type: "text", text: "Build started" }] } },
    { type: "result", subtype: "success", result: "Build started" },
    { type: "system", subtype: "status", status: null },
    { type: "system", subtype: "task_notification", task_id: "build", status: "completed" },
    { type: "user", uuid: "build-notice", origin: { kind: "task-notification" } },
    { type: "assistant", uuid: "passed", message: { id: "passed-api", stop_reason: "end_turn", content: [{ type: "text", text: "Build passed" }] } },
    { type: "result", subtype: "success", result: "Build passed" },
    { type: "command_lifecycle", command_uuid: first, state: "completed" }
  ]
};

for (const [script, frames] of Object.entries(claudeTurnScripts)) test(`a steer, Stop, interruption or the next turn inside any of a Claude turn's host waits breaks nothing: ${script}`, async () => {
  const waits = await exploreHostWaits(async ({ intervention, wait }) => {
    const events = [];
    const messages = [];
    const client = { async send() {}, async interrupt() {} };
    let reader = { open: true };
    let superseded = null;
    let steer = null;
    // Only the script's waits are explored; the checks after it make none.
    let exploring = true;
    const turn = createClaudeConversationTurn({ conversationId: "native-session", async onEvent(event) {
      events.push(event);
      if (exploring) await wait(event.type, intervene);
    } });
    function send(id, options = {}) {
      const uuid = claudeNativeMessageId(id);
      const settled = turn.send(client, id, { messageId: uuid, ...options,
        accept: async () => { if (exploring) await wait("accept", intervene); } })
        .then(() => ({ id, delivered: true }), error => ({ id, error }));
      messages.push(settled);
      return { uuid, settled };
    }
    // The process's reader: once the host stops the process, it hands over no more frames.
    const feed = async (frame, from = reader) => { if (from.open) await turn.receive(frame); };
    async function intervene() {
      if (intervention === "steer") {
        try { await turn.prepareSteering(); }
        catch (error) { messages.push(Promise.resolve({ id: "steer", error })); return; }
        steer = send("steer", { steer: true });
        return;
      }
      if (intervention === "interrupt") await turn.interrupt(client);
      reader.open = false;
      turn.stop("Stopped.");
      if (intervention === "next turn") turn.begin({ id: "turn-2" });
      superseded = events.length;
    }
    turn.begin({ id: "turn-1" });
    const first = send("first");
    await feed({ type: "command_lifecycle", command_uuid: first.uuid, state: "queued" });
    await feed({ type: "command_lifecycle", command_uuid: first.uuid, state: "started" });
    for (const frame of frames(first.uuid)) await feed(frame);
    exploring = false;
    if (superseded !== null) {
      assert.deepEqual(events.slice(superseded), [], "A stopped turn publishes nothing more");
      if (intervention === "next turn") {
        const next = turn.read();
        assert.deepEqual([next.turnId, next.active, next.text, next.phase, next.messages, next.pendingCommands, next.backgroundTasks],
          ["turn-2", true, "", "", [], 0, 0], "The next turn starts clean");
      }
    }
    if (steer) {
      await feed({ type: "command_lifecycle", command_uuid: steer.uuid, state: "queued" });
      await feed({ type: "command_lifecycle", command_uuid: steer.uuid, state: "started" });
      await feed({ type: "result", subtype: "success", result: "Steered answer" });
      assert.deepEqual([turn.read().active, turn.read().status, turn.read().text], [false, "completed", "Steered answer"]);
    }
    // Every message is delivered, or refused with Claude's own reason.
    for (const outcome of await Promise.all(messages)) {
      if (outcome.error) assert.ok(outcome.error.code || outcome.error.delivery, `${outcome.id}: ${outcome.error.stack}`);
    }
    // The next message always works.
    reader = { open: true };
    if (!turn.read().active) turn.begin({ id: "turn-last" });
    const last = send("last");
    await feed({ type: "command_lifecycle", command_uuid: last.uuid, state: "queued" });
    await feed({ type: "command_lifecycle", command_uuid: last.uuid, state: "started" });
    await feed({ type: "result", subtype: "success", result: "Last answer" });
    assert.deepEqual(await last.settled, { id: "last", delivered: true });
    assert.deepEqual([turn.read().active, turn.read().status, turn.read().text], [false, "completed", "Last answer"]);
  }, ["steer", "stop", "interrupt", "next turn"]);
  assert.ok(waits.includes("accept") && waits.includes("settled") && waits.includes(script === "background" ? "phase" : "message"), waits.join());
});

test("lost acknowledgement stays uncertain and stop rejects pending admission", async () => {
  const { turn, client, send } = fixture();
  client.send = async () => {};
  await assert.rejects(send("timeout", { timeoutMs: 5 }), error => error.delivery === "uncertain");
  const pending = send("stopped");
  turn.stop("Connection lost.");
  await assert.rejects(pending, /Connection lost/);
  assert.equal(turn.read().pendingCommands, 0);
  await turn.receive({ type: "result", subtype: "success", result: "Late reply" });
  assert.equal(turn.read().text, "");
});

test("storage failure rejects admission and a slow acknowledged write is not a native timeout", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { turn, send } = fixture();
  const writing = Promise.withResolvers();
  const written = Promise.withResolvers();
  let outcome = "pending";
  const slow = send("slow", { timeoutMs: 5, accept: () => { writing.resolve(); return written.promise; } })
    .then(() => { outcome = "delivered"; }, error => { outcome = error; });
  await writing.promise;
  // The acknowledged message's storage write outlasts Claude's 5 ms window three times over.
  t.mock.timers.tick(15);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome, "pending", "The window does not end a write Claude already acknowledged");
  written.resolve();
  await slow;
  assert.equal(outcome, "delivered");
  await assert.rejects(send("failed", { accept: async () => { throw new Error("Storage offline"); } }), /Storage offline/);
  turn.stop();
});

test("native session identity and helper output bounds are enforced without truncating answers", async () => {
  const { turn, send } = fixture();
  await assert.rejects(turn.receive({ type: "user", session_id: "another-session" }), /different conversation id/);
  turn.stop();
  turn.begin({ id: "bounded", maxOutputCharacters: 5 });
  await send();
  await turn.receive({ type: "assistant", uuid: "reasoning", message: { content: [{ type: "thinking", thinking: "Longer reasoning summary" }] } });
  await assert.rejects(turn.receive({ type: "assistant", uuid: "answer", message: { content: [{ type: "text", text: "Too long" }] } }), /size limit/);
  await assert.rejects(turn.receive({ type: "result", subtype: "success", structured_output: { text: "Too long" } }), /size limit/);
  turn.stop();
});

test("a native error result is failure information rather than an assistant answer", async () => {
  const { turn, send, events } = fixture();
  await send();
  await turn.receive({ type: "result", subtype: "error_during_execution", is_error: true, result: "The model connection failed." });
  assert.equal(turn.read().status, "failed");
  assert.equal(turn.read().error, "The model connection failed.");
  assert.equal(turn.read().text, "");
  assert.equal(events.some(event => event.type === "message"), false);
});

test("a turn whose account signed out ends at once with the not-connected message", async () => {
  const { turn, send } = fixture();
  await send();
  // Claude Code's own answer when its credentials were removed under it.
  await turn.receive({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" });
  assert.equal(turn.read().active, false);
  assert.equal(turn.read().status, "failed");
  assert.equal(turn.read().error, "Claude isn't connected. Sign in to Claude, then send your message again.");
});

function renewalFixture() {
  const input = { clientMessageId: "renewal-operation", prompt: "Approved prompt", timeoutMs: 100 };
  const uuid = claudeNativeMessageId(input.clientMessageId);
  const events = [];
  const history = { userIds: [], messages: [] };
  const state = { id: "exact-native-conversation", lastMessageId: "", turn: null, process: null };
  const conversation = {
    state,
    turnActive: () => Boolean(state.turn?.active),
    async readHistory() { events.push("history"); return history; },
    async send(value, options) {
      events.push(["send", value, options]);
      state.lastMessageId = uuid;
      state.turn = { id: uuid, active: true };
    },
    async wait(value) { events.push(["wait", value]); return { status: "completed", text: "Finished", threadId: state.id, turnId: uuid }; },
    async stop(reason) { events.push(["stop", reason]); return { exited: true }; }
  };
  return { input, uuid, events, history, state, conversation };
}

test("renewal recovers the exact accepted native answer without another dispatch and closes before returning", async () => {
  const f = renewalFixture();
  f.state.turn = { id: f.uuid, state: "completed", active: false };
  f.history.userIds.push(f.uuid);
  f.history.messages.push({ userId: "other", role: "assistant", text: "Unrelated" },
    { userId: f.uuid, role: "thinking", text: "Private reasoning" },
    { userId: f.uuid, role: "assistant", text: "First" }, { userId: f.uuid, role: "assistant", text: "Second" });
  const result = await runClaudeRenewalTurn(f.conversation, f.input);
  assert.deepEqual(result, { text: "First\nSecond", threadId: f.state.id, turnId: f.uuid, reconciled: true,
    clientMessageId: f.input.clientMessageId, freshThread: false, processExitProof: { exited: true } });
  assert.deepEqual(f.events, ["history", ["stop", undefined]]);
});

test("renewal never treats partial or unrelated accepted output as completed", async () => {
  for (const state of ["active", "failed", "interrupted", "completed"]) {
    const f = renewalFixture();
    f.history.userIds.push(f.uuid);
    f.history.messages.push({ userId: f.uuid, role: "assistant", text: "A plausible but unconfirmed answer" });
    f.state.turn = { id: state === "completed" ? "other-turn" : f.uuid, state, active: state === "active" };
    await assert.rejects(runClaudeRenewalTurn(f.conversation, f.input), error =>
      error.code === "assistant_claude_turn_unreadable" && error.details.inputAccepted === true);
    assert.deepEqual(f.events.map(event => Array.isArray(event) ? event[0] : event), ["history", "stop"]);
  }
});

test("renewal joins an accepted running turn before stopping without resubmitting", async () => {
  const f = renewalFixture();
  f.history.userIds.push(f.uuid);
  f.state.turn = { id: f.uuid, state: "active", active: true };
  f.state.process = {};
  const result = await runClaudeRenewalTurn(f.conversation, f.input);
  assert.equal(result.text, "Finished");
  assert.deepEqual(f.events, ["history", ["wait", { conversationId: f.state.id, timeoutMs: 100 }], ["stop", undefined]]);
});

test("renewal refuses changed or unrelated successor history before native work and never resends unreadable accepted input", async () => {
  const f = renewalFixture();
  await assert.rejects(runClaudeRenewalTurn(f.conversation, { ...f.input, expectedThreadId: "different" }), /expected native history/);
  await assert.rejects(runClaudeRenewalTurn(f.conversation, { ...f.input, requireFreshHistory: true,
    forbiddenThreadId: f.state.id }), /expected native history/);
  assert.deepEqual(f.events, []);
  f.history.userIds.push("unrelated");
  await assert.rejects(runClaudeRenewalTurn(f.conversation, { ...f.input, requireFreshHistory: true }), /unrelated messages/);
  assert.deepEqual(f.events, ["history"]);
  f.history.userIds.splice(0, 1, f.uuid);
  await assert.rejects(runClaudeRenewalTurn(f.conversation, f.input), error => {
    assert.equal(error.code, "assistant_claude_turn_unreadable");
    assert.deepEqual(error.details, { clientMessageId: f.input.clientMessageId, inputAccepted: true,
      threadId: f.state.id, turnId: f.uuid });
    return true;
  });
  assert.equal(f.events.some(event => event[0] === "send"), false);
  assert.match(f.events.at(-1)[1], /will not be submitted again/);
});

test("renewal refuses while another turn runs, and refuses an accepted turn it cannot confirm or read, sending nothing", async () => {
  const busy = renewalFixture();
  busy.state.turn = { id: "person-turn", state: "active", active: true };
  busy.state.process = {};
  await assert.rejects(runClaudeRenewalTurn(busy.conversation, busy.input), { code: "conversation_claude_renewal_turn_active",
    message: "Stop the current turn before renewing this conversation." });
  assert.deepEqual(busy.events, ["history", ["stop", "Stop the current turn before renewing this conversation."]]);
  assert.equal(busy.state.lastMessageId, "", "the renewal prompt is never sent");

  const unconfirmed = renewalFixture();
  unconfirmed.history.userIds.push(unconfirmed.uuid);
  unconfirmed.history.messages.push({ userId: unconfirmed.uuid, role: "assistant", text: "Unconfirmed" });
  await assert.rejects(runClaudeRenewalTurn(unconfirmed.conversation, unconfirmed.input), { code: "assistant_claude_turn_unreadable",
    message: "The accepted Claude renewal turn has no confirmed completion; it will not be submitted again." });

  const unreadable = renewalFixture();
  unreadable.state.turn = { id: unreadable.uuid, state: "completed", active: false };
  unreadable.history.userIds.push(unreadable.uuid);
  unreadable.history.messages.push({ userId: unreadable.uuid, role: "thinking", text: "Private reasoning" },
    { userId: "other", role: "assistant", text: "Another turn's answer" });
  await assert.rejects(runClaudeRenewalTurn(unreadable.conversation, unreadable.input, { unreadableCode: "renewal_unreadable" }), {
    code: "renewal_unreadable", message: "The accepted Claude renewal turn has no readable result; it will not be submitted again.",
    details: { clientMessageId: unreadable.input.clientMessageId, inputAccepted: true, threadId: unreadable.state.id, turnId: unreadable.uuid } });
  for (const f of [unconfirmed, unreadable]) assert.equal(f.events.some(event => event[0] === "send" || event[0] === "wait"), false);
});

test("a refusal hands the caller's createError its message and its own code", async () => {
  const createError = (message, { code }) => Object.assign(new Error(message), { code, builtByCaller: true });
  const f = renewalFixture();
  await assert.rejects(runClaudeRenewalTurn(f.conversation, { ...f.input, expectedThreadId: "different" }, { createError }),
    { message: /expected native history/, code: "conversation_claude_renewal_history_mismatch", builtByCaller: true });
  f.history.userIds.push("unrelated");
  await assert.rejects(runClaudeRenewalTurn(f.conversation, { ...f.input, requireFreshHistory: true }, { createError }),
    { message: /unrelated messages/, code: "conversation_claude_renewal_unrelated_history", builtByCaller: true });
  const state = { process: {}, turn: { active: true }, completion: Promise.withResolvers() };
  await assert.rejects(waitForClaudeConversationTurn({ state, turnActive: () => true, async interrupt() {} }, {}, { defaultTimeoutMs: 5, createError }),
    { message: /within the time limit/, code: "conversation_claude_turn_timeout", builtByCaller: true });
});

test("renewal dispatches once with the original schema and waits before confirmed cleanup", async () => {
  const f = renewalFixture();
  const outputSchema = { type: "object" };
  const result = await runClaudeRenewalTurn(f.conversation, { ...f.input, outputSchema, requireFreshHistory: true });
  assert.equal(result.freshThread, true);
  assert.deepEqual(f.events, ["history", ["send", { message: f.input.prompt,
    messageId: f.input.clientMessageId, outputSchema }, { renewal: true }],
  ["wait", { conversationId: f.state.id, timeoutMs: 100 }], ["stop", undefined]]);
  assert.deepEqual(result.processExitProof, { exited: true });
});

test("renewal preserves acceptance evidence and retries cleanup when the successful turn's close fails", async () => {
  const f = renewalFixture();
  const problem = Object.assign(new Error("Exit proof unavailable"), { details: { retained: true } });
  let stops = 0;
  f.conversation.stop = async reason => {
    f.events.push(["stop", reason]);
    if (++stops === 1) throw problem;
    return { exited: true };
  };
  await assert.rejects(runClaudeRenewalTurn(f.conversation, f.input, { acceptedField: "handoverPromptAccepted" }), error => {
    assert.equal(error, problem);
    assert.deepEqual(error.details, { retained: true, clientMessageId: f.input.clientMessageId,
      handoverPromptAccepted: true, threadId: f.state.id, turnId: f.uuid });
    return true;
  });
  assert.equal(f.events.filter(event => event[0] === "send").length, 1);
  assert.deepEqual(f.events.slice(-2), [["stop", undefined], ["stop", problem.message]]);
});

test("wait cleans up a restored execution before reading saved output and keeps the existing completion on success", async () => {
  const events = [];
  const state = { executionId: "owned-process", process: null, turn: { active: false } };
  const saved = { text: "Saved output", status: "completed" };
  const conversation = { state, turnActive: () => false,
    async stop(reason) { events.push(["stop", reason]); },
    async read(input) { events.push(["read", input]); return saved; },
    async interrupt() { events.push("interrupt"); }
  };
  const input = { messageId: "accepted" };
  assert.equal(await waitForClaudeConversationTurn(conversation, input), saved);
  assert.deepEqual(events, [["stop", "Claude was interrupted when the application disconnected."], ["read", input]]);
  state.process = {};
  state.turn.active = true;
  state.completion = Promise.withResolvers();
  const controller = new AbortController();
  const waiting = waitForClaudeConversationTurn(conversation, {}, { signal: controller.signal, defaultTimeoutMs: Infinity });
  state.completion.resolve(saved);
  assert.equal(await waiting, saved);
  controller.abort();
  assert.equal(events.includes("interrupt"), false, "Completed waits remove their abort listener");
});

test("wait interrupts on its bounded timeout or caller abort without replacing the conversation completion", async () => {
  let interrupts = 0;
  const state = { process: {}, turn: { active: true }, completion: Promise.withResolvers() };
  const conversation = { state, turnActive: () => true, async interrupt() { interrupts++; } };
  await assert.rejects(waitForClaudeConversationTurn(conversation, { timeoutMs: 10_000 }, { maximumTimeoutMs: 5 }), /within the time limit/);
  assert.equal(interrupts, 1);
  const controller = new AbortController();
  conversation.interrupt = async () => { interrupts++; state.completion.resolve({ status: "interrupted" }); };
  const waiting = waitForClaudeConversationTurn(conversation, {}, { signal: controller.signal, defaultTimeoutMs: Infinity });
  controller.abort();
  assert.deepEqual(await waiting, { status: "interrupted" });
  assert.equal(interrupts, 2);
});

test("Claude split completions retain exact output identity until the message role is known", async () => {
  const { turn, events, send } = fixture();
  await send();
  await turn.receive({ type: "stream_event", event: { type: "message_start", message: { id: "same-api-message" } } });
  for (const [index, block] of [
    { type: "thinking", thinking: "The reasoning." }, { type: "text", text: "The answer." }
  ].entries()) {
    await turn.receive({ type: "stream_event", event: { type: "content_block_start", index, content_block: { type: block.type } } });
    await turn.receive({ type: "stream_event", event: { type: "content_block_delta", index,
      delta: block.type === "thinking" ? { thinking: block.thinking } : { text: block.text } } });
    // Claude's documented wire order completes the split frame before its stop.
    await turn.receive({ type: "assistant", uuid: `saved-block-${index}`, message: { id: "same-api-message", content: [block] } });
    if (block.type === "text") {
      assert.equal(events.filter(event => event.type === "message" && event.message.complete && event.message.role === "assistant").length, 0);
      await turn.receive({ type: "stream_event", event: { type: "content_block_stop", index } });
      assert.ok(turn.read().messages.some(message => message.id === `claude_same-api-message_${index}`));
      await turn.receive({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" } } });
    }
    const complete = events.filter(event => event.type === "message" && event.message.complete).at(-1).message;
    assert.equal(complete.id, `claude_saved-block-${index}_0`, "Native history keeps its frame UUID and local index");
    assert.equal(complete.outputId, `claude_same-api-message_${index}`, "The existing live map supplies the global block index");
    await turn.receive({ type: "stream_event", event: { type: "content_block_stop", index } });
    assert.equal(events.at(-1).messageId, complete.outputId);
  }
  assert.deepEqual(turn.read().messages.map(message => message.id), ["claude_saved-block-0_0", "claude_saved-block-1_0"]);
  assert.deepEqual(turn.read().messages.map(message => message.outputId), ["claude_same-api-message_0", "claude_same-api-message_1"]);
});

test("Claude output identity is absent without unique live proof or with a conflicting explicit index", async () => {
  for (const mode of ["retired", "ambiguous", "foreign", "missing-id", "wrong-index", "invalid-index", "explicit-index"]) {
    const { turn, events } = fixture();
    const receive = event => turn.receive({ type: "stream_event", event });
    await receive({ type: "message_start", message: { id: mode === "missing-id" ? undefined : "native" } });
    await receive({ type: "content_block_start", index: 3, content_block: { type: "text", text: "Partial" } });
    if (mode === "retired") await receive({ type: "content_block_stop", index: 3 });
    if (mode === "ambiguous") await receive({ type: "content_block_start", index: 4, content_block: { type: "text", text: "Another" } });
    await turn.receive({ type: "assistant", uuid: "saved", message: {
      id: mode === "missing-id" ? undefined : mode === "foreign" ? "other" : "native", content: [{ type: "text", text: "Complete" }]
    }, ...(mode === "wrong-index" ? { apiBlockIndex: 4 } : mode === "invalid-index" ? { apiBlockIndex: "3" }
      : mode === "explicit-index" ? { apiBlockIndex: 3 } : {}) });
    await turn.receive({ type: "result", subtype: "success", result: "" });
    const message = events.filter(event => event.type === "message").at(-1).message;
    assert.equal(message.id, "claude_saved_0");
    if (mode === "explicit-index") assert.equal(message.outputId, "claude_native_3");
    else assert.equal(Object.hasOwn(message, "outputId"), false, mode);
  }
});

test("Claude split text followed by a tool is commentary, never a final answer", async () => {
  const { turn, events, send } = fixture();
  await send();
  await turn.receive({ type: "assistant", uuid: "progress", message: { id: "tool-message", content: [{ type: "text", text: "Checking files" }] } });
  assert.equal(events.some(event => event.type === "message" && event.message.complete), false);
  await turn.receive({ type: "assistant", uuid: "tool", message: { id: "tool-message", content: [{ type: "tool_use", id: "read", name: "Read", input: {} }] } });
  const progress = events.filter(event => event.type === "message").at(-1).message;
  assert.equal(progress.role, "commentary");
  assert.equal(progress.id, "claude_progress_0");
  await turn.receive({ type: "assistant", uuid: "answer", message: { id: "final-message", content: [{ type: "text", text: "Done" }] } });
  await turn.receive({ type: "result", subtype: "success", result: "Done" });
  assert.deepEqual(events.filter(event => event.type === "message" && event.message.role === "assistant").map(event => event.message.text), ["Done"]);
});

// A Stop waits this long for Claude to end its turn before stopping the process. A test whose Claude never ends the
// interrupted turn holds this deadline (holdDeadlines) and runs it itself.
const stopDeadlineMs = 250;

// Exercise the original supplied-store Send/process/event owner, without the
// standalone execution-release capability or application-tool branch.
async function publishedClaudeFixture(t, { publication = true, providerId = "anthropic", releaseExecution, canonicalAdmission = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "claude-final-receipt-"));
  const context = { key: root, workdir: root };
  const saved = new Map();
  const messages = [];
  const processes = [];
  // requests: every control request; queued: inputs Claude acknowledged but has
  // not begun (see queue()).
  const behavior = { account: "account-a", publication, requests: [], queued: new Map() };
  let beforeState;
  // A goal command's attachment, which this fixture's Claude writes just after the command, is looked for every 5 ms
  // instead of every 250.
  const owner = createClaudeConversationOwner({ configRoot: root, interruptTimeoutMs: stopDeadlineMs, goalAttachmentPollMs: 5,
    store: {
      ...(releaseExecution ? { releaseExecution } : {}),
      select() {}, read: (_context, id) => saved.get(id),
      async save(entry) { saved.set(entry.id, JSON.stringify({ turnId: entry.turn?.id,
        state: entry.turn?.state, pausedGoal: entry.pausedGoal, blockedGoal: entry.blockedGoal, accountIdentity: entry.accountIdentity })); },
      async hasMessage() { return false; },
      readSessionConversations: () => ({ ids: [...saved.keys()], context })
    },
    preparation: {
      context: async () => context,
      entry: () => ({ options: { mainId: conversationId }, check() {} }),
      check() {}, account: () => ({ identity: behavior.account, providerId, allowAccountChange: behavior.allowAccountChange === true }),
      async configuration() {
        await behavior.configure?.();
        const model = providerId === "deepseek" ? "deepseek-flash" : "sonnet";
        // A selection (Junior or Senior, say) is one model and effort, with the same tools.
        const selection = behavior.selection ? { settings: { effortLevel: behavior.selection.effort }, model: behavior.selection.model,
          contextIdentity: JSON.stringify(behavior.selection), liveUpdateIdentity: "same-tools" } : { settings: {}, model };
        return { systemPrompt: behavior.systemPrompt || "Retained host instructions", ...selection };
      },
      async message(_entry, _input, { message }) { return message; }
    },
    process: {
      configure() { return {}; },
      configureTerminal: (entry, terminalContext) => behavior.configureTerminal(entry, terminalContext),
      async create(options) {
        // Claude Code 2.1.330's answers: an interrupt's receipt precedes the
        // interrupted turn's result, and its drain loop then runs every input
        // still queued. Background tasks run on: this stands for a process
        // createClaudeCodeProcess started, whose initialize declared
        // perTaskStopAffordance (claudeProcess.test.js shows Claude then spares
        // them); only a process stop ends them.
        const native = { executionId: `execution-${processes.length}`, options, stops: 0,
          async stop() { native.stops++; return { scopeEmpty: true, exited: true }; },
          client: { async request(request) {
              behavior.requests.push({ process: native, ...request });
              if (request.subtype !== "cancel_async_message") return {};
              const cancelled = behavior.queued.delete(request.message_uuid);
              if (cancelled) await options.onEvent({ type: "command_lifecycle", command_uuid: request.message_uuid, state: "cancelled" });
              return { cancelled, message_uuid: request.message_uuid };
            },
            async send(_message, input) {
              (behavior.nativeInputs ||= []).push(_message);
              await options.onEvent({ type: "user", uuid: input.messageId, session_id: options.sessionId });
              if (_message.startsWith("/goal ")) {
                behavior.goalAttachmentWork = (async () => {
                  await behavior.beforeGoalAttachment?.();
                  const directory = path.join(root, "projects", root.replace(/[^a-zA-Z0-9]/gu, "-"));
                  await mkdir(directory, { recursive: true });
                  const condition = _message.slice(6);
                  if (condition === "clear" && behavior.clearWithoutGoalSentinel) {
                    const user = { type: "user", uuid: input.messageId, message: { content: "<command-name>/goal</command-name>\n<command-args>clear</command-args>" } };
                    const receipt = { type: "system", subtype: "local_command", uuid: `${input.messageId}-clear`, parentUuid: input.messageId,
                      commandRun: { command: "goal", args: "clear" }, content: "<local-command-stdout>No goal set</local-command-stdout>" };
                    await appendFile(path.join(directory, `${options.sessionId}.jsonl`), [user, receipt].map(JSON.stringify).join("\n") + "\n");
                    await options.onEvent({ type: "result", subtype: "success", local_command: "goal", user_message_uuid: input.messageId });
                    return;
                  }
                  const marker = { type: "attachment", uuid: `${input.messageId}-goal`, timestamp: new Date().toISOString(),
                    attachment: { type: "goal_status", condition, sentinel: true, met: condition === "clear" } };
                  const user = { type: "user", uuid: input.messageId, parentUuid: marker.uuid, message: { content: _message } };
                  const caveat = { type: "user", uuid: `${input.messageId}-caveat`, parentUuid: marker.uuid,
                    message: { content: "<local-command-caveat>Native command context</local-command-caveat>" } };
                  const receipt = { type: "system", subtype: "local_command", uuid: `${input.messageId}-receipt`, parentUuid: input.messageId,
                    commandRun: { command: "goal", args: "clear" }, content: "<local-command-stdout>Goal cleared: prior goal</local-command-stdout>" };
                  await appendFile(path.join(directory, `${options.sessionId}.jsonl`), (condition === "clear"
                    ? [marker, caveat, { ...user, parentUuid: caveat.uuid }, receipt] : [marker, user]).map(JSON.stringify).join("\n") + "\n");
                  if (condition === "clear") await options.onEvent({ type: "result", subtype: "success", local_command: "goal", user_message_uuid: input.messageId });
                })();
                void behavior.goalAttachmentWork.catch(() => {});
              }
            },
            async interrupt(control = {}) {
              behavior.requests.push({ process: native, subtype: "interrupt" });
              const receipt = { still_queued: [...behavior.queued.keys()] };
              await control.onReceipt?.(receipt);
              await options.onEvent({ type: "result", subtype: "success", result: "", terminal_reason: "aborted_streaming" });
              // A background task's report that waited in the queue starts Claude's next loop.
              if (behavior.reportAfterInterrupt) {
                await options.onEvent({ type: "user", uuid: "queued-report", session_id: options.sessionId, origin: { kind: "task-notification" } });
                await options.onEvent({ type: "stream_event", session_id: options.sessionId, event: { type: "message_start", message: { id: "report-api" } } });
              }
              for (const [uuid, text] of behavior.queued) {
                behavior.queued.delete(uuid);
                behavior.ran = [...behavior.ran || [], uuid];
                await options.onEvent({ type: "command_lifecycle", command_uuid: uuid, state: "started" });
                await options.onEvent({ type: "user", uuid, session_id: options.sessionId });
                await options.onEvent({ type: "result", subtype: "success", result: `Answered: ${text}` });
              }
              return receipt;
            } }
        };
        processes.push(native);
        await options.onStarted(native.executionId, () => native.stop());
        await behavior.initialize?.(native);
        return native;
      }
    },
    async onEvent(entry, event) {
      await behavior.event?.(entry, event);
      if (event.type === "before-state") await beforeState?.(entry, event);
      if (event.type === "admit-message" && canonicalAdmission) {
        await behavior.beforeAdmit?.();
        if (behavior.admit) return behavior.admit(event);
        return { turnId: `authored-${event.messageId}`, messages: [{ role: "user", messageId: event.messageId, text: event.message }] };
      }
      if (event.type === "message" && event.message.complete && event.message.role === "assistant") {
        await behavior.beforePublish?.();
        if (behavior.publish) return behavior.publish(event.message);
        const turn = { id: `host-${messages.length}`, messages: [{ messageId: event.message.id,
          outputId: event.message.outputId || event.message.id, role: "assistant", text: event.message.text }] };
        messages.push(turn);
        return behavior.publication ? turn : undefined;
      }
    }
  });
  const conversationId = "12345678-1234-4234-8234-123456789abc";
  let entry = await owner.open(context, { mainId: conversationId });
  t.after(async () => { for (const retained of owner.entries.values()) await owner.close(retained);
    await rm(root, { recursive: true, force: true }); });
  const send = (id = "request") => owner.send(entry, { message: "Explain", messageId: id });
  const frame = input => entry.process.options.onEvent({ session_id: conversationId, ...input });
  const final = () => owner.readFinalAssistantResult(context.key, conversationId, entry.turn?.id || "");
  // A background task Claude starts, such as an Agent it runs in the background.
  const startTask = taskId => frame({ type: "system", subtype: "task_started", task_id: taskId });
  // The next send is a steer Claude acknowledges and holds behind its running tool call.
  const queue = () => {
    const send = entry.process.client.send;
    entry.process.client.send = async (message, input) => {
      entry.process.client.send = send;
      behavior.queued.set(input.messageId, message);
      await frame({ type: "command_lifecycle", command_uuid: input.messageId, state: "queued" });
    };
  };
  return { owner, context, conversationId, messages, processes, behavior, send, frame, final, startTask, queue,
    get entry() { return entry; }, setBeforeState(callback) { beforeState = callback; },
    async reopen() { entry = await owner.open(context, { mainId: conversationId }); return entry; } };
}

// A retained host's steer goes through its own delivery (no command run): a steer Claude never acknowledges is retired as
// uncertain once its turn completes, and that retirement leaves Claude's process and the completed turn alone.
test("a retained host's steer Claude never acknowledges is reported uncertain without stopping its completed turn's process", async t => {
  const deadlines = holdDeadlines(t, 30_000);
  const f = await publishedClaudeFixture(t);
  await f.send("request");
  await f.frame({ type: "assistant", uuid: "tool-call", message: { id: "tool-api", stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "deploy", name: "Bash", input: { command: "eb deploy" } }] } });
  let written = false;
  f.entry.process.client.send = async () => { written = true; };
  const uncertain = Promise.withResolvers();
  f.behavior.event = (_entry, event) => { if (event.type === "diagnostic" && event.stage === "steering_uncertain") uncertain.resolve(); };
  const steering = f.owner.send(f.entry, { message: "Also check the logs", messageId: "steer" });
  steering.catch(() => {});
  await deadlines.expire(uncertain.promise, () => written);
  await f.frame({ type: "user", uuid: "tool-result", message: { content: [{ type: "tool_result", tool_use_id: "deploy", content: "Deployed" }] } });
  await f.frame({ type: "assistant", uuid: "answer", message: { id: "answer-api", stop_reason: "end_turn", content: [{ type: "text", text: "Deployed." }] } });
  await f.frame({ type: "result", subtype: "success", terminal_reason: "completed", result: "Deployed." });
  await assert.rejects(steering, { code: "assistant_claude_admission_unknown", delivery: "uncertain" });
  assert.equal(f.processes[0].stops, 0, "Claude's process was never stopped");
  assert.equal(f.entry.process, f.processes[0]);
  assert.equal(f.entry.turn.state, "completed");
});

test("a prompt this server never wrote can still arrive only through an earlier server's Claude whose exit is unproven", async t => {
  const f = await publishedClaudeFixture(t);
  // After a restart, a message whose delivery was never settled was written,
  // if at all, by the earlier server.
  const inspect = async () => (await f.owner.inspectAdmission(f.entry, { messageId: "from-earlier-server" })).admission;
  f.entry.executionId = "execution-of-earlier-server";
  assert.equal(await inspect(), "unknown", "The earlier server's Claude may still record it");
  f.entry.executionId = "";
  // The Claude this server starts (a context read, say) never received it.
  await f.owner.ensureProcess(f.entry);
  assert.ok(f.entry.process);
  assert.equal(await inspect(), "not-admitted");
});

test("Claude proves a prompt was not admitted only once no process can still record it", async t => {
  const f = await publishedClaudeFixture(t);
  const { inspectPersistentConversationAdmission } = await import("../src/server/conversation/providers/scoped.js");
  // Temporary chats inspect the same proof through their native read.
  const persistent = () => inspectPersistentConversationAdmission({ sessionId: "session", context: {},
    record: { providerConversationId: f.conversationId }, input: { messageId: "held" }, inputFor: (_record, input) => input,
    operations: { readConversation: (_sessionId, input) => f.owner.read(f.entry, input) } });
  await f.send("held");
  // The live process received the prompt but has not recorded it yet.
  assert.equal((await f.owner.inspectAdmission(f.entry, { messageId: "held" })).admission, "unknown");
  assert.equal((await f.owner.read(f.entry, { messageId: "held" })).notAdmitted, false);
  assert.equal((await persistent()).admission, "unknown");
  await f.owner.stopConversation(f.entry, "Stopped.");
  assert.equal((await f.owner.inspectAdmission(f.entry, { messageId: "held" })).admission, "not-admitted");
  assert.equal((await f.owner.read(f.entry, { messageId: "held" })).notAdmitted, true);
  assert.equal((await persistent()).admission, "not-admitted");
});

// A scoped or detached Claude conversation's Stop (the driver passes the Stop's own stop) says the shared stop.
test("a Stop of a Claude conversation's own turn records the shared stop on the turn its host saves", async t => {
  const f = await publishedClaudeFixture(t);
  await f.send("held");
  const stop = conversationStop({ actor: { id: "kim", displayName: "Kim Ito" } });
  await f.owner.stopConversation(f.entry, undefined, { stop });
  assert.deepEqual([f.entry.turn.state, f.entry.turn.error, f.entry.turn.stopped], ["interrupted", "Stopped by Kim Ito.", stop.stopped]);
});

test("Claude's background phase saved for a stopped turn is not published into the next turn", async t => {
  const f = await publishedClaudeFixture(t);
  await f.send("first");
  await f.frame({ type: "system", subtype: "task_started", task_id: "build", task_type: "local_bash" });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.setBeforeState(async (entry, event) => {
    if (event.state !== "active" || entry.turn.phase !== "background") return;
    f.setBeforeState(null);
    entered.resolve();
    await release.promise;
  });
  const receiving = f.frame({ type: "result", subtype: "success", result: "Build started" });
  await entered.promise;
  await f.owner.stopConversation(f.entry, "Stopped.");
  await f.send("next");
  const published = [];
  f.behavior.event = (_entry, event) => { published.push(event); };
  release.resolve();
  await receiving;
  assert.deepEqual(published.filter(event => event.type === "phase"), []);
  assert.deepEqual([f.entry.turn.id, f.entry.turn.active, f.owner.snapshot(f.entry).phase], [claudeNativeMessageId("next"), true, ""]);
  await f.frame({ type: "result", subtype: "success", result: "Next answer" });
  assert.equal((await f.entry.completion.promise).text, "Next answer");
});

test("a finished Claude turn's goal refresh cannot complete the next turn", async t => {
  const f = await publishedClaudeFixture(t);
  await f.send("first");
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.behavior.event = async (_entry, event) => {
    if (event.type !== "provider-update" || event.change !== "goal") return;
    f.behavior.event = null;
    entered.resolve();
    await release.promise;
  };
  const settling = f.frame({ type: "result", subtype: "success", result: "First answer" });
  await entered.promise;
  // The person's next message begins the next turn while the host refreshes the goal.
  await f.send("next");
  const next = f.entry.completion.promise;
  release.resolve();
  await settling;
  // The refresh has settled; whatever it set in motion runs before the next turn of the event loop.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await stillPending(next), true, "The goal refresh did not complete the next turn");
  await f.frame({ type: "result", subtype: "success", result: "Next answer" });
  assert.deepEqual([(await next).status, (await next).text], ["completed", "Next answer"]);
});

for (const [script, frames] of Object.entries(claudeTurnScripts)) test(`a person's message or Stop inside any host wait of a Claude conversation leaves every message decided and the next one working: ${script}`, async t => {
  const waits = await exploreHostWaits(async ({ intervention, wait }) => {
    const f = await publishedClaudeFixture(t);
    const undelivered = [];
    let person = null;
    let written = null;
    // What the host hears of the script's turn once Stop has ended it.
    let afterStop = null;
    const outcome = (id, sending) => sending.then(() => ({ id, delivered: true }), error => ({ id, error }));
    // The checks wait for the intervention: a Stop inside the first message's
    // own wait ends that message's send while the intervention still runs.
    let intervened = null;
    function intervene() {
      intervened = act();
      return intervened;
    }
    async function act() {
      if (intervention !== "message") {
        await f.owner.stopConversation(f.entry, "Stopped.");
        afterStop = [];
      }
      if (intervention === "stop") return;
      // A running Claude acknowledges a message on its reader later, not inside
      // the write. Without a process the message starts one and is delivered
      // inside this wait, unless this wait is inside a process start: messages
      // queue behind a start in progress, so it lands once this wait is over.
      const starting = await stillPending(f.entry.nativeTurn.whenIdle());
      if (f.entry.process) written = holdClaudeWrites(f.entry.process);
      person = outcome("person", f.owner.send(f.entry, { message: "Also check the logs.", messageId: "person" }));
      if (written) await Promise.race([written, person]);
      else if (!starting) await person;
    }
    f.behavior.event = (_entry, event) => {
      if (afterStop && (event.type === "provider-event" ? event.event.script : ["message", "message-complete", "phase", "settled"].includes(event.type) ||
          event.type === "diagnostic" && ["native_result", "background_tasks"].includes(event.stage))) afterStop.push(event);
      return wait(event.type, intervene);
    };
    const first = await outcome("first", f.send("first"));
    // The script is Claude's answer on the process the first message started;
    // once that process is stopped its reader hands over no more frames.
    const [reader] = f.processes;
    const feed = async frame => { if (reader && f.entry.process === reader) await reader.options.onEvent({ session_id: f.conversationId, ...frame, script: true }); };
    for (const frame of frames(claudeNativeMessageId("first"))) await feed(frame);
    await intervened;
    // Only the script's waits are explored; the checks after it make none.
    f.behavior.event = null;
    assert.deepEqual(afterStop || [], [], "A stopped turn publishes nothing more");
    if (written && f.entry.process === reader) {
      const uuid = await written;
      await feed({ type: "command_lifecycle", command_uuid: uuid, state: "queued" });
      await feed({ type: "command_lifecycle", command_uuid: uuid, state: "started" });
      await feed({ type: "result", subtype: "success", result: "Logs checked" });
    }
    for (const result of [first, ...(person ? [await person] : [])]) {
      if (!result.error) continue;
      assert.ok(result.error.code || result.error.delivery, `${result.id}: ${result.error.stack}`);
      if (result.error.delivery !== "not-sent") undelivered.push(result.id);
    }
    // Once its process is stopped, every undelivered message is decided.
    await f.owner.stopConversation(f.entry, "Checked.");
    for (const id of undelivered) {
      assert.notEqual((await f.owner.inspectAdmission(f.entry, { messageId: id })).admission, "unknown", id);
    }
    // The next message always works.
    await f.send("last");
    await f.frame({ type: "result", subtype: "success", result: "Last answer" });
    const last = await f.entry.completion.promise;
    assert.deepEqual([last.status, last.text], ["completed", "Last answer"]);
  }, ["message", "stop", "stop, then a message"]);
  assert.ok(waits.includes("admit-message") && waits.includes("before-state") && waits.includes("provider-update"), waits.join());
});

test("a message whose turn a Stop and the next message replace while it is prepared is not sent, and leaves the next turn running", async t => {
  const f = await publishedClaudeFixture(t);
  let person;
  f.behavior.event = async (_entry, event) => {
    if (event.type !== "before-state" || event.state !== "starting") return;
    // While the host saves the first message's starting turn, the person
    // presses Stop and sends another message, which starts a new Claude.
    f.behavior.event = null;
    await f.owner.stopConversation(f.entry, "Stopped.");
    person = f.owner.send(f.entry, { message: "Also check the logs.", messageId: "person" });
    await person;
  };
  await assert.rejects(f.send("first"), error => error.code === "conversation_claude_turn_superseded" && error.delivery === "not-sent");
  assert.equal((await person).delivered, true);
  assert.deepEqual(f.behavior.nativeInputs, ["Also check the logs."], "The first message is never written to the stopped Claude");
  assert.equal(f.entry.process, f.processes[1], "The new Claude keeps running");
  assert.equal(f.entry.turn.active, true);
  await f.frame({ type: "result", subtype: "success", result: "Logs checked" });
  assert.deepEqual([(await f.entry.completion.promise).status, (await f.entry.completion.promise).text], ["completed", "Logs checked"]);
});

test("a Stop while the host saves a message's admission leaves that turn stopped and the next message a new turn", async t => {
  const f = await publishedClaudeFixture(t);
  f.behavior.event = async (_entry, event) => {
    if (event.type !== "admit-message") return;
    f.behavior.event = null;
    await f.owner.stopConversation(f.entry, "Stopped.");
  };
  await assert.rejects(f.send("first"), /Stopped/);
  assert.deepEqual([f.entry.turn.active, f.entry.turn.state], [false, "interrupted"], "The stopped turn stays stopped");
  assert.equal((await f.send("next")).deliveryMode, "new_turn");
  await f.frame({ type: "result", subtype: "success", result: "Next answer" });
  assert.deepEqual([(await f.entry.completion.promise).status, (await f.entry.completion.promise).text], ["completed", "Next answer"]);
});

test("Claude status retains active instructions and applies changed guidance once idle", async t => {
  const f = await publishedClaudeFixture(t);
  await f.send();
  const original = f.entry.process;
  f.behavior.systemPrompt = "Changed project guidance during the active turn.";
  const state = await f.owner.ensureReady(f.entry);
  assert.equal(state.turn.active, true);
  assert.equal(f.entry.process, original);
  assert.equal(f.processes.length, 1);
  await f.frame({ type: "result", subtype: "success", result: "Done" });
  await f.owner.ensureReady(f.entry);
  assert.equal(f.processes.length, 2, "Idle readiness installs the changed instructions");
});

// A repair chat edits the project's Genesis files while it works, so its
// composed instructions change mid-turn. A message typed then is steering.
for (const main of [true, false]) test(`Claude steering keeps the running instructions after guidance changed mid-turn and idle admission applies them, main=${main}`, async t => {
  const f = await publishedClaudeFixture(t);
  const entry = main ? f.entry : await f.owner.open(f.context, {
    conversationId: "87654321-4321-4321-8321-cba987654321", mainId: f.conversationId, create: true
  });
  assert.equal(entry.main, main);
  await f.owner.startTurn(entry, { message: "Repair the setup", messageId: "repair", persistent: true });
  const running = entry.process;
  f.behavior.systemPrompt = "Guidance the repair changed during its own turn.";
  const steered = await f.owner.startTurn(entry, { message: "The saved version already has this", messageId: "midturn", steer: true });
  assert.deepEqual([steered.ok, entry.nativeTurn.read().active], [true, true]);
  assert.equal(entry.process, running, "the steer keeps the running process and its instructions");
  assert.equal(f.processes.length, 1);
  assert.equal(f.behavior.nativeInputs.at(-1), "The saved version already has this", "the steer reached the running Claude");
  await entry.process.options.onEvent({ session_id: entry.id, type: "result", subtype: "success", result: "Done" });
  await f.owner.startTurn(entry, { message: "Next request", messageId: "next" });
  assert.equal(f.processes.length, 2, "the next idle admission installs the changed guidance");
});

// A bound host (one with releaseExecution) judges activity by its native turn, and refuses a settings change while it
// runs (providers/claude.js). On 18 Dec 2026 a host's entry.turn read inactive while that native turn still ran, so a
// person's message and a host steer went to preparation instead of steering and were refused: "Stop the current Claude
// turn before changing its settings." (conversation_claude_settings_change_while_working). Steering decides with the
// same predicate as the refusal.
test("a bound Claude host steers a message while its native turn runs, whatever entry.turn says", async t => {
  const f = await publishedClaudeFixture(t, { releaseExecution: async () => {} });
  await f.owner.startTurn(f.entry, { message: "Build the plan", messageId: "plan", persistent: true });
  const running = f.entry.process;
  assert.equal(f.entry.nativeTurn.read().active, true);
  f.entry.turn.active = false; // entry.turn no longer tracks the native turn
  f.behavior.systemPrompt = "Guidance changed by the running work.";
  const steered = await f.owner.startTurn(f.entry, { message: "Also check the docs", messageId: "steer", steer: true });
  assert.equal(steered.ok, true);
  assert.equal(f.entry.process, running, "the steer reached the running process");
  assert.equal(f.behavior.nativeInputs.at(-1), "Also check the docs");
  assert.equal(f.processes.length, 1);
  // A new turn (no steer) while it runs is told it still works, never sent to preparation.
  await assert.rejects(f.owner.startTurn(f.entry, { message: "Another request", messageId: "another" }),
    { code: "conversation_claude_still_working" });
  // And a person's Stop reaches it, where it answered "not interrupted" and left it running; the host sees it running.
  f.entry.turn.active = false;
  assert.equal(f.owner.snapshot(f.entry).active, true);
  const stopped = await f.owner.interrupt(f.entry);
  assert.equal(stopped.interrupted, true);
  assert.equal(f.entry.nativeTurn.read().active, false);
});

// A person who switches Claude account while a turn runs, then sends: the account's change stops that turn's process
// (bindAccount) and a fresh one starts. The message is a new turn on it, decided against the process that receives it,
// never a steer to the turn that process stop ended ("This Claude turn cannot accept steering now.").
test("a bound Claude message after an account change while a turn ran starts a new turn on the new process", async t => {
  const f = await publishedClaudeFixture(t, { releaseExecution: async () => {} });
  await f.owner.startTurn(f.entry, { message: "Build the plan", messageId: "plan", persistent: true });
  const previous = f.entry.process;
  assert.equal(f.entry.nativeTurn.turnActive(), true);
  f.behavior.account = "account-b";
  f.behavior.allowAccountChange = true;
  const sent = await f.owner.startTurn(f.entry, { message: "Carry on with the new account", messageId: "after-switch", steer: true });
  assert.equal(sent.ok, true);
  assert.notEqual(f.entry.process, previous, "the account change replaced the process");
  assert.equal(f.processes.length, 2);
  assert.equal(f.entry.turn.id, f.entry.nativeTurn.read().turnId, "a new turn on the new process");
  assert.equal(f.entry.nativeTurn.turnActive(), true);
  assert.equal(f.behavior.nativeInputs.at(-1), "Carry on with the new account");
});

// The guard: "is a Claude turn running" has one answer, the native turn's turnActive(). Code that decides from the
// entry's own turn record (entry.turn.active) reopens the class of defect above, where two copies of one fact drift.
test("the Claude owner decides whether a turn runs only through turnActive()", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const directory = new URL("../src/server/conversation/", import.meta.url);
  const files = [...(await readdir(directory)).filter((name) => /^claude.*\.js$/u.test(name)).map((name) => new URL(name, directory)),
    new URL("providers/claude.js", directory), new URL("providers/claudeDriver.js", directory)];
  const reads = [];
  for (const file of files) {
    const lines = (await readFile(file, "utf8")).split("\n");
    lines.forEach((line, index) => {
      if (/\bturn\??\.active\b/u.test(line) && !/^\s*(\/\/|\*)/u.test(line) && !/const turnActive = /u.test(line)) reads.push(`${file.pathname.split("/").slice(-2).join("/")}:${index + 1}`);
    });
  }
  assert.deepEqual(reads, [],
    "Decide whether a Claude turn runs with entry.nativeTurn.turnActive(), never entry.turn.active");
});

test("an explicit Claude settings change while work runs is refused with its own code", async t => {
  const f = await publishedClaudeFixture(t);
  await f.send();
  await assert.rejects(f.entry.nativeTurn.prepare({ systemPrompt: "Changed guidance", settings: {}, model: "sonnet" }), error =>
    error.code === "conversation_claude_settings_change_while_working" && error.statusCode === 409 &&
    error.messageCode === "assistant.claude.settingsChangeWhileWorking");
  assert.equal(f.processes.length, 1);
});

test("Claude active status keeps a running turn across an account change; idle admission applies it", async t => {
  const f = await publishedClaudeFixture(t);
  await f.send();
  const running = f.entry.process;
  f.behavior.account = "account-b";
  const state = await f.owner.ensureReady(f.entry);
  assert.equal(state.turn.active, true);
  assert.equal(f.entry.process, running, "the running turn keeps its process");
  await f.frame({ type: "result", subtype: "success", result: "Done" });
  // Once idle, the existing account guard applies.
  await assert.rejects(f.owner.ensureReady(f.entry), { code: "claude_account_changed" });
  assert.equal(f.entry.process, null);
});

test("Claude account change stops and waits on nothing; a running turn keeps its process", async t => {
  const f = await publishedClaudeFixture(t);
  f.context.sessionId = "session-a";
  await f.send();
  const running = f.entry.process;
  const touched = [];
  const application = {
    readContext: async () => { touched.push("read-context"); throw new Error("A saved conversation was reopened"); },
    terminals: { close: async sessionId => { touched.push(`close-terminals:${sessionId}`); return { ok: true, closed: 0 }; } }
  };
  // Cancelled account reads are still settling; the change must not wait for them.
  const reads = Promise.withResolvers();
  let invalidated = 0;
  let returned = false;
  const change = f.owner.invalidateRuntimes({ provider: "claude", reason: "claude-auth-change" }, application,
    { queries: { invalidate: () => { invalidated++; return reads.promise; } }, failure: error => { throw error; } });
  void change.then(() => { returned = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(returned, true, "the change returned without waiting for the cancelled account reads");
  reads.resolve();
  assert.deepEqual(await change, { ok: true, closed: 0 });
  assert.equal(invalidated, 1, "the account's cached reads were dropped");
  assert.deepEqual(touched, [], "no terminal closed and no saved conversation reopened");
  assert.equal(f.entry.process, running, "the running process was not stopped");
  assert.equal(f.entry.turn.active, true, "the running turn continues");
  await f.frame({ type: "result", subtype: "success", result: "Done" });
  assert.equal(f.entry.turn.state, "completed", "the turn finishes normally");
});

test("Claude server shutdown stops running processes without reopening saved conversations", async t => {
  const f = await publishedClaudeFixture(t);
  f.context.sessionId = "session-a";
  await f.send();
  const closedTerminals = [];
  // A saved conversation can belong to an archived session whose context no longer resolves.
  const application = {
    readContext: async () => { throw new Error("A saved conversation was reopened"); },
    terminals: { close: async sessionId => { closedTerminals.push(sessionId); return { ok: true, closed: 0 }; } }
  };
  const result = await f.owner.invalidateRuntimes({ reason: "server-shutdown" }, application,
    { queries: { invalidate: async () => {} }, failure: error => { throw error; } });
  assert.equal(result.ok, true);
  assert.equal(f.entry.process, null, "the running process stopped");
  assert.deepEqual(closedTerminals, ["session-a"], "the session's Claude terminals closed");
});

test("Claude continuation supersedes an older completion checkpoint", { timeout: 10_000 }, async t => {
  const f = await publishedClaudeFixture(t);
  await f.send();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let checkpoints = 0;
  f.setBeforeState(async (_entry, event) => {
    if (event.state === "completed" && ++checkpoints === 1) {
      entered.resolve();
      await release.promise;
    }
  });
  const oldResult = f.frame({ type: "result", subtype: "success", result: "First answer" });
  await entered.promise;
  const originalWaiter = f.entry.completion.promise;
  await f.frame({ type: "user", uuid: "background-notification", origin: { kind: "task-notification" } });
  const completion = f.entry.completion;
  release.resolve();
  await oldResult;
  assert.equal(f.entry.turn.state, "active");
  assert.equal(f.entry.turn.active, true);
  assert.equal(f.entry.completion, completion);
  await f.frame({ type: "result", subtype: "success", result: "Follow-up answer" });
  assert.equal((await completion.promise).text, "Follow-up answer");
  assert.equal((await originalWaiter).text, "Follow-up answer");
  assert.equal(f.entry.turn.state, "completed");
});

test("Claude concurrent cleanup callers join the same process stop and interrupted checkpoint", { timeout: 3_000 }, async t => {
  const f = await publishedClaudeFixture(t);
  await f.send();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let stops = 0;
  f.entry.process.stop = async () => { stops++; return { scopeEmpty: true }; };
  f.setBeforeState(async (_entry, event) => {
    if (event.state === "interrupted") { entered.resolve(); await release.promise; }
  });
  const first = f.entry.nativeTurn.stopProcess("Observation lost");
  await entered.promise;
  const second = f.entry.nativeTurn.stopProcess("Concurrent Stop");
  assert.equal(stops, 1);
  release.resolve();
  await Promise.all([first, second]);
  assert.equal(f.entry.turn.active, false);
  assert.equal(f.entry.turn.state, "interrupted");
  assert.equal(f.entry.turn.error, "Observation lost");
});

test("Claude final receipt uses the original supplied-store publication and is available before retained idle checkpoint", async t => {
  const f = await publishedClaudeFixture(t);
  await f.send();
  assert.equal(f.final(), null);
  let atCheckpoint;
  f.setBeforeState((entry, event) => {
    if (event.state === "completed") {
      assert.equal(entry.turn.active, true, "Original checkpoint precedes retained idle mutation");
      assert.equal(entry.nativeTurn.read().active, false, "Original native settlement already completed");
      atCheckpoint = f.final();
    }
  });
  await f.frame({ type: "result", subtype: "success", result: "The answer", uuid: "result-native-id" });
  const result = f.final();
  assert.deepEqual(result, atCheckpoint);
  assert.equal(result.threadId, f.conversationId);
  assert.equal(result.turnId, claudeNativeMessageId("request"));
  assert.equal(result.inputMessageId, claudeNativeMessageId("request"));
  assert.equal(result.itemId, "claude_result-native-id_result");
  assert.equal(result.outputId, result.itemId);
  assert.deepEqual(result.conversationTurn, f.messages[0]);
  result.conversationTurn.messages[0].text = "Mutated caller copy";
  assert.equal(f.final().conversationTurn.messages[0].text, "The answer");
  assert.equal(f.owner.readFinalAssistantResult("foreign-context", f.conversationId, result.turnId), null);
  assert.equal(f.owner.readFinalAssistantResult(f.context.key, "foreign-thread", result.turnId), null);
  assert.equal(f.owner.readFinalAssistantResult(f.context.key, f.conversationId, "foreign-turn"), null);
});

test("Claude final receipt waits for original background settlement and preserves saved split output identity", async t => {
  const f = await publishedClaudeFixture(t);
  await f.send();
  await f.frame({ type: "system", subtype: "task_started", task_type: "local_agent", task_id: "background" });
  await f.frame({ type: "stream_event", event: { type: "message_start", message: { id: "api-answer" } } });
  await f.frame({ type: "stream_event", event: { type: "content_block_start", index: 3,
    content_block: { type: "text", text: "" } } });
  await f.frame({ type: "stream_event", event: { type: "content_block_delta", index: 3, delta: { text: "The answer" } } });
  await f.frame({ type: "assistant", uuid: "saved-answer", message: { id: "api-answer",
    content: [{ type: "text", text: "The answer" }] } });
  await f.frame({ type: "result", subtype: "success", result: "The answer" });
  assert.equal(f.final(), null);
  assert.equal(f.entry.nativeTurn.read().active, true);
  await f.frame({ type: "system", subtype: "task_notification", task_id: "background", status: "completed" });
  assert.equal(f.final(), null, "The main model must finish processing the task notification");
  await f.frame({ type: "result", subtype: "success", result: "The answer" });
  assert.equal(f.final().itemId, "claude_saved-answer_0");
  assert.equal(f.final().outputId, "claude_api-answer_3");
  assert.equal(f.messages.length, 1, "Original duplicate result adds no synthetic assistant carrier");
});

test("Claude default sink and failed publication cannot supply a canonical final receipt", async t => {
  const f = await publishedClaudeFixture(t, { publication: false });
  await f.send();
  await f.frame({ type: "result", subtype: "success", result: "No host receipt" });
  assert.equal(f.final(), null);
  f.behavior.publication = true;
  await f.send("publication-failure");
  f.behavior.beforePublish = async () => { throw new Error("Host publication failed"); };
  await assert.rejects(f.frame({ type: "result", subtype: "success", result: "Not published" }), /Host publication failed/);
  assert.equal(f.final(), null);
  await f.owner.interrupt(f.entry);
  f.behavior.beforePublish = undefined;
  await f.send("checkpoint-failure");
  f.setBeforeState((_entry, event) => { if (event.state === "completed") throw new Error("Checkpoint failed"); });
  await assert.rejects(f.frame({ type: "result", subtype: "success", result: "Written but not settled" }), /Checkpoint failed/);
  assert.equal(f.final(), null);
  await f.owner.interrupt(f.entry);
});

test("Claude receipt refuses Stop, account/process replacement and closed restored entries", async t => {
  const f = await publishedClaudeFixture(t, { providerId: "deepseek" });
  await f.send();
  await f.frame({ type: "result", subtype: "success", result: "The answer" });
  const originalProcess = f.entry.process;
  f.entry.process = { ...originalProcess };
  assert.equal(f.final(), null);
  f.entry.process = originalProcess;
  f.entry.executionId = "replacement-execution";
  assert.equal(f.final(), null);
  f.entry.executionId = originalProcess.executionId;
  assert.ok(f.final());
  f.behavior.account = "account-b";
  await f.owner.ensureProcess(f.entry);
  assert.equal(f.final(), null);
  f.behavior.account = "account-a";
  await f.owner.ensureProcess(f.entry);
  assert.equal(f.final(), null, "Original account change-back cannot revive the old receipt");
  await f.owner.close(f.entry);
  assert.equal(f.final(), null);
  await f.reopen();
  assert.equal(f.entry.turn.state, "completed", "Existing retained metadata may still describe completion");
  assert.equal(f.final(), null, "Saved completion cannot reconstruct native receipt proof");
  await f.send("next-input");
  await f.owner.interrupt(f.entry);
  assert.equal(f.final(), null);
});

test("Claude steering never adopts an older same-text carrier and current accepted input can publish its own final", async t => {
  const f = await publishedClaudeFixture(t);
  await f.send();
  await f.frame({ type: "assistant", uuid: "first-answer", message: { content: [{ type: "text", text: "Same words" }] } });
  await f.send("steer");
  await f.frame({ type: "result", subtype: "success", result: "Same words" });
  assert.equal(f.final(), null, "Original result deduplication is not evidence for a newer admitted command");
  assert.equal(f.messages.length, 1);
  await f.send("current");
  await f.frame({ type: "result", subtype: "success", result: "Current answer" });
  assert.equal(f.final().inputMessageId, claudeNativeMessageId("current"));
  assert.equal(f.final().text, "Current answer");
});


test("Claude final receipt refuses original generic execution release while native exit is pending", async t => {
  let releases = 0;
  const f = await publishedClaudeFixture(t, { releaseExecution: async () => { releases++; } });
  await f.send();
  await f.frame({ type: "result", subtype: "success", result: "Completed before exit" });
  assert.ok(f.final());
  const exit = Promise.withResolvers();
  const entered = Promise.withResolvers();
  f.entry.process.stop = async () => { entered.resolve(); return exit.promise; };
  const stopping = f.entry.nativeTurn.stopProcess("Closing generic execution");
  try {
    await entered.promise;
    assert.equal(f.entry.stopping, false, "Original generic release does not set retained-host stopping");
    assert.ok(f.entry.stopPending, "The original pending-stop owner is visible before exit proof");
    assert.equal(f.final(), null, "Completed receipt cannot be used during native cleanup");
    assert.equal(releases, 0, "Original execution release still waits for the native exit proof");
  } finally {
    exit.resolve({ exited: true, scopeEmpty: true });
    await stopping;
  }
  assert.equal(releases, 1);
  assert.equal(f.entry.process, null);
  assert.equal(f.entry.stopPending, null);
  assert.equal(f.final(), null);
});


test("Claude failed generic native exit cannot revive a completed receipt and original cleanup retries", async t => {
  let releases = 0;
  const f = await publishedClaudeFixture(t, { releaseExecution: async () => { releases++; } });
  await f.send();
  await f.frame({ type: "result", subtype: "success", result: "Completed before failed exit" });
  assert.ok(f.final());
  const native = f.entry.process;
  const exit = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const problem = new Error("Native exit unavailable");
  native.stop = async () => { entered.resolve(); return exit.promise; };
  const stopping = f.entry.nativeTurn.stopProcess("Closing generic execution");
  const failed = assert.rejects(stopping, error => error === problem);
  try {
    await entered.promise;
    assert.equal(f.entry.stopping, false);
    assert.ok(f.entry.stopPending);
    assert.equal(f.final(), null);
    assert.equal(releases, 0);
    exit.reject(problem);
    await failed;
    assert.equal(f.entry.stopPending, null, "Original failed-stop finally clears its pending handle");
    assert.equal(f.entry.process, native, "Original failed-exit ownership remains available for retry");
    assert.equal(f.final(), null, "Failed native exit cannot revive the old completed receipt");
    assert.equal(releases, 0, "Failed exit must not release execution ownership");
  } finally {
    exit.reject(problem);
    await failed;
    native.stop = async () => ({ exited: true, scopeEmpty: true });
  }
  await f.entry.nativeTurn.stopProcess("Retry original native cleanup");
  assert.equal(releases, 1);
  assert.equal(f.entry.process, null);
  assert.equal(f.entry.stopPending, null);
  assert.equal(f.final(), null);
});


async function claudeSuppliedToolFixture(t) {
  const f = await publishedClaudeFixture(t, { canonicalAdmission: true });
  const control = { current: null, disposed: false };
  const signal = new AbortController();
  const accepted = [];
  const effects = [];
  const schemas = [{ type: "function", function: { name: "inspect_lesson", description: "Inspect the admitted lesson",
    parameters: { type: "object", properties: { attemptId: { type: "string" } }, additionalProperties: false } } }];
  const tools = { schemas, async execute(input, options) {
    assert.ok(accepted.some(value => value.messageId === options.messageId), "The same Core accept callback precedes effects");
    effects.push({ input, messageId: options.messageId });
    await f.behavior.toolWait;
    if (f.behavior.toolError) throw f.behavior.toolError;
    return { ok: true, result: { lesson: "current" } };
  } };
  function command(messageId) {
    return { context: f.context, input: { messageId, nativeMessage: { messageId, message: "Teach this lesson" } },
      signal: signal.signal, tools,
      async beforeDispatch(native) { assert.equal(native.threadId, f.conversationId); },
      async accept(value) {
        assert.equal(value.conversationTurn.turnId, `authored-${messageId}`);
        assert.equal(value.nativeTurnId, f.entry.turn.id);
        accepted.push({ messageId, value });
      } };
  }
  const acquire = async () => f.entry;
  const options = { acquire, reportFailure: async () => {}, maximumToolCalls: 2 };
  function call(id, name = "inspect_lesson", input = { attemptId: "saved-attempt" }) {
    return f.entry.process.options.onControlRequest({ subtype: "mcp_message", server_name: "application",
      message: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: input,
        _meta: { "claudecode/toolUseId": id } } } }, { signal: signal.signal });
  }
  async function nativeTool(id, input = { attemptId: "saved-attempt" }, messageId = "") {
    await f.frame({ type: "assistant", uuid: `native-${id}`, message: { ...(messageId ? { id: messageId } : {}), content: [
      { type: "tool_use", id, name: "mcp__application__inspect_lesson", input }
    ] } });
  }
  return { ...f, get entry() { return f.entry; }, control, signal, accepted, effects, tools, command, options, call, nativeTool };
}

test("Claude supplied store adopts the actual canonical ACK before existing native application tools", async t => {
  const f = await claudeSuppliedToolFixture(t);
  const admitted = Promise.withResolvers();
  f.behavior.beforeAdmit = async () => { admitted.resolve(); await f.behavior.admissionWait; };
  const hold = Promise.withResolvers();
  f.behavior.admissionWait = hold.promise;
  const running = f.owner.run(f.control, f.command("tools-request"), f.options);
  void running.catch(() => {});
  await admitted.promise;
  assert.equal(f.entry.command.admitted, false);
  assert.equal(f.accepted.length, 0);
  await f.nativeTool("early-call");
  await assert.rejects(f.call("early-call"), /admitted native tool use/);
  assert.equal(f.effects.length, 0);
  hold.resolve();
  while (!f.accepted.length) await new Promise(resolve => setImmediate(resolve));
  const native = f.entry.process;
  assert.equal(typeof native.options.onControlRequest, "function");
  assert.equal(f.owner.applicationToolsSupported, true);
  await f.nativeTool("current-call");
  const response = await f.call("current-call");
  assert.equal(JSON.parse(response.mcp_response.result.content[0].text).ok, true);
  assert.equal(f.effects[0].messageId, "tools-request");
  await assert.rejects(f.call("forged-call"), /admitted native tool use/);
  await assert.rejects(f.call("current-call", "inspect_lesson", { attemptId: "foreign" }), /admitted native tool use/);
  await f.frame({ type: "result", subtype: "success", result: "Current lesson" });
  await running;
  assert.equal(f.entry.command, null);
  assert.equal(f.entry.process, native, "Original supplied-store completion retains its process");
  assert.equal(f.entry.turn.state, "completed");
});

test("Claude's calls past the tool-call limit are refused without running, telling it to answer, and its answer completes the turn", async t => {
  const f = await claudeSuppliedToolFixture(t);
  const running = f.owner.run(f.control, f.command("limited-request"), f.options);
  void running.catch(() => {});
  while (!f.accepted.length) await new Promise(resolve => setImmediate(resolve));
  // One message asks for three calls at once; the limit is two.
  for (const id of ["first-call", "second-call", "third-call"]) await f.nativeTool(id, undefined, "step-1");
  for (const id of ["first-call", "second-call"]) assert.equal(JSON.parse((await f.call(id)).mcp_response.result.content[0].text).ok, true);
  const refused = (await f.call("third-call")).mcp_response.result;
  assert.equal(refused.isError, true);
  const error = JSON.parse(refused.content[0].text).error;
  assert.equal(error.code, "assistant_tool_call_limit");
  assert.match(error.message, /answer the person from what you have gathered, and say what you could not check/u);
  assert.equal(f.effects.length, 2, "No call past the limit runs");
  await f.frame({ type: "result", subtype: "success", result: "Here is what I found, and what I could not check." });
  await running;
  assert.equal(f.entry.turn.state, "completed");
});

test("Claude's call in a later message, after its calls past the limit were refused, fails the turn", async t => {
  const f = await claudeSuppliedToolFixture(t);
  const running = f.owner.run(f.control, f.command("over-limit-request"), f.options);
  void running.catch(() => {});
  while (!f.accepted.length) await new Promise(resolve => setImmediate(resolve));
  // The limit of two is reached exactly at the end of the first message.
  for (const id of ["first-call", "second-call"]) await f.nativeTool(id, undefined, "step-1");
  for (const id of ["first-call", "second-call"]) await f.call(id);
  await f.nativeTool("third-call", undefined, "step-2");
  assert.equal((await f.call("third-call")).mcp_response.result.isError, true);
  await assert.rejects(f.nativeTool("fourth-call", undefined, "step-3"), { messageCode: "assistant.claude.toolCallLimit" });
  assert.equal(f.effects.length, 2);
  await f.frame({ type: "result", subtype: "success", result: "Stopped." });
  await running;
});

test("Claude supplied tools retain the originating tool message while steering adopts its own canonical ACK", async t => {
  const f = await claudeSuppliedToolFixture(t);
  const running = f.owner.run(f.control, f.command("first-tool-request"), f.options);
  void running.catch(() => {});
  while (!f.accepted.length) await new Promise(resolve => setImmediate(resolve));
  await f.nativeTool("first-owned-call");
  await f.owner.steer(f.control, f.command("steered-tool-request"), f.options);
  await f.nativeTool("steered-owned-call");
  await assert.rejects(f.call("first-owned-call"), /retired input/);
  await f.call("steered-owned-call");
  assert.deepEqual(f.effects.map(value => value.messageId), ["steered-tool-request"]);
  assert.deepEqual(f.accepted.map(value => value.messageId), ["first-tool-request", "steered-tool-request"]);
  await f.frame({ type: "result", subtype: "success", result: "Steered lesson" });
  await running;
  assert.equal(f.entry.command, null);
});

test("Claude supplied run joins existing native tool work before dropping its command custody", async t => {
  const f = await claudeSuppliedToolFixture(t);
  const running = f.owner.run(f.control, f.command("held-tool-request"), f.options);
  void running.catch(() => {});
  while (!f.accepted.length) await new Promise(resolve => setImmediate(resolve));
  const finishTool = Promise.withResolvers();
  f.behavior.toolWait = finishTool.promise;
  await f.nativeTool("held-native-call");
  const tool = f.call("held-native-call");
  while (!f.effects.length) await new Promise(resolve => setImmediate(resolve));
  let finished = false;
  const finishedRun = running.then(() => { finished = true; });
  await f.frame({ type: "result", subtype: "success", result: "Cannot overtake tool work" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  assert.ok(f.entry.command);
  assert.equal(f.final(), null, "A result observed before its original tool work finishes has no usable final proof");
  finishTool.resolve();
  await tool;
  await finishedRun;
  assert.equal(f.entry.command, null);
});


test("Claude current supplied turn reader refuses restored/process/account/closing stand-ins", async t => {
  const f = await claudeSuppliedToolFixture(t);
  const read = () => f.owner.readRetainedTurn(f.context.key, f.conversationId, { saved: { turnId: "saved", state: "active" }, current: true });
  assert.equal(read(), null);
  const running = f.owner.run(f.control, f.command("live-reader-request"), f.options);
  void running.catch(() => {});
  while (!f.accepted.length) await new Promise(resolve => setImmediate(resolve));
  assert.equal(read().id, f.entry.turn.id);
  const native = f.entry.process;
  f.entry.process = null;
  assert.equal(read(), null);
  f.entry.process = native;
  const account = f.entry.accountIdentity;
  f.entry.accountIdentity = "different-account";
  assert.equal(read(), null);
  f.entry.accountIdentity = account;
  f.entry.stopping = true;
  assert.equal(read(), null);
  f.entry.stopping = false;
  assert.equal(read().active, true);
  await f.frame({ type: "result", subtype: "success", result: "Complete live turn" });
  await running;
  assert.equal(read(), null, "A retained completed turn cannot admit a new effect");
  assert.equal(f.owner.readRetainedTurn(f.context.key, f.conversationId, { saved: null }).state, "completed",
    "Original read-only retained presentation remains unchanged");
});

test("Claude supplied current executor failure uses original Stop and command drain", async t => {
  const f = await claudeSuppliedToolFixture(t);
  const running = f.owner.run(f.control, f.command("current-effect-failure"), f.options);
  void running.catch(() => {});
  while (!f.accepted.length) await new Promise(resolve => setImmediate(resolve));
  const native = f.entry.process;
  let stops = 0;
  const stop = native.stop;
  native.stop = async () => { stops++; return stop.call(native); };
  f.behavior.toolError = new Error("Actual supplied executor failure");
  await f.nativeTool("owned-failure");
  await assert.rejects(f.call("owned-failure"), /Actual supplied executor failure/);
  await assert.rejects(running, /Actual supplied executor failure/);
  assert.equal(stops, 1);
  assert.equal(f.entry.process, null);
  assert.equal(f.entry.command, null);
  assert.equal(f.final(), null);
});

test("Claude admitted old executor failure cannot stop its accepted steering successor", async t => {
  const f = await claudeSuppliedToolFixture(t);
  const running = f.owner.run(f.control, f.command("old-held-effect"), f.options);
  void running.catch(() => {});
  while (!f.accepted.length) await new Promise(resolve => setImmediate(resolve));
  const native = f.entry.process;
  let stops = 0;
  const stop = native.stop;
  native.stop = async () => { stops++; return stop.call(native); };
  const held = Promise.withResolvers();
  f.behavior.toolWait = held.promise;
  await f.nativeTool("old-held-call");
  const old = f.call("old-held-call");
  void old.catch(() => {});
  while (!f.effects.length) await new Promise(resolve => setImmediate(resolve));
  await f.owner.steer(f.control, f.command("accepted-successor"), f.options);
  held.reject(new Error("Old admitted effect failed late"));
  await assert.rejects(old, /Old admitted effect failed late/);
  assert.equal(f.entry.command.messageId, "accepted-successor");
  assert.equal(f.entry.command.toolFailure, undefined);
  assert.equal(stops, 0);
  f.behavior.toolWait = undefined;
  await f.frame({ type: "result", subtype: "success", result: "Successor completed" });
  await running;
  assert.equal(stops, 0);
  assert.equal(f.entry.process, native);
});


test("Claude verified native cleanup retains interrupted checkpoint refusal without leaving saved work active", async t => {
  const f = await publishedClaudeFixture(t);
  await f.send("checkpoint-refused-stop");
  const native = f.entry.process;
  const refusal = new Error("Saved lesson checkpoint refused");
  let stopped = false;
  native.stop = async () => { stopped = true; return { exited: true, scopeEmpty: true }; };
  f.setBeforeState((_entry, event) => {
    if (event.state === "interrupted") {
      assert.equal(stopped, true, "Original native cleanup precedes the host checkpoint");
      throw refusal;
    }
  });
  const completion = f.entry.completion.promise;
  await assert.rejects(f.entry.nativeTurn.stopProcess("Broken stream"), error => error === refusal);
  assert.equal(f.entry.process, null);
  assert.equal(f.entry.executionId, "");
  assert.deepEqual(f.entry.exitProof, { exited: true, scopeEmpty: true });
  assert.equal(f.entry.turn.active, false);
  assert.equal(f.entry.turn.state, "interrupted");
  assert.equal(f.entry.turn.error, refusal.message);
  const settled = await completion;
  assert.equal(settled.status, "interrupted");
  assert.equal(settled.error, refusal.message);
  assert.equal(f.final(), null, "Refused checkpoint supplies no completed answer receipt");
  await f.reopen();
  assert.equal(f.entry.turn.active, false, "Original supplied store retained the truthful interruption");
  assert.equal(f.entry.turn.state, "interrupted");
});

// Retain the original supplied-store/native process fixture and drive it through
// the actual common runtime, including its completion-only admitted receipt.
async function suppliedCommonFixture(t, { tools = true, onDeliveryTiming, hostDeliveryStages, representation = "canonical", beforeToolWrite, signal, executeTool = async () => ({}) } = {}) {
  const f = await publishedClaudeFixture(t, { canonicalAdmission: true });
  const storage = createMemoryConversationStorage();
  const transcript = createConversationTranscript({ storage });
  const context = { actor: { id: "owner" }, surface: "app", signal };
  const admissions = [];
  const checkpoints = [];
  const actions = createActionCatalogue();
  actions.register({ contributorId: "lesson", domain: "lesson", actions: [{
    id: "lesson.inspect", version: 1, kind: "query", channels: ["automation"], surfaces: ["app"],
    permission: { require: "authenticated" },
    input: { schema: createSchema({}), mode: "replace" },
    output: { schema: createSchema({}), mode: "replace" }, execute: executeTool
  }] });
  let delivery;
  f.behavior.admit = event => transcript.writeConversationUserMessage("lesson", {
    messageId: event.messageId, text: event.message
  });
  f.behavior.publish = message => storage.write("lesson", async transaction => {
    const turnId = await transaction.nextTurnId();
    await transaction.appendMessage(turnId, { ...message, role: "assistant", messageId: message.id });
    const turn = await transaction.readTurn(turnId);
    f.messages.push(turn);
    return turn;
  });
  const binding = { sessionId: "lesson", namespace: f.context.key, engine: "claude", runtime: { store: {} },
    native: { owner: f.owner, preparation: { cleanup: () => ({ context: f.context, application: {
      readContext: async () => f.context, terminals: { close: async () => ({ ok: true }) }
    } }) } },
    admission() {}, prepareInput: async (input, _context, { deliveryTiming } = {}) => { deliveryTiming?.("host-prepared"); return input; },
    read: async () => ({ threadId: f.conversationId, configuration: { model: "native" },
      turn: f.owner.snapshot(f.entry), delivery }),
    readStream: async () => ({ messages: [] }),
    state: { read: async () => delivery, write: async value => { delivery = structuredClone(value); } },
    transcript: { history: async () => [], readConversationLog: () => transcript.readConversationLog("lesson"),
      hasMessage: id => transcript.conversationMessageIdExists("lesson", id),
      writeUserMessage: input => transcript.writeConversationUserMessage("lesson", input) },
    ...(tools ? { applicationTools: { storage: beforeToolWrite ? { ...storage, async write(...args) {
      await beforeToolWrite(); return storage.write(...args);
    } } : storage, prepareContext(actual, admission) {
      admissions.push(admission); return actual;
    } } } : {}) };
  const runtime = createConversationRuntime({ ...(tools ? { actions } : {}), authorize: () => true, onDeliveryTiming,
    hostDeliveryStages, host: { conversation: () => binding } });
  t.after(() => runtime.close());
  const conversation = await runtime.open({ id: "lesson", context, representation });
  f.setBeforeState((entry, event) => {
    if (event.state !== "completed") return;
    assert.equal(entry.turn.active, true, "Retained checkpoint still precedes saved idle state");
    assert.equal(entry.nativeTurn.read().active, false);
    const final = f.final();
    assert.ok(final, "The original canonical FINAL is available at the checkpoint");
    const admission = admissions.at(-1);
    if (tools) admission.assertCompletionCurrent();
    checkpoints.push({ final, admission });
  });
  async function loadContract(id = "contract") {
    await f.frame({ type: "assistant", uuid: `tool-${id}`, message: { content: [
      { type: "tool_use", id, name: "mcp__application__assistant_action_contract",
        input: { actionId: "lesson.inspect", version: 1 } }
    ] } });
    return f.entry.process.options.onControlRequest({ subtype: "mcp_message", server_name: "application",
      message: { jsonrpc: "2.0", id, method: "tools/call", params: { name: "assistant_action_contract",
        arguments: { actionId: "lesson.inspect", version: 1 }, _meta: { "claudecode/toolUseId": id } } }
    }, { signal: new AbortController().signal });
  }
  return { ...f, get entry() { return f.entry; }, runtime, conversation, binding, admissions, checkpoints, loadContract, storage, toolContext: context, testSignal: t.signal };
}

async function sendCommon(f, messageId) {
  const receipt = await f.conversation.send({ messageId, text: "Prepare the question." });
  while (!f.entry.command?.admitted) {
    f.testSignal.throwIfAborted();
    await new Promise(resolve => setImmediate(resolve));
  }
  return receipt;
}

test("Claude fast follow-up completes while the earlier common checkpoint is held", { timeout: 3_000 }, async t => {
  const f = await suppliedCommonFixture(t);
  await sendCommon(f, "checkpoint-follow-up");
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let checkpoints = 0;
  f.setBeforeState(async (_entry, event) => {
    if (event.state === "completed" && ++checkpoints === 1) {
      entered.resolve();
      await release.promise;
    }
  });
  const waiting = f.entry.completion.promise;
  await f.frame({ type: "result", subtype: "success", result: "First answer" });
  await entered.promise;
  try {
    await f.frame({ type: "user", uuid: "automatic", origin: { kind: "task-notification" } });
    await f.frame({ type: "result", subtype: "success", result: "Latest answer" });
  } finally { release.resolve(); }
  await f.conversation.wait();
  assert.equal(f.entry.turn.state, "completed");
  assert.equal((await waiting).text, "Latest answer");
  assert.equal(f.entry.process.stopped, undefined);
});

for (const failedSave of [false, true]) test(`Claude goal waits for common final saving, failedSave=${failedSave}`, { timeout: 5_000 }, async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let held = false;
  const f = await suppliedCommonFixture(t, { async beforeToolWrite() {
    if (!held && f.entry.turn.state === "completed") {
      held = true;
      entered.resolve();
      await release.promise;
      if (failedSave) throw new Error("Final save unavailable");
    }
  } });
  await sendCommon(f, "before-goal");
  await f.loadContract();
  const completing = f.frame({ type: "result", subtype: "success", result: "First answer" });
  await entered.promise;
  const command = { action: "set", objective: "Finish the checks", messageId: "finishing-goal",
    expectedSegmentId: `claude:${f.conversationId}` };
  f.setBeforeState(() => {});
  const goalChecked = Promise.withResolvers();
  f.binding.admission = (_context, operation) => { if (operation === "goal") goalChecked.resolve(); };
  let result;
  const setting = f.conversation.updateGoal(command).then(value => { result = value; return value; }, error => { result = error; throw error; });
  void setting.catch(() => {});
  try {
    await goalChecked.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(result, undefined, "The goal waits for the original final save before dispatch");
    assert.equal(f.entry.command, null);
  } finally { release.resolve(); }
  await completing;
  if (failedSave) {
    await assert.rejects(setting, { code: "conversation_storage_unavailable" });
    assert.equal(f.entry.command, null, "Failed saving must not dispatch a goal");
  } else {
    assert.equal((await setting).status, "accepted");
    assert.equal(f.entry.command.messageId, command.messageId);
    await f.frame({ type: "result", subtype: "success", result: "Checks complete" });
    await f.conversation.wait();
    assert.equal((await f.conversation.updateGoal(command)).duplicate, true);
    const log = await f.binding.transcript.readConversationLog();
    assert.equal(log.flatMap(turn => turn.messages).filter(message => message.messageId === command.messageId).length, 1);
  }
});

test("Claude delivery timing separates native acknowledgement from the held canonical receipt", { timeout: 10_000 }, async t => {
  const timings = [];
  const f = await suppliedCommonFixture(t, { onDeliveryTiming: event => timings.push(event), hostDeliveryStages: ["host-prepared"] });
  const writing = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.behavior.beforeAdmit = async () => { writing.resolve(); await release.promise; };
  const sending = f.conversation.send({ messageId: "timed-request", text: "Private message" });
  await writing.promise;
  assert.deepEqual(timings.map(event => event.stage), [
    "received", "preparation-started", "authorized", "history-read", "state-read", "request-saved", "host-prepared",
    "input-prepared", "provider-started", "duplicate-checked", "native-history-read", "process-ready", "prompt-rendered", "metadata-ready",
    "runtime-ready", "dispatch-started", "native-acknowledged"
  ]);
  release.resolve();
  assert.equal((await sending).status, "accepted");
  const admitted = timings.map(event => event.stage).slice(17);
  assert.deepEqual(admitted, ["receipt-written", "state-active", "receipt-persisted", "admission-authorized", "turn-located", "accepted"]);
  await f.frame({ type: "result", subtype: "success", result: "Public answer" });
  await f.conversation.wait();
  assert.equal(JSON.stringify(timings).includes("Private message"), false);
});

for (const tools of [true, false]) test(`Claude supplied common runtime checkpoints after its completion fence with tools=${tools}`, { timeout: 10_000 }, async t => {
  const f = await suppliedCommonFixture(t, { tools });
  const receipt = await sendCommon(f, "common-question");
  assert.equal(receipt.status, "accepted");
  assert.equal(typeof f.entry.command.finishIfCurrent, "function");
  if (tools) {
    await f.loadContract();
    assert.throws(() => f.admissions.at(-1).assertCompletionCurrent(), { code: "conversation_native_completion_message_stale" });
  } else assert.equal(f.entry.command.tools, undefined);
  await f.frame({ type: "result", subtype: "success", result: "Where would you try the application?", uuid: "question-final" });
  await f.conversation.wait();
  assert.equal(f.checkpoints.length, 1);
  assert.notEqual(f.checkpoints[0].final.conversationTurn.turnId, receipt.turnId,
    "The true native FINAL keeps its separate original carrier");
  assert.equal(f.entry.turn.state, "completed");
  assert.equal(f.entry.command, null);
  if (tools) f.admissions.at(-1).assertCompletionCurrent();
});

for (const worker of [false, true]) test(`Claude supplied common completion joins accepted steering and checkpoints only its own final, worker=${worker}`, { timeout: 10_000 }, async t => {
  const f = await suppliedCommonFixture(t);
  await sendCommon(f, "common-first");
  const native = f.entry.process;
  const send = native.client.send;
  native.client.supportsSendNow = () => true;
  native.client.interrupt = async () => { throw Error("Steering must not interrupt running tools or workers"); };
  if (worker) await f.frame({ type: "system", subtype: "task_started", task_id: "common-worker" });
  native.client.send = async (message, input) => {
    assert.equal(input.sendNow, undefined, "Steering is a plain queued user message");
    await f.frame({ type: "command_lifecycle", command_uuid: input.messageId, state: "queued" });
    await f.frame({ type: "command_lifecycle", command_uuid: input.messageId, state: "started" });
    await send(message, input);
  };
  await f.loadContract("first-contract");
  const first = f.admissions.at(-1);
  const legacyCompletion = f.entry.completion.promise;
  const receipt = await f.conversation.send({ messageId: "common-successor", text: "Use this new question.", steer: true });
  assert.equal(receipt.status, "accepted");
  assert.equal(f.entry.completion.promise, legacyCompletion, "Original same-turn steering retains the direct wait owner");
  while (f.entry.command.messageId !== "common-successor") {
    f.testSignal.throwIfAborted();
    await new Promise(resolve => setImmediate(resolve));
  }
  await f.loadContract("successor-contract");
  assert.throws(() => first.assertCompletionCurrent(), { code: "conversation_native_completion_message_stale" });
  await f.frame({ type: "result", subtype: "success", result: "The successor question", uuid: "successor-final" });
  if (worker) {
    assert.equal(f.checkpoints.length, 0, "Foreground completion cannot checkpoint live background work");
    await f.frame({ type: "system", subtype: "task_notification", task_id: "common-worker", status: "completed" });
    assert.equal(f.checkpoints.length, 0);
    await f.frame({ type: "result", subtype: "success", result: "The successor question", uuid: "successor-final" });
  }
  await f.conversation.wait();
  assert.equal((await legacyCompletion).status, "completed");
  assert.equal(f.checkpoints.length, 1);
  assert.equal(f.checkpoints[0].final.inputMessageId, claudeNativeMessageId("common-successor"));
  assert.equal(f.checkpoints[0].admission.messageId, "common-successor");
  assert.throws(() => first.assertCompletionCurrent(), { code: "conversation_native_completion_message_stale" });
});

for (const preceding of [null, "task_updated", "background_tasks_changed"])
test(`Claude background completion retains admitted tools until the main continuation answers: ${preceding}`, { timeout: 5_000 }, async t => {
  const f = await suppliedCommonFixture(t);
  await sendCommon(f, "background-authority");
  await f.loadContract("before-background");
  await f.frame({ type: "system", subtype: "task_started", task_id: "worker" });
  await f.frame({ type: "result", subtype: "success", result: "The worker is running." });
  if (preceding) {
    await f.frame(preceding === "task_updated"
      ? { type: "system", subtype: preceding, task_id: "worker", patch: { status: "completed" } }
      : { type: "system", subtype: preceding, tasks: [] });
    await new Promise(resolve => setImmediate(resolve));
  }
  await f.frame({ type: "system", subtype: "task_notification", task_id: "worker", status: "completed" });
  // The process delivers the task's completed notice before the main model
  // consumes it. Let the existing runtime finish any incorrectly queued cleanup.
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await f.frame({ type: "user", uuid: "worker-notice", origin: { kind: "task-notification" } });
  const response = await f.loadContract("after-background");
  assert.equal(JSON.parse(response.mcp_response.result.content[0].text).ok, true);
  assert.equal(f.checkpoints.length, 0, "Worker completion is not the main answer's checkpoint");
  await f.frame({ type: "result", subtype: "success", result: "Worker evidence checked." });
  await f.conversation.wait();
  assert.equal(f.checkpoints.length, 1);
  assert.equal(f.checkpoints[0].final.text, "Worker evidence checked.");
  assert.equal(f.entry.command, null, "The actual final still releases application authority");
});

test("Claude supplied completion retains the original waiter when a reserved successor is rejected before dispatch", { timeout: 10_000 }, async t => {
  const f = await suppliedCommonFixture(t);
  await sendCommon(f, "unreplaced-first");
  await f.loadContract();
  const first = f.admissions.at(-1);
  const legacyCompletion = f.entry.completion.promise;
  const preparing = Promise.withResolvers();
  const held = Promise.withResolvers();
  f.binding.prepareInput = async () => { preparing.resolve(); await held.promise; };
  const steering = f.conversation.send({ messageId: "never-dispatched-successor", text: "Rejected before native work.", steer: true });
  void steering.catch(() => {});
  await preparing.promise;
  await f.frame({ type: "result", subtype: "success", result: "The still-current question", uuid: "unreplaced-final" });
  assert.equal(f.checkpoints.length, 0);
  held.reject(new Error("The host rejected preparation before dispatch."));
  await assert.rejects(steering, /host rejected preparation/);
  await f.conversation.wait();
  assert.equal((await legacyCompletion).status, "completed");
  assert.equal(f.checkpoints.length, 1);
  assert.equal(f.checkpoints[0].final.inputMessageId, claudeNativeMessageId("unreplaced-first"));
  first.assertCompletionCurrent();
});

for (const cancelled of [false, true]) test(`Claude supplied native settlement releases its queue while reserved steering waits, cancelled=${cancelled}`, { timeout: 10_000 }, async t => {
  const f = await suppliedCommonFixture(t);
  await sendCommon(f, "reserved-first");
  await f.loadContract();
  const first = f.admissions.at(-1);
  const preparing = Promise.withResolvers();
  const held = Promise.withResolvers();
  f.binding.prepareInput = async input => { preparing.resolve(); await held.promise; return input; };
  const steering = f.conversation.send({ messageId: "reserved-successor", text: "A reserved new instruction.", steer: true });
  void steering.catch(() => {});
  await preparing.promise;
  const legacyCompletion = f.entry.completion.promise;
  let cancellation;
  try {
    await f.frame({ type: "result", subtype: "success", result: "The prior question", uuid: "reserved-final" });
    assert.equal(f.entry.nativeTurn.read().active, false);
    assert.equal(f.entry.turn.active, true);
    assert.equal(f.checkpoints.length, 0, "Native queue does not await the reserved common admission");
    assert.throws(() => first.assertCompletionCurrent(), { code: "conversation_native_completion_message_stale" });
    if (cancelled) cancellation = f.conversation.cancel();
  } finally { held.resolve(); }
  await cancellation;
  await assert.rejects(steering);
  assert.equal((await legacyCompletion).status, "interrupted", "Legacy wait keeps its original settlement and cleanup result");
  await f.conversation.wait();
  assert.equal(f.checkpoints.length, 0);
  assert.equal(f.final(), null, "Rejected steering or Stop cannot revive the prior FINAL");
  assert.equal(f.entry.process, null);
  assert.equal(f.entry.command, null);
  assert.throws(() => first.assertCompletionCurrent());
});

// Claude writes a person's message into its pipe; its acknowledgement and every
// later frame arrive in order on the process's reader, never inside the write.
// Whether a promise is still pending, read without waiting for it: a settled
// promise's reaction runs before the probe's own.
async function stillPending(promise) {
  const settled = Symbol("settled");
  const probe = Promise.resolve(promise).then(() => settled, () => settled);
  return await Promise.race([probe, Promise.resolve().then(() => "pending")]) !== settled;
}

function holdClaudeWrites(native) {
  const send = native.client.send;
  const written = Promise.withResolvers();
  native.client.send = async (_message, input) => {
    native.client.send = send;
    written.resolve(input.messageId);
  };
  return written.promise;
}

test("a person's message while Claude waits on background tasks is delivered, and so is the next one", { timeout: 10_000 }, async t => {
  const f = await suppliedCommonFixture(t);
  await sendCommon(f, "background-first");
  f.setBeforeState(() => {});
  await f.frame({ type: "system", subtype: "task_started", task_id: "build", task_type: "local_bash" });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.setBeforeState(async (entry, event) => {
    if (event.state !== "active" || entry.turn.phase !== "background") return;
    f.setBeforeState(() => {});
    entered.resolve();
    await release.promise;
  });
  const written = holdClaudeWrites(f.entry.process);
  const result = f.frame({ type: "result", subtype: "success", result: "Build started" });
  await entered.promise;
  const steering = f.conversation.send({ messageId: "while-waiting", text: "Also check the logs.", steer: true });
  void steering.catch(() => {});
  const uuid = await written;
  release.resolve();
  await result;
  await f.frame({ type: "command_lifecycle", command_uuid: uuid, state: "queued" });
  assert.equal((await steering).status, "accepted");
  await f.frame({ type: "system", subtype: "task_notification", task_id: "build", status: "completed" });
  await f.frame({ type: "command_lifecycle", command_uuid: uuid, state: "started" });
  await f.frame({ type: "result", subtype: "success", result: "Logs checked" });
  await f.conversation.wait();
  assert.equal(f.entry.turn.state, "completed");
  assert.equal((await f.conversation.send({ messageId: "after-background", text: "Next question" })).status, "accepted");
});

for (const [recorded, restarted] of [[false, false], [true, false], [false, true]]) test(`a message lost with its failed Claude process never blocks the next message, recorded=${recorded}${restarted ? ", Claude restarted" : ""}`, { timeout: 10_000 }, async t => {
  const f = await suppliedCommonFixture(t);
  await sendCommon(f, "failing-first");
  f.setBeforeState(() => {});
  const native = f.entry.process;
  const written = holdClaudeWrites(native);
  const steering = f.conversation.send({ messageId: "lost-with-process", text: "Also check the logs.", steer: true });
  void steering.catch(() => {});
  const uuid = await written;
  if (recorded) {
    // Claude saved the message in its history before its process ended.
    const directory = path.join(f.context.workdir, "projects", f.context.workdir.replace(/[^a-zA-Z0-9]/gu, "-"));
    await mkdir(directory, { recursive: true });
    await appendFile(path.join(directory, `${f.conversationId}.jsonl`),
      `${JSON.stringify({ type: "user", uuid, message: { content: "Also check the logs." } })}\n`);
  }
  // The process's reader reports its failure, as when Claude exits or one of its frames cannot be handled.
  await native.options.onFailure(new Error("Claude exited unexpectedly."));
  await assert.rejects(steering);
  assert.equal(f.entry.process, null);
  // A new Claude process can never record a prompt written to the one that failed.
  if (restarted) assert.notEqual(await f.owner.ensureProcess(f.entry), native);
  assert.equal((await f.conversation.send({ messageId: "after-failure", text: "Next question" })).status, "accepted");
  const sent = (await f.binding.transcript.readConversationLog()).flatMap(turn => turn.messages).map(message => message.messageId);
  assert.equal(sent.includes("lost-with-process"), recorded, "Only Claude's own record makes the lost message delivered");
  assert.ok(sent.includes("after-failure"));
});

// After a Stop whose cleanup was not confirmed, the conversation's next Stop retries it: Claude's own turn record says
// that Stop's person, never the shutdown's stop, which a cleanup retry with no context made it say.
test("a Stop that retries an unconfirmed cleanup records its person's stop on Claude's own turn record", { timeout: 10_000 }, async t => {
  const f = await suppliedCommonFixture(t);
  await sendCommon(f, "stop-retry");
  // Claude answers the interrupt without ending its turn, so the Stop stops the process, which is not confirmed.
  f.entry.process.client.interrupt = async () => ({});
  let allowed = false;
  t.after(() => { allowed = true; });
  f.entry.process.stop = async () => ({ scopeEmpty: allowed, exited: allowed });
  const deadlines = holdDeadlines(t, stopDeadlineMs);
  await deadlines.expire(assert.rejects(f.conversation.cancel()));
  allowed = true;
  await f.conversation.cancel();
  assert.deepEqual([f.entry.turn.error, f.entry.turn.stopped?.by], ["Stopped by someone.", "person"]);
});

test("Claude supplied common checkpoint failure preserves original refusal and native cleanup", { timeout: 10_000 }, async t => {
  const f = await suppliedCommonFixture(t);
  await sendCommon(f, "refused-common-question");
  await f.loadContract();
  const refusal = new Error("The original lesson checkpoint refused this completion.");
  f.setBeforeState((entry, event) => {
    if (event.state !== "completed") return;
    assert.equal(entry.turn.active, true);
    f.admissions.at(-1).assertCompletionCurrent();
    throw refusal;
  });
  await f.frame({ type: "result", subtype: "success", result: "Never delivered", uuid: "refused-final" });
  const state = await f.conversation.wait();
  assert.equal(state.error, refusal.message);
  assert.equal(f.final(), null);
  assert.equal(f.entry.process, null);
  assert.equal(f.entry.command, null);
  assert.equal(f.entry.turn.active, false);
});


// Vibe64's Stop reaches the owner as the conversation's cancel, while the
// person's command still runs.
test("a person's Stop of a running command keeps Claude's process and its background task", async t => {
  const f = await claudeSuppliedToolFixture(t);
  const running = f.owner.run(f.control, f.command("stopped-command"), f.options);
  while (!f.accepted.length) await new Promise(resolve => setImmediate(resolve));
  await f.startTask("background-agent");
  const native = f.entry.process;
  await f.owner.cancel(f.control, { ...f.options, context: { ...f.context, actor: { id: "kim", displayName: "Kim Ito" } } });
  await running;
  assert.equal(native.stops, 0, "Neither the Stop nor the command's end stops the process");
  assert.equal(f.entry.process, native);
  assert.deepEqual([f.entry.turn.state, f.entry.turn.active, f.entry.nativeTurn.read().backgroundTasks], ["interrupted", false, 1]);
  // The turn record its host saves says the shared stop: who stopped it, from the Stop's own context, and when.
  assert.deepEqual([f.entry.turn.error, f.entry.turn.stopped?.by, f.entry.turn.stopped?.name], ["Stopped by Kim Ito.", "person", "Kim Ito"]);
});

// The runtime ends a command it runs by aborting it: a stop's reason (its time limit) says that stop on Claude's own
// turn record, and a reason that is no stop (a failure) records that failure, with no one's stop, never the command's
// person.
test("Claude records the time limit's stop, and a failure as that failure, on its own turn record", async t => {
  const limit = { message: "The conversation request exceeded its time limit.", stopped: { by: "timeLimit", at: new Date().toISOString() } };
  for (const [name, reason, expected] of [
    ["limited", Object.assign(new Error(limit.message), { stopped: limit.stopped }), [limit.message, "timeLimit"]],
    ["failed", new Error("An application effect failed."), ["An application effect failed.", undefined]]
  ]) {
    const f = await claudeSuppliedToolFixture(t);
    const command = { ...f.command(name), context: { ...f.context, actor: { id: "kim", displayName: "Kim Ito" } } };
    const running = f.owner.run(f.control, command, f.options);
    while (!f.accepted.length) await new Promise(resolve => setImmediate(resolve));
    f.signal.abort(reason);
    await running.catch(() => {});
    assert.deepEqual([f.entry.turn.error, f.entry.turn.stopped?.by], expected, `${name}: Claude's turn record`);
  }
});

// A Stop's sentence says why the turn stopped, never what became of Claude's process: a Stop whose process exit is not
// confirmed says so, and its turn is never recorded as a completed stop, as the process may still run.
test("a person's Stop whose Claude process exit is not confirmed says so, never that the turn stopped", async t => {
  const f = await claudeSuppliedToolFixture(t);
  const running = f.owner.run(f.control, f.command("stop-unconfirmed"), f.options);
  const failedRun = assert.rejects(running, error => error.cleanupFailed === true);
  while (!f.accepted.length) await new Promise(resolve => setImmediate(resolve));
  // Claude answers the interrupt without ending its turn, so the Stop stops the process, whose exit is not confirmed.
  f.entry.process.client.interrupt = async () => ({});
  let allowed = false;
  t.after(() => { allowed = true; });
  f.entry.process.stop = async () => ({ scopeEmpty: allowed, exited: allowed });
  const deadlines = holdDeadlines(t, stopDeadlineMs);
  const person = { ...f.context, actor: { id: "kim", displayName: "Kim Ito" } };
  await deadlines.expire(assert.rejects(f.owner.cancel(f.control, { ...f.options, context: person }), { code: "claude_stop_unconfirmed" }));
  await failedRun;
  assert.equal(f.entry.observationError, "Claude process exit has not been confirmed. Try Stop again.");
  assert.equal(f.entry.turn.stopped, undefined, "The turn is not recorded as stopped");
  assert.notEqual(f.entry.turn.error, "Stopped by Kim Ito.");
  allowed = true;
  await f.owner.cancel(f.control, { ...f.options, context: person });
});

// A prompt Claude never acknowledged fails as such when a Stop ends it: its sender sees it was not delivered.
test("a prompt Claude never acknowledged fails as unacknowledged when a person's Stop ends it", async t => {
  const f = await claudeSuppliedToolFixture(t);
  const admitted = Promise.withResolvers();
  const hold = Promise.withResolvers();
  t.after(() => hold.resolve());
  f.behavior.beforeAdmit = async () => { admitted.resolve(); await hold.promise; };
  const running = f.owner.run(f.control, f.command("unacknowledged"), f.options);
  const refused = assert.rejects(running, { message: "Claude stopped before acknowledging the prompt." });
  await admitted.promise;
  f.entry.process.client.interrupt = async () => ({});
  const deadlines = holdDeadlines(t, stopDeadlineMs);
  const person = { ...f.context, actor: { id: "kim", displayName: "Kim Ito" } };
  await deadlines.expire(f.owner.cancel(f.control, { ...f.options, context: person }).catch(() => {}));
  await refused;
});

test("Claude failed Stop retains cleanup for an explicit retry without a hidden second attempt", async t => {
  const f = await claudeSuppliedToolFixture(t);
  const running = f.owner.run(f.control, f.command("stop-retry"), f.options);
  const failedRun = assert.rejects(running, error => error.cleanupFailed === true);
  while (!f.accepted.length) await new Promise(resolve => setImmediate(resolve));
  // Claude answers the interrupt without ending its turn, so the Stop stops the process.
  f.entry.process.client.interrupt = async () => ({});
  let stops = 0;
  let allowed = false;
  t.after(() => { allowed = true; });
  f.entry.process.stop = async () => { stops++; return { scopeEmpty: allowed, exited: allowed }; };
  const deadlines = holdDeadlines(t, stopDeadlineMs);
  await deadlines.expire(assert.rejects(f.owner.cancel(f.control, { context: f.context, ...f.options }), { code: "claude_stop_unconfirmed" }));
  await failedRun;
  assert.equal(stops, 1, "Turn failure must not retry unconfirmed cleanup behind the caller");
  allowed = true;
  await f.owner.cancel(f.control, { context: f.context, ...f.options });
  assert.equal(stops, 2);
  assert.equal(f.entry.turn.active, false);
});


for (const scope of ["session", "conversation"]) test(`Claude ${scope} close stops pending initialization before waiting for preparation`, { timeout: 3000 }, async t => {
  const f = await publishedClaudeFixture(t);
  const entered = Promise.withResolvers();
  const initialization = Promise.withResolvers();
  f.behavior.initialize = async native => {
    native.stop = async () => {
      initialization.reject(new Error("Startup stopped"));
      return { scopeEmpty: true, exited: true };
    };
    entered.resolve();
    await initialization.promise;
  };
  const preparing = f.owner.ensureProcess(f.entry);
  const rejected = assert.rejects(preparing, /Startup stopped/);
  await entered.promise;
  const closed = scope === "conversation" ? f.owner.close(f.entry) :
    f.owner.closeSession(f.context, { readContext: async () => f.context,
      terminals: { close: async () => ({ ok: true, closed: 0 }) } });
  let timer;
  try {
    await Promise.race([closed, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Session close waited for initialization before stopping it")), 300);
    })]);
    await rejected;
    assert.equal(f.entry.executionId, "");
  } finally {
    clearTimeout(timer);
    initialization.reject(new Error("Startup stopped"));
    await Promise.allSettled([closed, preparing, rejected]);
  }
});

test("Claude Stop cancels configuration that has not started its native process", async t => {
  const f = await publishedClaudeFixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.behavior.configure = async () => { entered.resolve(); await release.promise; };
  const preparing = f.owner.ensureProcess(f.entry);
  await entered.promise;
  await f.entry.nativeTurn.stopProcess();
  release.resolve();
  await assert.rejects(preparing, /stopped|closing/);
  assert.equal(f.processes.length, 0, "Stopped configuration must not launch Claude later");
});

// The application has persisted dispatch intent, but the native guard has not
// written anything. Its rejection must clear that intent, not trap Retry forever.
test("Claude supplied runtime records rejection when the native turn ends before the pipe write", { timeout: 10_000 }, async t => {
  const f = await suppliedCommonFixture(t, { representation: "native" });
  let rejected = 0;
  let sent = 0;
  f.behavior.initialize = native => {
    const send = native.client.send;
    native.client.send = (...args) => { sent += 1; return send(...args); };
  };
  await assert.rejects(f.conversation.send({
    messageId: "stopped-before-write", text: "Do the work",
    onPromptSending() { f.entry.nativeTurn.stop(); },
    onPromptRejected() { rejected += 1; }
  }), error => error.delivery === "not-sent");
  assert.equal(sent, 0);
  assert.equal(rejected, 1);
  assert.equal(f.messages.length, 0);
});

test("only natural completion marks a rejected steer eligible for ordinary Send; Stop and cancellation do not", async () => {
  for (const ending of ["complete", "stop", "cancel"]) {
    const f = fixture();
    await f.send();
    if (ending === "complete") await f.turn.receive({ type: "result", subtype: "success", result: "Done" });
    else if (ending === "stop") f.turn.stop();
    else await f.turn.interrupt(f.client);
    let writes = 0;
    f.client.send = async () => { writes += 1; };
    await assert.rejects(f.send("late"), error => {
      assert.equal(error.delivery, "not-sent");
      assert.equal(error.code, ending === "complete" ? "conversation_steer_turn_finished" : "assistant_claude_turn_failed");
      assert.equal(error.statusCode, ending === "complete" ? 409 : undefined);
      return true;
    });
    assert.equal(writes, 0);
    f.turn.stop();
  }
});

test("a late steer distinguishes completed work from Stop, cancellation and idle state", async () => {
  for (const ending of ["complete", "stop", "cancel", "idle"]) {
    const f = fixture();
    await f.send();
    if (ending === "complete" || ending === "idle") {
      await f.turn.receive({ type: "result", subtype: "success", result: "Done" });
      if (ending === "idle") f.turn.reset();
    } else if (ending === "stop") f.turn.stop();
    else await f.turn.interrupt(f.client);
    let interrupts = 0;
    f.client.interrupt = async () => { interrupts += 1; };
    await assert.rejects(f.turn.prepareSteering(), error => {
      assert.equal(error.delivery, "not-sent");
      assert.equal(error.code, ending === "complete" ? "conversation_steer_turn_finished" : "assistant_claude_turn_failed");
      assert.equal(error.statusCode, ending === "complete" ? 409 : undefined);
      return true;
    });
    assert.equal(interrupts, 0);
    f.turn.stop();
  }
});

test("consecutive steers queue together without waiting for or sending an interrupt", async () => {
  const { turn, send, client, events } = fixture();
  client.interrupt = async () => assert.fail("Steering never interrupts");
  await send();
  for (const id of ["second", "third"]) {
    await turn.prepareSteering();
    await send(id);
  }
  assert.equal(turn.read().pendingCommands, 3);
  await turn.receive({ type: "result", subtype: "success", result: "All three handled" });
  assert.deepEqual([turn.read().status, turn.read().pendingCommands], ["completed", 0]);
  assert.deepEqual(events.filter(event => event.type === "diagnostic" && event.stage === "steering_queued").length, 2);
});

// Claude Code reads a queued message only when the running tool call returns. A
// foreground wait (`until …; do sleep 20; done`) held a person's question for ten
// minutes, so a waiting steer moves foreground work to the background instead.
function steeringFixture() {
  const f = fixture();
  const requests = [];
  f.client.interrupt = async () => assert.fail("Steering never interrupts");
  f.client.request = async request => { requests.push(request); return {}; };
  // Claude Code acknowledges streamed input as queued; the replay comes when it reads it.
  f.client.send = async (_message, { messageId }) => {
    await f.turn.receive({ type: "command_lifecycle", command_uuid: messageId, state: "queued" });
  };
  async function read(id) {
    const uuid = claudeNativeMessageId(id);
    await f.turn.receive({ type: "command_lifecycle", command_uuid: uuid, state: "started" });
    await f.turn.receive({ type: "user", uuid });
  }
  return { ...f, requests, read };
}

test("a steer queued behind a running command asks Claude to background it, never to interrupt it", async () => {
  const { turn, send, read, requests, events } = steeringFixture();
  await send();
  await read("first");
  await turn.receive({ type: "assistant", uuid: "wait-call", message: { id: "wait-api", stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "wait", name: "Bash", input: { command: "until grep -q done out; do sleep 20; done" } }] } });
  await turn.receive({ type: "system", subtype: "task_started", task_id: "wait-task" });
  assert.deepEqual(requests, [], "A first message and its commands stay in the foreground");
  await turn.prepareSteering();
  await send("question", { steer: true });
  await delay(0);
  assert.deepEqual(requests, [{ subtype: "background_tasks" }]);
  assert.equal(events.filter(event => event.type === "diagnostic" && event.stage === "steering_backgrounded").length, 1);
  await turn.receive({ type: "user", uuid: "wait-result", message: { content: [{ type: "tool_result", tool_use_id: "wait",
    content: "Command was manually backgrounded by user with ID: wait-task." }] } });
  await read("question");
  await turn.receive({ type: "system", subtype: "task_started", task_id: "later-task" });
  await delay(0);
  assert.equal(requests.length, 1, "A message Claude has read no longer moves work");
  turn.stop();
});

test("a steer still waiting when Claude starts another command backgrounds that command too", async () => {
  const { turn, send, read, requests } = steeringFixture();
  await send();
  await read("first");
  // The person writes while Claude is choosing its next tool: nothing runs yet.
  await turn.prepareSteering();
  await send("question", { steer: true });
  await turn.receive({ type: "system", subtype: "task_started", task_id: "new-wait" });
  await delay(0);
  assert.deepEqual(requests, [{ subtype: "background_tasks" }, { subtype: "background_tasks" }]);
  await read("question");
  turn.stop();
});

test("a steer during Claude's follow-up to a finished background task moves that follow-up's command", async () => {
  const { turn, send, read, requests } = steeringFixture();
  await send();
  await read("first");
  await turn.receive({ type: "system", subtype: "task_started", task_id: "verify" });
  await turn.receive({ type: "result", subtype: "success", result: "Verification runs in the background." });
  await turn.receive({ type: "command_lifecycle", command_uuid: claudeNativeMessageId("first"), state: "completed" });
  assert.deepEqual([turn.read().phase, turn.read().pendingCommands], ["background", 0]);
  // Claude reads the task notification and starts waiting in the foreground.
  await turn.receive({ type: "system", subtype: "task_notification", task_id: "verify", status: "completed" });
  await turn.receive({ type: "system", subtype: "task_started", task_id: "follow-up-wait" });
  assert.deepEqual(requests, []);
  await turn.prepareSteering();
  await send("question", { steer: true });
  await delay(0);
  assert.deepEqual(requests, [{ subtype: "background_tasks" }]);
  await read("question");
  turn.stop();
});

// Frame shapes from Claude Code 2.1.308/2.1.319 stream-json: a person wrote while
// a foreground wait loop with `timeout: 150000` ran. Steering backgrounded it, the
// call lost its limit, and the wait held the turn in its background phase for
// thirty minutes. The moved call stops at its own limit, as in the foreground.
const flushControls = () => new Promise(setImmediate);
for (const [timeout, limitMs] of [[150_000, 150_000], [undefined, 120_000]]) {
  test(`a command steering moves to the background still stops at its own limit, timeout=${timeout}`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const { turn, send, read, requests, events } = steeringFixture();
    await send();
    await read("first");
    await turn.receive({ type: "assistant", uuid: "wait-call", message: { id: "wait-api", stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "toolu_wait", name: "Bash", input: {
        command: "until grep -q ready status.txt; do sleep 5; done", description: "Wait for the status file",
        ...(timeout ? { timeout } : {}) } }] } });
    await turn.receive({ type: "system", subtype: "task_started", task_id: "b0wait", tool_use_id: "toolu_wait",
      description: "Wait for the status file", task_type: "local_bash", is_backgrounded: false });
    t.mock.timers.tick(60_000);
    await turn.prepareSteering();
    await send("question", { steer: true });
    await flushControls();
    assert.deepEqual(requests, [{ subtype: "background_tasks" }]);
    await turn.receive({ type: "system", subtype: "task_updated", task_id: "b0wait", patch: { is_backgrounded: true } });
    await turn.receive({ type: "user", uuid: "wait-result", message: { content: [{ type: "tool_result", tool_use_id: "toolu_wait",
      content: "Command was manually backgrounded by user with ID: b0wait. Output is being written to: /tmp/b0wait.output" }] } });
    await read("question");
    await turn.receive({ type: "result", subtype: "success", result: "Here is the answer." });
    await turn.receive({ type: "command_lifecycle", command_uuid: claudeNativeMessageId("first"), state: "completed" });
    await turn.receive({ type: "command_lifecycle", command_uuid: claudeNativeMessageId("question"), state: "completed" });
    assert.deepEqual([turn.read().active, turn.read().phase], [true, "background"]);

    t.mock.timers.tick(limitMs - 60_001);
    await flushControls();
    assert.deepEqual(requests, [{ subtype: "background_tasks" }], "The call still has time left");
    t.mock.timers.tick(1);
    await flushControls();
    assert.deepEqual(requests, [{ subtype: "background_tasks" }, { subtype: "stop_task", task_id: "b0wait" }],
      "The moved call is stopped when its own limit passes");
    assert.equal(events.filter(event => event.type === "diagnostic" && event.stage === "steered_command_limit").length, 1);
    // Claude stops the task and reports it: the answered turn settles with its
    // answer at once. An answer Claude writes to that notification reopens it.
    await turn.receive({ type: "system", subtype: "task_notification", task_id: "b0wait", status: "stopped" });
    assert.deepEqual([turn.read().active, turn.read().status, turn.read().text], [false, "completed", "Here is the answer."]);
    await turn.receive({ type: "user", uuid: "stopped-notice", origin: { kind: "task-notification" } });
    await turn.receive({ type: "result", subtype: "success", result: "The wait hit its time limit." });
    assert.deepEqual([turn.read().active, turn.read().phase, turn.read().status], [false, "", "completed"]);
    assert.deepEqual(events.filter(event => event.type === "settled").map(event => event.text),
      ["Here is the answer.", "The wait hit its time limit."]);
  });
}

test("steering leaves deliberate background commands and finished commands to run their course", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { turn, send, read, requests } = steeringFixture();
  await send();
  await read("first");
  await turn.receive({ type: "assistant", uuid: "server-call", message: { id: "server-api", stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "toolu_server", name: "Bash", input: { command: "npm run dev", timeout: 60_000, run_in_background: true } }] } });
  await turn.receive({ type: "system", subtype: "task_started", task_id: "b0server", tool_use_id: "toolu_server",
    description: "Start the dev server", task_type: "local_bash", is_backgrounded: true });
  await turn.receive({ type: "assistant", uuid: "build-call", message: { id: "build-api", stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "toolu_build", name: "Bash", input: { command: "npm run build", timeout: 90_000 } }] } });
  await turn.receive({ type: "system", subtype: "task_started", task_id: "b0build", tool_use_id: "toolu_build",
    description: "Build", task_type: "local_bash", is_backgrounded: false });
  await turn.prepareSteering();
  await send("question", { steer: true });
  await flushControls();
  assert.deepEqual(requests, [{ subtype: "background_tasks" }]);
  t.mock.timers.tick(30_000);
  await turn.receive({ type: "system", subtype: "task_notification", task_id: "b0build", status: "completed" });
  t.mock.timers.tick(30 * 60_000);
  await flushControls();
  assert.deepEqual(requests, [{ subtype: "background_tasks" }], "Neither the dev server nor the finished build is stopped");
  assert.equal(turn.read().backgroundTasks, 1);
  turn.stop();
});

test("a refused background request leaves the steer delivered and reports it", async () => {
  const { turn, send, read, requests, client, events } = steeringFixture();
  await send();
  await read("first");
  client.request = async request => { requests.push(request); throw new Error("Unsupported control request: background_tasks"); };
  await turn.prepareSteering();
  await send("question", { steer: true });
  await delay(0);
  assert.deepEqual(requests, [{ subtype: "background_tasks" }]);
  assert.equal(turn.read().pendingCommands, 2, "The steer stays delivered and queued for Claude");
  const failed = events.find(event => event.type === "diagnostic" && event.stage === "steering_background_failed");
  assert.equal(failed?.error, "Unsupported control request: background_tasks");
  turn.stop();
});

test("folded internal command preserves the original published answer owner", async t => {
  const f = await publishedClaudeFixture(t);
  await f.send();
  await f.frame({ type: "command_lifecycle", command_uuid: "internal-notification", state: "started" });
  await f.frame({ type: "command_lifecycle", command_uuid: "internal-notification", state: "completed" });
  await f.frame({ type: "result", subtype: "success", result: "The user's answer" });
  await f.frame({ type: "command_lifecycle", command_uuid: claudeNativeMessageId("request"), state: "completed" });
  assert.equal(f.entry.turn.active, false);
  assert.equal(f.final()?.text, "The user's answer");
});


test("a steer never depends on the interrupt control: an unresponsive interrupt cannot fail or stop it", async t => {
  const f = await publishedClaudeFixture(t);
  await f.send("original-input");
  const native = f.entry.process;
  let interrupts = 0;
  native.client.interrupt = async () => { interrupts++; throw new Error("Interrupt was not acknowledged"); };
  const receipt = await f.send("steer-input");
  assert.deepEqual([receipt.delivered, receipt.deliveryMode], [true, "steer"]);
  assert.equal(interrupts, 0);
  assert.equal(f.entry.process, native, "Steering keeps the running process and its tools");
  assert.equal(f.entry.nativeTurn.read().active, true);
});


test("failed Stop cleanup after interrupt failure retains the cleanup error and execution custody", async t => {
  const f = await publishedClaudeFixture(t);
  await f.send("original-input");
  const native = f.entry.process;
  const originalStop = native.stop;
  native.client.interrupt = async () => { throw new Error("Interrupt was not acknowledged"); };
  native.stop = async () => ({ scopeEmpty: false, exited: false });
  try {
    await assert.rejects(f.owner.interrupt(f.entry), error => error.code === "claude_stop_unconfirmed");
    assert.equal(f.entry.process, native);
    assert.ok(f.entry.executionId);
  } finally { native.stop = originalStop; }
});

for (const stage of ["preparation", "native-ready"]) test(`cancelled Claude goal cannot dispatch after ${stage}`, { timeout: 5_000 }, async t => {
  const controller = new AbortController();
  const f = await suppliedCommonFixture(t, { tools: false, signal: controller.signal });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let sends = 0;
  if (stage === "preparation") f.binding.prepareInput = async input => {
    entered.resolve(); await release.promise; return input;
  };
  f.behavior.initialize = async native => {
    const send = native.client.send;
    native.client.send = (...args) => { sends++; return send(...args); };
    if (stage === "native-ready") { entered.resolve(); await release.promise; }
  };
  const operation = f.conversation.updateGoal({ action: "set", objective: "Finish the checks", messageId: "stopped-goal",
    expectedSegmentId: `claude:${f.conversationId}` });
  void operation.catch(() => {});
  await entered.promise;
  controller.abort(new Error("The person stopped this goal"));
  release.resolve();
  await assert.rejects(operation, error => error.delivery === "not-sent" && /goal command was stopped before delivery/.test(error.message));
  assert.equal(sends, 0, "No cancelled goal reaches the native input");
  assert.equal((await f.binding.transcript.readConversationLog()).length, 0, "An unsent goal has no accepted receipt");
});

test("raw Claude goal cancellation during native preparation prevents its write", { timeout: 5_000 }, async t => {
  const f = await publishedClaudeFixture(t);
  const controller = new AbortController();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let sends = 0;
  f.behavior.initialize = async native => {
    native.client.send = async () => { sends++; };
    entered.resolve(); await release.promise;
  };
  const operation = f.owner.updateGoal(f.entry, { action: "set", objective: "Finish the checks" }, { signal: controller.signal });
  void operation.catch(() => {});
  await entered.promise;
  controller.abort(new Error("Goal stopped"));
  release.resolve();
  await assert.rejects(operation, error => error.delivery === "not-sent");
  assert.equal(sends, 0);
});

test("aborting an admitted Claude goal preserves its receipt and final output", { timeout: 5_000 }, async t => {
  const controller = new AbortController();
  const f = await suppliedCommonFixture(t, { tools: false, signal: controller.signal });
  const result = await f.conversation.updateGoal({ action: "set", objective: "Finish the checks", messageId: "admitted-goal",
    expectedSegmentId: `claude:${f.conversationId}` });
  assert.equal(result.status, "accepted");
  controller.abort(new Error("The person stopped this goal"));
  await f.frame({ type: "result", subtype: "success", result: "Work already delivered" });
  await f.conversation.wait();
  const log = await f.binding.transcript.readConversationLog();
  assert.equal(log.flatMap(turn => turn.messages).filter(message => message.messageId === "admitted-goal").length, 1);
  assert.equal(f.entry.turn.state, "completed");
});

test("Claude goal cancellation at the final native write preserves definite non-delivery", { timeout: 5_000 }, async t => {
  const controller = new AbortController();
  const f = await suppliedCommonFixture(t, { tools: false, signal: controller.signal });
  let sends = 0;
  f.behavior.initialize = async native => { native.client.send = async () => { sends++; }; };
  f.setBeforeState((_entry, event) => { if (event.state === "starting") controller.abort(new Error("Stopped at write boundary")); });
  await assert.rejects(f.conversation.updateGoal({ action: "set", objective: "Finish the checks", messageId: "write-stopped-goal",
    expectedSegmentId: `claude:${f.conversationId}` }), error => error.delivery === "not-sent");
  assert.equal(sends, 0);
  assert.equal((await f.binding.transcript.readConversationLog()).length, 0);
});

// What a message or goal meets when its Claude turn finished while it was being prepared, twice: it was never sent.
const noActiveTurn = { statusCode: 409, code: "conversation_steer_turn_finished", delivery: "not-sent",
  message: "Claude has no active turn for this message.", messageCode: "assistant.claude.noActiveTurn" };

for (const action of ["set", "resume"]) for (const finishCount of [1, 2]) test(`Claude goal re-admits a definite finished-turn race once, action=${action}, finishes=${finishCount}`, { timeout: 5_000 }, async t => {
  const f = await suppliedCommonFixture(t, { tools: false });
  let preparations = 0;
  let writes = 0;
  f.behavior.initialize = async native => {
    const send = native.client.send;
    native.client.send = async (...args) => { writes++; return send(...args); };
  };
  f.setBeforeState(async (_entry, event) => {
    // A resumed native process can finish its previous generation during the
    // host's asynchronous new-input checkpoint, before this input is written.
    if (event.state === "starting" && ++preparations <= finishCount) {
      await f.frame({ type: "result", subtype: "success", result: "Previous work finished" });
    }
  });
  let expectedGoalId;
  if (action === "resume") {
    const directory = path.join(f.context.workdir, "projects", f.context.workdir.replace(/[^a-zA-Z0-9]/gu, "-"));
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, `${f.conversationId}.jsonl`), `${JSON.stringify({ type: "attachment",
      timestamp: "2026-10-16T00:00:00.000Z", attachment: { type: "goal_status", condition: "Finish the checks", met: false } })}\n`);
    expectedGoalId = (await f.conversation.readGoal()).id;
  }
  const input = { action, objective: "Finish the checks", messageId: "racing-goal", expectedGoalId,
    expectedSegmentId: `claude:${f.conversationId}` };
  const pending = f.conversation.updateGoal(input);
  if (finishCount === 2) {
    await assert.rejects(pending, noActiveTurn);
    assert.equal(writes, 0);
  } else {
    assert.equal((await pending).status, "accepted");
    assert.equal(writes, 1, "The same goal is written only after definite non-delivery");
    await f.frame({ type: "result", subtype: "success", result: "Checks finished" });
    await f.conversation.wait();
    assert.equal((await f.conversation.updateGoal(input)).duplicate, true);
    const log = await f.binding.transcript.readConversationLog();
    assert.equal(log.flatMap(turn => turn.messages).filter(message => message.messageId === input.messageId).length, 1);
  }
  assert.equal(preparations, 2, "Only one re-admission is allowed");
});

// A Claude resumed after its process stopped during a background command reports that command stopped, with a
// result, while the next message's turn is prepared (seen with Claude Code 2.1.322 after a Pause and a restart).
for (const finishCount of [1, 2]) test(`Claude re-admits a message once when its turn finished before the message was written, finishes=${finishCount}`, { timeout: 5_000 }, async t => {
  const f = await suppliedCommonFixture(t, { tools: false });
  let preparations = 0;
  let writes = 0;
  f.behavior.initialize = async native => {
    const send = native.client.send;
    native.client.send = async (...args) => { writes++; return send(...args); };
  };
  f.setBeforeState(async (_entry, event) => {
    if (event.state === "starting" && ++preparations <= finishCount) {
      await f.frame({ type: "result", subtype: "success", result: "" });
    }
  });
  const pending = f.conversation.send({ messageId: "racing-message", text: "Deployment is done, continue the goal!" });
  if (finishCount === 2) {
    await assert.rejects(pending, noActiveTurn);
    assert.equal(writes, 0);
  } else {
    await pending;
    assert.equal(writes, 1, "The message is written once, after its definite non-delivery");
    await f.frame({ type: "result", subtype: "success", result: "Continuing." });
    await f.conversation.wait();
    const log = await f.binding.transcript.readConversationLog();
    assert.equal(log.flatMap(turn => turn.messages).filter(message => message.messageId === "racing-message").length, 1);
  }
  assert.equal(preparations, 2, "Only one re-admission is allowed");
});

for (const action of ["set", "resume"]) test(`Claude goal preparation failure permits a safe same-message retry, action=${action}`, { timeout: 5_000 }, async t => {
  const f = await suppliedCommonFixture(t, { tools: false });
  let expectedGoalId;
  if (action === "resume") {
    const directory = path.join(f.context.workdir, "projects", f.context.workdir.replace(/[^a-zA-Z0-9]/gu, "-"));
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, `${f.conversationId}.jsonl`), `${JSON.stringify({ type: "attachment",
      timestamp: "2026-10-16T00:00:00.000Z", attachment: { type: "goal_status", condition: "Finish the checks", met: false } })}\n`);
    expectedGoalId = (await f.conversation.readGoal()).id;
  }
  const input = { action, objective: "Finish the checks", messageId: "preparation-failed-goal", expectedGoalId,
    expectedSegmentId: `claude:${f.conversationId}` };
  let writes = 0;
  let failPreparation = true;
  f.behavior.initialize = native => {
    const send = native.client.send;
    native.client.send = (...args) => { writes++; return send(...args); };
    if (failPreparation) throw new Error("Claude preparation stopped before dispatch");
  };
  await assert.rejects(f.conversation.updateGoal(input), error =>
    error.delivery === "not-sent" && /preparation stopped/.test(error.message));
  assert.equal(writes, 0, "Preparation failed before the authored command reached the native pipe");
  assert.equal(await f.binding.transcript.hasMessage(input.messageId), false);
  while (f.entry.command) { f.testSignal.throwIfAborted(); await delay(1); }
  failPreparation = false;
  assert.equal((await f.conversation.updateGoal(input)).status, "accepted");
  assert.equal(writes, 1, "Retry sends the same authored command exactly once");
  assert.equal(await f.binding.transcript.hasMessage(input.messageId), true);
  await f.frame({ type: "result", subtype: "success", result: "Checks finished" });
  await f.conversation.wait();
});

test("Claude goal does not re-admit uncertain native delivery", { timeout: 5_000 }, async t => {
  const f = await suppliedCommonFixture(t, { tools: false });
  let writes = 0;
  f.behavior.initialize = async native => {
    native.client.send = async () => { writes++; throw Object.assign(new Error("Receipt unknown"), { delivery: "uncertain" }); };
  };
  await assert.rejects(f.conversation.updateGoal({ action: "set", objective: "Finish the checks",
    messageId: "uncertain-goal", expectedSegmentId: `claude:${f.conversationId}` }),
  error => error.delivery === "uncertain");
  assert.equal(writes, 1);
});

test("Claude goal re-admission preserves Stop during rejected dispatch cleanup", { timeout: 5_000 }, async t => {
  const controller = new AbortController();
  const f = await suppliedCommonFixture(t, { tools: false, signal: controller.signal });
  let preparations = 0;
  let writes = 0;
  f.behavior.initialize = async native => {
    const send = native.client.send;
    const stop = native.stop;
    native.client.send = async (...args) => { writes++; return send(...args); };
    native.stop = async () => { controller.abort(new Error("The person stopped this goal")); return stop(); };
  };
  f.setBeforeState(async (_entry, event) => {
    if (event.state === "starting") {
      preparations++;
      await f.frame({ type: "result", subtype: "success", result: "Previous work finished" });
    }
  });
  await assert.rejects(f.conversation.updateGoal({ action: "set", objective: "Finish the checks",
    messageId: "race-stopped-goal", expectedSegmentId: `claude:${f.conversationId}` }), /person stopped/);
  assert.equal(preparations, 1);
  assert.equal(writes, 0);
});

for (const observation of ["read", "ensureReady", "recover", "wait"]) test(`Claude ${observation} preserves its own pending startup lease`, { timeout: 5_000 }, async t => {
  const f = await publishedClaudeFixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let stops = 0;
  f.behavior.initialize = async native => {
    const stop = native.stop;
    native.stop = async () => { stops++; return stop(); };
    entered.resolve();
    await release.promise;
  };
  const starting = f.owner.ensureProcess(f.entry);
  void starting.catch(() => {});
  try {
    await entered.promise;
    assert.ok(f.entry.executionId);
    assert.equal(f.entry.process, null);
    if (observation === "recover") await f.owner.recover([f.entry]);
    else if (observation === "wait") await waitForClaudeConversationTurn({ state: f.entry, turnActive: () => f.entry.nativeTurn.turnActive(),
      stop: reason => f.entry.nativeTurn.stopProcess(reason), read: () => f.owner.read(f.entry) });
    else await f.owner[observation](f.entry);
    assert.equal(stops, 0, "A live startup's retained cleanup handle is not an orphaned execution");
  } finally { release.resolve(); }
  await starting;
  assert.ok(f.entry.process);
  await f.owner.close(f.entry);
  assert.equal(stops, 1, "Explicit close still proves cleanup through the original owner");
});

test("Claude failed startup no longer exempts retained cleanup from reconciliation", { timeout: 5_000 }, async t => {
  const f = await publishedClaudeFixture(t);
  let stops = 0;
  f.behavior.initialize = async native => {
    const stop = native.stop;
    native.stop = async () => { stops++; return stop(); };
    throw new Error("Initialization failed with cleanup still owned");
  };
  await assert.rejects(f.owner.ensureProcess(f.entry), /Initialization failed/);
  await f.owner.recover([f.entry]);
  assert.equal(stops, 1);
  assert.equal(f.entry.executionId, "");
});

test("Claude cancellation acknowledges its exact no-goal command receipt without waiting for a sentinel", { timeout: 5000 }, async t => {
  const f = await suppliedCommonFixture(t, { tools: false });
  await f.conversation.updateGoal({ action: "set", objective: "Finish checks", messageId: "cancel-impossible-goal",
    expectedSegmentId: `claude:${f.conversationId}` });
  const file = path.join(f.context.workdir, "projects", f.context.workdir.replace(/[^a-zA-Z0-9]/gu, "-"), `${f.conversationId}.jsonl`);
  await appendFile(file, JSON.stringify({ type: "attachment", timestamp: "2026-10-16T18:08:11.407Z",
    attachment: { type: "goal_status", condition: "Finish checks", met: false, failed: true } }) + "\n");
  const blocked = await f.conversation.readGoal();
  assert.equal(blocked.status, "blocked");
  f.behavior.clearWithoutGoalSentinel = true;
  await f.conversation.updateGoal({ action: "cancel", expectedGoalId: blocked.id,
    expectedSegmentId: `claude:${f.conversationId}`, messageId: "clear-impossible-goal" });
  assert.equal(await f.conversation.readGoal(), null);
  const history = await readClaudeHistory({ configRoot: f.context.workdir, workdir: f.context.workdir, conversationId: f.conversationId });
  assert.equal(history.goalCommandId, claudeNativeMessageId("clear-impossible-goal"));
});

test("Claude goal retains a native impossible evaluation as blocked until explicit Resume", async t => {
  const f = await suppliedCommonFixture(t, { tools: false });
  await f.conversation.updateGoal({ action: "set", objective: "Finish checks", messageId: "impossible-goal",
    expectedSegmentId: `claude:${f.conversationId}` });
  const initial = await f.conversation.readGoal();
  const file = path.join(f.context.workdir, "projects", f.context.workdir.replace(/[^a-zA-Z0-9]/gu, "-"), `${f.conversationId}.jsonl`);
  const failed = { type: "attachment", timestamp: "2026-10-16T10:19:52.997Z",
    attachment: { type: "goal_status", condition: "Finish checks", met: false, failed: true,
      reason: "The remaining checks require credentials from the user." } };
  await writeFile(file, JSON.stringify({ ...failed, parent_tool_use_id: "nested" }) + "\n", { flag: "a" });
  assert.equal((await f.conversation.readGoal()).status, "active", "a nested failure cannot stop the parent goal");
  await writeFile(file, JSON.stringify(failed) + "\n", { flag: "a" });
  const blocked = await f.conversation.readGoal();
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.id, initial.id);
  assert.equal(blocked.objective, initial.objective);
  assert.equal(blocked.reason, failed.attachment.reason);
  await f.owner.close(f.entry);
  assert.equal((await f.owner.readGoal(f.entry)).goal.status, "blocked", "shutdown preserves native failure");
  await f.conversation.updateGoal({ action: "resume", expectedGoalId: blocked.id,
    expectedSegmentId: `claude:${f.conversationId}`, messageId: "resume-impossible-goal" });
  assert.equal((await f.conversation.readGoal()).status, "active", "explicit Resume establishes a new native goal attachment");
});

test("Claude goal retains native loop-limit blocking across reads and clears it only on new native goal progress", async t => {
  const f = await suppliedCommonFixture(t, { tools: false });
  await f.conversation.updateGoal({ action: "set", objective: "Finish checks", messageId: "blocked-goal",
    expectedSegmentId: `claude:${f.conversationId}` });
  const initial = await f.conversation.readGoal();
  const file = path.join(f.context.workdir, "projects", f.context.workdir.replace(/[^a-zA-Z0-9]/gu, "-"), `${f.conversationId}.jsonl`);
  const append = async frame => writeFile(file, JSON.stringify(frame) + "\n", { flag: "a" });
  const content = "A hook blocked the turn from ending 9 consecutive times — overriding and ending turn. For Stop/SubagentStop hooks, check stop_hook_active in the input and return success while it's true.";
  await append({ type: "attachment", timestamp: "2026-10-16T10:19:52.997Z",
    attachment: { type: "goal_status", condition: "Finish checks", met: false, reason: "Six checks require credentials." } });
  await append({ type: "assistant", uuid: "quoted-warning", message: { content: [{ type: "text", text: content }] } });
  await append({ type: "system", subtype: "informational", parent_tool_use_id: "nested", content });
  assert.equal((await f.conversation.readGoal()).status, "active", "quoted and nested notices cannot block the parent goal");
  await append({ type: "system", subtype: "informational", timestamp: "2026-10-16T10:19:53.008Z", content });
  const blocked = await f.conversation.readGoal();
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.id, initial.id, "blocking preserves the original goal identity");
  assert.match(blocked.reason, /Six checks require credentials/);
  assert.match(blocked.reason, /Resolve the blocker/);
  assert.equal((await f.owner.readGoal(f.entry)).goal.status, "blocked", "all consumers use the original native history owner");
  await f.owner.close(f.entry);
  assert.equal((await f.owner.readGoal(f.entry)).goal.status, "blocked", "process shutdown cannot convert native blocking to a pause");
  await append({ type: "attachment", timestamp: "2026-10-16T10:20:00.000Z",
    attachment: { type: "goal_status", condition: "Finish checks", met: true, reason: "Checks passed." } });
  await append({ type: "system", subtype: "informational", timestamp: "2026-10-16T10:20:01.000Z", content });
  assert.equal((await f.owner.readGoal(f.entry)).goal.status, "complete", "a later hook failure cannot reopen completed work");
  await f.conversation.updateGoal({ action: "set", objective: "Next checks", messageId: "next-goal",
    expectedSegmentId: `claude:${f.conversationId}` });
  assert.equal((await f.conversation.readGoal()).status, "active", "new goal attachment supersedes the earlier block");
});

for (const action of ["set", "resume"]) test(`Claude ${action} waits for its exact delayed goal attachment`, { timeout: 5000 }, async t => {
  const f = await suppliedCommonFixture(t, { tools: false });
  const directory = path.join(f.context.workdir, "projects", f.context.workdir.replace(/[^a-zA-Z0-9]/gu, "-"));
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, `${f.conversationId}.jsonl`), JSON.stringify({ type: "attachment", uuid: "previous-marker",
    timestamp: "2026-10-16T00:00:00.000Z", attachment: { type: "goal_status", condition: "Finish the checks", met: action === "set", sentinel: false } }) + "\n");
  const previous = await f.conversation.readGoal();
  const attached = Promise.withResolvers();
  f.behavior.beforeGoalAttachment = () => attached.promise;
  let finished = false;
  const updating = f.conversation.updateGoal({ action, objective: "Finish the checks", expectedGoalId: previous.id,
    messageId: "delayed-goal", expectedSegmentId: `claude:${f.conversationId}` }).then(result => { finished = true; return result; });
  while (!(await f.binding.transcript.hasMessage("delayed-goal"))) await delay(1);
  // jskit-test: fixed-wait - the window in which admission must not return the previous goal as the command's result
  await delay(20);
  assert.equal(finished, false, "Admission must not return the previous goal as the command's result");
  attached.resolve();
  assert.equal((await updating).status, "accepted");
  const current = await f.owner.readGoal(f.entry);
  assert.equal(current.goalCommandId, claudeNativeMessageId("delayed-goal"));
  assert.notEqual(current.goal.createdAt, Date.parse("2026-10-16T00:00:00.000Z") / 1000);
  assert.equal(current.goal.status, "active");
});

test("Claude goal attachment timeout retains accepted delivery instead of returning an older goal", { timeout: 5000 }, async t => {
  const f = await publishedClaudeFixture(t);
  const attached = Promise.withResolvers();
  f.behavior.beforeGoalAttachment = () => attached.promise;
  await assert.rejects(f.owner.updateGoal(f.entry, { action: "set", objective: "Finish checks", messageId: "timeout-goal" },
    { attachmentTimeoutMs: 10 }), { code: "assistant_claude_goal_attachment_pending", delivery: "accepted" });
  attached.resolve();
  await f.behavior.goalAttachmentWork;
  assert.equal((await f.owner.readGoal(f.entry)).goalCommandId, claudeNativeMessageId("timeout-goal"));
});

test("Stop after Claude goal admission aborts attachment waiting without losing the accepted receipt", { timeout: 5000 }, async t => {
  const controller = new AbortController();
  const f = await suppliedCommonFixture(t, { tools: false, signal: controller.signal });
  const attached = Promise.withResolvers();
  f.behavior.beforeGoalAttachment = () => attached.promise;
  const updating = f.conversation.updateGoal({ action: "set", objective: "Finish checks", messageId: "stopped-attaching-goal",
    expectedSegmentId: `claude:${f.conversationId}` });
  const rejected = assert.rejects(updating, /abort|stopped/iu);
  while (!(await f.binding.transcript.hasMessage("stopped-attaching-goal"))) await delay(1);
  controller.abort(new Error("The goal was stopped"));
  await rejected;
  assert.equal(await f.binding.transcript.hasMessage("stopped-attaching-goal"), true);
  attached.resolve();
  await f.behavior.goalAttachmentWork;
});

test("Claude goal command proof survives only evaluations of its own condition", { timeout: 5000 }, async t => {
  const f = await suppliedCommonFixture(t, { tools: false });
  await f.conversation.updateGoal({ action: "set", objective: "Finish checks", messageId: "condition-proof",
    expectedSegmentId: `claude:${f.conversationId}` });
  const file = path.join(f.context.workdir, "projects", f.context.workdir.replace(/[^a-zA-Z0-9]/gu, "-"), `${f.conversationId}.jsonl`);
  const append = condition => appendFile(file, JSON.stringify({ type: "attachment", timestamp: new Date().toISOString(),
    attachment: { type: "goal_status", condition, met: false } }) + "\n");
  await append("Finish checks");
  assert.equal((await f.owner.readGoal(f.entry)).goalCommandId, claudeNativeMessageId("condition-proof"));
  await append("A different condition");
  const changed = await f.owner.readGoal(f.entry);
  assert.equal(changed.goal.objective, "A different condition");
  assert.equal(changed.goalCommandId, null, "an old command cannot prove a different goal");
});

for (const action of ["steer", "set", "resume"]) test(`Claude ${action} queues a plain message without Stop or Send now, preserving the running tool and background workers`, async t => {
  const f = await publishedClaudeFixture(t);
  if (action === "resume") await f.owner.updateGoal(f.entry, { action: "set", objective: "Finish checks", messageId: "first" });
  else await f.send("first");
  await f.frame({ type: "system", subtype: "task_started", task_id: "live-worker" });
  const native = f.entry.process;
  const send = native.client.send;
  native.client.supportsSendNow = () => true;
  let stops = 0;
  native.client.interrupt = async () => { stops++; throw Error("A steer must not send Stop"); };
  native.client.send = async (message, input) => {
    assert.equal(input.sendNow, undefined, "An advertised Send now capability is still not used for steering");
    // Claude 2.1.307 acknowledges the input as queued and reads it after the
    // running tool call. Its background task remains alive throughout.
    await f.frame({ type: "command_lifecycle", command_uuid: input.messageId, state: "queued" });
    assert.equal(f.entry.nativeTurn.read().active, true, "Queued input keeps the running turn and its worker");
    await f.frame({ type: "command_lifecycle", command_uuid: input.messageId, state: "started" });
    await send(message, input);
  };
  if (action === "steer") await f.send("next");
  else {
    const goal = (await f.owner.readGoal(f.entry)).goal;
    await f.owner.updateGoal(f.entry, { action, objective: "Finish checks", messageId: "next",
      ...(action === "resume" ? { threadId: f.conversationId, createdAt: goal.createdAt } : {}) });
    assert.equal((await f.owner.readGoal(f.entry)).goal.status, "active");
  }
  assert.equal(stops, 0);
  assert.equal(f.processes.length, 1, "No process replacement");
  await f.frame({ type: "result", subtype: "success", result: "New instruction accepted" });
  assert.equal(f.entry.nativeTurn.read().active, true, "Retained worker still owns activity");
  await f.frame({ type: "system", subtype: "task_notification", task_id: "live-worker", status: "completed" });
  assert.equal(f.entry.nativeTurn.read().active, true, "The main model still needs to consume the worker result");
  await f.frame({ type: "result", subtype: "success", result: "Worker result checked" });
  assert.equal(f.entry.nativeTurn.read().active, false, "The main response settles the completed worker's turn");
});

for (const action of ["steer", "set", "resume"]) test(`Claude ${action} moves a running command to the background so Claude reads it at once`, async t => {
  const f = await publishedClaudeFixture(t);
  if (action === "resume") await f.owner.updateGoal(f.entry, { action: "set", objective: "Finish checks", messageId: "first" });
  else await f.send("first");
  await f.frame({ type: "assistant", uuid: "wait-call", message: { id: "wait-api", stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "wait", name: "Bash", input: { command: "until grep -q done out; do sleep 20; done" } }] } });
  const native = f.entry.process;
  const requests = [];
  native.client.request = async request => { requests.push(request); return {}; };
  native.client.interrupt = async () => assert.fail("A steer must not send Stop");
  const send = native.client.send;
  const queued = Promise.withResolvers();
  // Claude Code 2.1.308 acknowledges the input as queued while the wait loop runs.
  native.client.send = async (message, input) => {
    await f.frame({ type: "command_lifecycle", command_uuid: input.messageId, state: "queued" });
    queued.resolve({ message, input });
  };
  const goal = action === "steer" ? null : (await f.owner.readGoal(f.entry)).goal;
  const delivering = action === "steer" ? f.send("next") : f.owner.updateGoal(f.entry, { action, objective: "Finish checks",
    messageId: "next", ...(action === "resume" ? { threadId: f.conversationId, createdAt: goal.createdAt } : {}) });
  const { message, input } = await queued.promise;
  await delay(0);
  assert.deepEqual(requests, [{ subtype: "background_tasks" }]);
  assert.equal(f.processes.length, 1, "The running process and its command are kept");
  // The wait loop returns as backgrounded; Claude then reads the queued input.
  await f.frame({ type: "user", uuid: "wait-result", message: { content: [{ type: "tool_result", tool_use_id: "wait",
    content: "Command was manually backgrounded by user with ID: wait-task." }] } });
  await f.frame({ type: "command_lifecycle", command_uuid: input.messageId, state: "started" });
  await send(message, input);
  await delivering;
  await f.frame({ type: "system", subtype: "task_started", task_id: "wait-task" });
  await delay(0);
  assert.equal(requests.length, 1, "Once Claude reads the input, later commands stay in the foreground");
});

test("Claude context inspection reuses the native owner and reports the selected model's current usage", async t => {
  const f = await publishedClaudeFixture(t);
  const requests = [];
  let usage = { model: "claude-opus", totalTokens: 12345, maxTokens: 1000000, autoCompactThreshold: 967000 };
  f.behavior.initialize = native => {
    native.client.request = async request => {
      requests.push(request);
      return request.subtype === "get_context_usage" ? usage : {};
    };
  };
  const first = await f.owner.readContextUsage(f.entry);
  assert.deepEqual(first, { model: "claude-opus", usedTokens: 12345, windowTokens: 967000 });
  usage = { model: "claude-haiku", totalTokens: 54321, maxTokens: 200000, autoCompactThreshold: 167000 };
  assert.deepEqual(await f.owner.readContextUsage(f.entry), { model: "claude-haiku", usedTokens: 54321, windowTokens: 167000 });
  assert.equal(f.processes.length, 1);
  assert.equal(f.entry.turn, null);
  assert.equal(f.messages.length, 0);
  assert.equal(requests.filter(value => value.subtype === "get_context_usage").length, 2);
});

test("Claude context inspection refuses unavailable usage and honours cancellation before preparation", async t => {
  const f = await publishedClaudeFixture(t);
  const controller = new AbortController();
  controller.abort(new Error("cancelled context inspection"));
  await assert.rejects(f.owner.readContextUsage(f.entry, { signal: controller.signal }), /cancelled context inspection/);
  assert.equal(f.processes.length, 0);
  let usage;
  f.behavior.initialize = native => { native.client.request = async request => request.subtype === "get_context_usage" ? usage : {}; };
  for (const invalid of [undefined, {}, { totalTokens: -1, maxTokens: 200000 }, { totalTokens: "1", maxTokens: 200000 },
    { totalTokens: 1, maxTokens: 0 }, { totalTokens: 1, maxTokens: 200000, autoCompactThreshold: -1 }]) {
    usage = invalid;
    await assert.rejects(f.owner.readContextUsage(f.entry), /context usage is unavailable/);
  }
  assert.equal(f.messages.length, 0);
});

test("Claude context compaction runs native /compact as a local command without a chat turn", async t => {
  const f = await publishedClaudeFixture(t);
  let usage = { model: "claude-opus", totalTokens: 946000, maxTokens: 1000000, autoCompactThreshold: 967000 };
  f.behavior.initialize = native => {
    native.client.request = async request => request.subtype === "get_context_usage" ? usage : {};
    const send = native.client.send;
    native.client.send = async (message, input) => {
      if (message !== "/compact") return send(message, input);
      (f.behavior.nativeInputs ||= []).push(message);
      for (const frame of [{ type: "user", uuid: input.messageId }, { type: "system", subtype: "status", status: "compacting" },
        { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual" } },
        { type: "user", uuid: "summary", message: { content: "This session is being continued..." } }]) {
        await native.options.onEvent({ ...frame, session_id: native.options.sessionId });
      }
      usage = { ...usage, totalTokens: 40000 };
      await native.options.onEvent({ type: "result", subtype: "success", result: "", local_command: "compact",
        user_message_uuid: input.messageId, session_id: native.options.sessionId });
    };
  };
  await f.owner.compactContext(f.entry);
  assert.deepEqual(f.behavior.nativeInputs, ["/compact"]);
  assert.equal((await f.owner.readContextUsage(f.entry)).usedTokens, 40000);
  assert.equal(f.entry.turn, null);
  assert.equal(f.entry.localCommand, null);
  assert.equal(f.messages.length, 0);
  assert.equal(f.processes.length, 1);
  await f.send("after-compaction");
  assert.deepEqual(f.behavior.nativeInputs.slice(-1), ["Explain"]);
  assert.equal(f.entry.turn.active, true);
});

test("Claude refuses to open a saved conversation it cannot trust, or another conversation it never saved, naming the code", async () => {
  const mainId = "12345678-1234-4234-8234-123456789abc";
  const otherId = "87654321-4321-4321-8321-cba987654321";
  const context = { key: "refused-opens", workdir: "/srv/refused-opens" };
  let saved;
  const owner = createClaudeConversationOwner({ configRoot: context.workdir, onEvent: async () => {},
    store: { select() {}, read: () => saved, async save() {}, async hasMessage() { return false; }, readSessionConversations: () => ({ ids: [], context }) },
    preparation: {}, process: { configure() { return {}; } } });
  const paused = { threadId: mainId, objective: "Finish every check", createdAt: 1790000000, status: "paused" };
  const blocked = { ...paused, status: "blocked", reason: "Waiting for the pilot." };
  for (const [record, code, message] of [
    ["{not json", "conversation_claude_saved_state_unreadable",
      `The saved Claude conversation ${mainId} is unreadable. Restore its saved conversation state.`],
    ...[{ ...paused, objective: " " }, { ...paused, threadId: otherId }, { ...paused, status: "blocked" }, { ...paused, createdAt: "yesterday" }]
      .map(pausedGoal => [JSON.stringify({ pausedGoal }), "conversation_claude_retained_goal_invalid",
        "The retained Claude goal is invalid. Restore its saved conversation state."]),
    ...[{ ...blocked, reason: "" }, { ...blocked, reason: "x".repeat(1001) }].map(blockedGoal => [JSON.stringify({ blockedGoal }),
      "conversation_claude_retained_goal_invalid", "The retained Claude goal is invalid. Restore its saved conversation state."]),
    [JSON.stringify({ pausedGoal: paused, blockedGoal: blocked }), "conversation_claude_retained_goal_conflict",
      "The saved Claude goal cannot be both paused and blocked."]
  ]) {
    saved = record;
    await assert.rejects(owner.open(context, { mainId }), { code, message }, record);
    assert.equal(owner.entries.size, 0, "a refused conversation is not kept open");
  }
  saved = undefined;
  await assert.rejects(owner.open(context, { conversationId: otherId, mainId }), { code: "conversation_claude_unavailable",
    message: "This Claude conversation is unavailable." });
  saved = JSON.stringify({ pausedGoal: paused });
  assert.deepEqual((await owner.open(context, { mainId })).pausedGoal, paused, "a sound saved goal opens");
});

test("Claude opens the terminal only once its turn is done and the session stays open, resuming the conversation with its settings", async t => {
  const f = await publishedClaudeFixture(t);
  await f.send("working");
  await assert.rejects(f.owner.stopForTerminal(f.entry), { code: "conversation_claude_terminal_turn_active",
    message: "Stop the current turn before opening the Claude Code terminal." });
  assert.equal(f.processes[0].stops, 0, "a refused terminal leaves the working Claude running");
  await f.frame({ type: "result", subtype: "success", result: "Done" });
  await assert.rejects(f.owner.stopForTerminal(f.entry, { sessionClosing: true }), { code: "conversation_claude_session_closing",
    message: "This session is closing." });
  assert.equal(f.processes[0].stops, 0);
  await f.owner.stopForTerminal(f.entry);
  assert.equal(f.processes[0].stops, 1, "the terminal takes over from a stopped Claude");
  assert.equal(f.entry.process, null);

  f.behavior.configureTerminal = async (entry, context) => {
    assert.equal(entry, f.entry);
    assert.equal(context, f.context);
    return { systemPrompt: Promise.resolve("Terminal instructions"), model: "opus", effort: "high", permissionMode: "acceptEdits",
      settings: { fallbackModel: [], effortLevel: "high" }, env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" } };
  };
  const terminal = await f.owner.prepareTerminal(f.entry, f.context);
  assert.deepEqual(terminal.env, { ANTHROPIC_BASE_URL: "https://api.anthropic.com", DISABLE_AUTOUPDATER: "1" },
    "the terminal's Claude never updates itself under the session");
  assert.deepEqual(terminal.args, ["--resume", f.conversationId, "--append-system-prompt", "Terminal instructions",
    "--system-prompt-snapshot", "off", "--model", "opus", "--effort", "high", "--permission-mode", "acceptEdits",
    "--settings", JSON.stringify({ fallbackModel: [], effortLevel: "high" })], "an interactive Claude, not --print, on this conversation");
});

test("Claude context compaction reports native failure and refuses an active turn", async t => {
  const f = await publishedClaudeFixture(t);
  f.behavior.initialize = native => {
    const send = native.client.send;
    native.client.send = async (message, input) => {
      if (message !== "/compact") return send(message, input);
      await native.options.onEvent({ type: "result", subtype: "error_during_execution", is_error: true,
        local_command: "compact", user_message_uuid: input.messageId, session_id: native.options.sessionId });
    };
  };
  await assert.rejects(f.owner.compactContext(f.entry), /could not summarise its context/);
  assert.equal(f.entry.localCommand, null);
  await f.send("working");
  const inputs = (f.behavior.nativeInputs || []).length;
  await assert.rejects(f.owner.compactContext(f.entry), { statusCode: 409, code: "assistant_claude_compact_while_working",
    message: "Claude is still working. Wait for it to finish before freeing its context.", messageCode: "assistant.claude.compactWhileWorking" });
  assert.equal(f.behavior.nativeInputs.length, inputs, "no /compact reaches a working Claude");
  assert.equal(f.entry.localCommand, null);
});


test("bound Main history budget transfers more than 30 complete messages through the original Claude sender", { timeout: 10_000 }, async t => {
  const f = await suppliedCommonFixture(t, { tools: false, representation: "native" });
  const history = Array.from({ length: 80 }, (_, index) => ({
    id: `history-${index}`, version: `v${index}`, role: index % 2 ? "assistant" : "user", text: `${index}:` + "visible text ".repeat(200)
  }));
  f.binding.transcript.history = async () => history;
  await f.binding.state.write({ lastEngine: "codex", engines: { codex: { seen: {} } } });
  let reads = 0;
  const phases = [];
  const canonical = await f.runtime.open({ id: "lesson", context: f.toolContext });
  f.binding.maximumHistoryBytes = async ({ engineId, returning, context, signal, input, setPhase }) => {
    reads++;
    await setPhase("compacting");
    phases.push((await canonical.read()).phase);
    await setPhase("preparing");
    phases.push((await canonical.read()).phase);
    assert.equal(engineId, "claude");
    assert.equal(returning, false);
    assert.equal(context.actor.id, "owner");
    assert.equal(signal.aborted, false);
    assert.equal(input.message, "Prepare the question.");
    return 300_000;
  };
  const sent = [];
  f.behavior.initialize = native => {
    const send = native.client.send;
    native.client.send = (message, ...args) => { sent.push(message); return send(message, ...args); };
  };
  await sendCommon(f, "full-history");
  assert.equal(reads, 1);
  assert.deepEqual(phases, ["compacting", "preparing"], "a host freeing native context reports it as compacting");
  assert.ok(sent[0].length > 128_000);
  for (const message of history) assert.ok(sent[0].includes(JSON.stringify(message.text)), message.id);
  await f.frame({ type: "result", subtype: "success", result: "Received." });
  await f.conversation.wait();
  await sendCommon(f, "ordinary-follow-up");
  assert.equal(reads, 1, "Unchanged history must not prepare another budget lookup");
  assert.equal(sent[1], "Prepare the question.");
});

test("bound Main treats a restart-interrupted attempt with a saved receipt as delivered, not uncertain", { timeout: 10_000 }, async t => {
  const f = await suppliedCommonFixture(t, { tools: false });
  // The application restarted after native admission saved the authored
  // message, but before the dispatch returned and cleared its attempt marker.
  const attempt = { messageId: "admitted-before-restart", message: "Check the Preview.", displayMessage: "Check the Preview.",
    attempted: true, threadId: f.conversationId, seen: {} };
  await f.binding.state.write({ lastEngine: "claude", engines: { claude: { seen: {}, pending: attempt } } });
  const unconfirmed = await f.conversation.read();
  assert.equal(unconfirmed.status, "unconfirmed", "An attempt without a saved receipt stays uncertain");
  assert.equal(unconfirmed.pendingRequest.messageId, attempt.messageId);
  await f.binding.transcript.writeUserMessage({ messageId: attempt.messageId, text: attempt.displayMessage });
  f.binding.transcript.history = async () => [{ id: "000001/user/", version: "v1", role: "user", engineId: "claude",
    messageId: attempt.messageId, text: attempt.displayMessage }];
  const settled = await f.conversation.read();
  assert.equal(settled.status, "ready", "The saved receipt proves delivery, so Send stays available");
  assert.equal(settled.pendingRequest, null);
  await sendCommon(f, "after-restart");
  assert.equal((await f.binding.state.read()).engines.claude.pending, undefined, "The next delivery settles the old marker");
});

test("bound Main cannot dispatch or retain a pending prompt when its history budget is unavailable", { timeout: 10_000 }, async t => {
  const f = await suppliedCommonFixture(t, { tools: false, representation: "native" });
  f.binding.transcript.history = async () => [{ id: "earlier", version: "v1", role: "user", text: "Earlier work." }];
  await f.binding.state.write({ lastEngine: "codex", engines: { codex: { seen: {} } } });
  f.binding.maximumHistoryBytes = async () => { throw new Error("Current native context usage unavailable"); };
  await assert.rejects(f.conversation.send({ messageId: "no-budget", text: "Continue" }), error =>
    /Current native context usage unavailable/u.test(error.message) && error.delivery === "not-sent");
  assert.equal(f.processes.length, 0);
  assert.equal(f.messages.length, 0);
  assert.equal((await f.binding.state.read())?.engines?.claude?.pending, undefined);
});


for (const retention of [{ action: "pause", status: "paused" }, { action: "block", status: "blocked", reason: "The human must supply the approval code." }])
for (const background of [false, true])
test(`Claude common runtime saves a successful self-${retention.action} tool receipt and admits the next request, background=${background}`, { timeout: 5_000 }, async t => {
  let effects = 0;
  const f = await suppliedCommonFixture(t, { async executeTool() {
    effects++;
    const native = await f.runtime.open({ id: "lesson", context: f.toolContext, representation: "native" });
    const goal = await native.readGoal();
    const result = await native.updateGoal({ action: retention.action, reason: retention.reason, threadId: f.conversationId,
      createdAt: goal.goal.createdAt, objective: goal.goal.objective });
    assert.equal(result.goal.status, retention.status);
    return {};
  } });
  const directory = path.join(f.context.workdir, "projects", f.context.workdir.replace(/[^a-zA-Z0-9]/gu, "-"));
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, `${f.conversationId}.jsonl`), JSON.stringify({
    type: "attachment", uuid: "common-self-pause-goal", timestamp: "2026-10-17T02:00:00.000Z",
    attachment: { type: "goal_status", condition: "Finish the assigned checks", sentinel: true, met: false }
  }) + "\n");
  const original = await f.owner.readGoal(f.entry);
  const receipt = await sendCommon(f, "common-self-pause");
  await f.loadContract();
  if (background) {
    await f.frame({ type: "system", subtype: "task_started", task_id: "pause-worker" });
    await f.frame({ type: "result", subtype: "success", result: "Waiting for the worker checkpoint." });
    await f.frame({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    await f.frame({ type: "system", subtype: "task_updated", task_id: "pause-worker", patch: { status: "completed" } });
    await new Promise(resolve => setImmediate(resolve));
    await f.frame({ type: "system", subtype: "task_notification", task_id: "pause-worker", status: "completed" });
    await f.frame({ type: "user", uuid: "pause-worker-notice", origin: { kind: "task-notification" } });
    await f.loadContract("after-worker-contract");
  }
  const native = f.entry.process;
  const input = { actionId: "lesson.inspect", version: 1, input: {} };
  await f.frame({ type: "assistant", uuid: "self-pause-tool-use", message: { content: [
    { type: "tool_use", id: "pause-self", name: "mcp__application__assistant_action_execute", input }
  ] } });
  const response = await native.options.onControlRequest({ subtype: "mcp_message", server_name: "application",
    message: { jsonrpc: "2.0", id: "pause-self", method: "tools/call", params: {
      name: "assistant_action_execute", arguments: input, _meta: { "claudecode/toolUseId": "pause-self" }
    } }
  }, { signal: new AbortController().signal });
  assert.equal(JSON.parse(response.mcp_response.result.content[0].text).ok, true);
  assert.equal(f.entry.process, native, "The returning native tool still owns its connection");
  await f.frame({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "pause-self", is_error: false }] } });
  await f.conversation.wait();
  assert.equal(effects, 1);
  const saved = await f.storage.read("lesson", transaction => transaction.readTurn(receipt.turnId));
  const call = saved.metadata.applicationTools.find(call => call.id.endsWith("pause-self"));
  assert.equal(call.status, "complete", "The native process stopping must not discard its tool receipt");
  assert.equal(call.result.ok, true);
  assert.equal(f.entry.process, null);
  assert.equal(f.entry.command, null);
  assert.equal(f.behavior.nativeInputs.at(-1), "/goal clear", "Claude's own checker stands down beside its Pause, before it stops");
  const clears = f.behavior.nativeInputs.filter(input => input === "/goal clear").length;
  const retained = await f.owner.readGoal(f.entry);
  assert.equal(retained.goal.status, retention.status);
  assert.equal(retained.goal.createdAt, original.goal.createdAt);
  assert.equal(retained.goal.objective, original.goal.objective);
  const next = await sendCommon(f, "after-self-pause");
  assert.equal(next.status, "accepted");
  assert.equal((await f.owner.readGoal(f.entry)).goal.status, retention.status);
  assert.deepEqual(f.behavior.nativeInputs.slice(-2), ["/goal clear", "Prepare the question."]);
  assert.equal(f.behavior.nativeInputs.filter(input => input === "/goal clear").length, clears,
    "no second \"Goal cleared\" lands above the person's next message");
  assert.equal((await readClaudeHistory({ configRoot: f.context.workdir, workdir: f.context.workdir,
    conversationId: f.conversationId })).goal, null, "The native checker is disarmed, not merely labelled paused");
  await f.frame({ type: "result", subtype: "success", result: "Next request completed." });
  await f.conversation.wait();
});

for (const retention of [{ action: "pause", status: "paused" }, { action: "block", status: "blocked", reason: "An approval code is required." }])
for (const ending of ["receipt", "receipt timeout", "human Pause"])
test(`Claude self-${retention.action} delivers its real control response before draining its process: ${ending}`, { timeout: 5_000 }, async t => {
  const f = await claudeSuppliedToolFixture(t);
  const delivered = Promise.withResolvers();
  const wire = [];
  let stream;
  f.behavior.initialize = native => {
    const original = native.client;
    stream = new Duplex({ read() {}, write(chunk, _encoding, callback) {
      const frame = JSON.parse(String(chunk));
      wire.push(frame);
      Promise.resolve().then(async () => {
        if (frame.type === "user") await original.send(frame.message.content, { messageId: frame.uuid });
        if (frame.type === "control_response") delivered.resolve(frame);
        if (frame.type === "control_request") {
          assert.ok(["interrupt", "apply_flag_settings", "set_model"].includes(frame.request.subtype));
          this.push(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: frame.request_id } }) + "\n");
          if (frame.request.subtype === "interrupt") this.push(JSON.stringify({ type: "result", subtype: "success", terminal_reason: "aborted_streaming" }) + "\n");
        }
      }).then(() => callback(), callback);
    } });
    native.client = createClaudeJsonClient({ stream, onEvent: native.options.onEvent, onControlRequest: native.options.onControlRequest,
      onFailure: native.options.onFailure });
    const stop = native.stop;
    native.stop = async () => { native.client.close(); return stop(); };
  };
  const directory = path.join(f.context.workdir, "projects", f.context.workdir.replace(/[^a-zA-Z0-9]/gu, "-"));
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, `${f.conversationId}.jsonl`), JSON.stringify({
    type: "attachment", uuid: "self-pause-goal", timestamp: "2026-10-17T02:00:00.000Z",
    attachment: { type: "goal_status", condition: "Finish the assigned checks", sentinel: true, met: false }
  }) + "\n");
  const original = await f.owner.readGoal(f.entry);
  const effects = [];
  f.tools.execute = async (_input, options) => {
    assert.equal(options.messageId, "pause-at-checkpoint");
    effects.push("pause");
    const result = await f.owner.updateGoal(f.entry, {
      action: retention.action, reason: retention.reason, threadId: f.conversationId,
      createdAt: original.goal.createdAt, objective: original.goal.objective
    });
    effects.push("paused");
    return { ok: true, status: result.goal.status };
  };
  const running = f.owner.run(f.control, f.command("pause-at-checkpoint"), f.options);
  void running.catch(() => {});
  while (!f.accepted.length) {
    t.signal.throwIfAborted();
    await new Promise(resolve => setImmediate(resolve));
  }
  await f.nativeTool("pause-self");
  if (ending === "receipt timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
  const native = f.entry.process;
  stream.push(JSON.stringify({ type: "control_request", request_id: "pause-control", request: {
    subtype: "mcp_message", server_name: "application", message: { jsonrpc: "2.0", id: "pause-self", method: "tools/call",
      params: { name: "inspect_lesson", arguments: { attemptId: "saved-attempt" }, _meta: { "claudecode/toolUseId": "pause-self" } } }
  } }) + "\n");
  const response = await delivered.promise;
  assert.equal(response.response.subtype, "success");
  assert.deepEqual(JSON.parse(response.response.response.mcp_response.result.content[0].text), { ok: true, status: retention.status });
  assert.equal(f.entry.process, native, "A successful write alone is not the CLI's tool receipt");
  assert.equal(wire.some(frame => frame.request?.subtype === "interrupt"), false, "No interrupt overtakes the tool response");
  await f.frame({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "unrelated-tool" }] } });
  assert.equal(f.entry.process, native);
  await assert.rejects(f.call("pause-self"), /retired input/, "No more application effects after the retained stop");
  if (ending === "receipt") {
    stream.push(JSON.stringify({ type: "user", session_id: f.conversationId,
      message: { content: [{ type: "tool_result", tool_use_id: "pause-self", is_error: false }] } }) + "\n");
  } else if (ending === "human Pause") {
    await f.owner.updateGoal(f.entry, { ...original.goal, action: "pause" });
  } else t.mock.timers.tick(30_000);
  await running;
  if (ending === "receipt timeout") assert.match(f.entry.turn.error, /did not acknowledge its goal tool response/);
  assert.deepEqual(effects, ["pause", "paused"]);
  assert.equal(f.entry.process, null, "Pause proves native process cleanup before releasing its handle");
  assert.equal(f.entry.command, null, "The enclosing tool/turn owner drains without a self-wait");
  assert.equal(f.entry.turn.active, false);
  const retained = await f.owner.readGoal(f.entry);
  assert.equal(retained.goal.status, ending === "human Pause" ? "paused" : retention.status);
  assert.equal(f.entry.goalToolStop, null);
  assert.equal(retained.goal.createdAt, original.goal.createdAt);
  assert.equal(retained.goal.objective, original.goal.objective);
});


for (const retention of [{ action: "pause", status: "paused" }, { action: "block", status: "blocked", reason: "A new human approval code is required." }])
test(`Claude ${retention.action} survives ordinary messages and owner recreation; only Resume restores the goal`, { timeout: 5_000 }, async t => {
  const f = await publishedClaudeFixture(t);
  await f.owner.updateGoal(f.entry, { action: "set", objective: "Finish every check", messageId: "lifecycle-set" });
  const original = (await f.owner.readGoal(f.entry)).goal;
  await f.owner.updateGoal(f.entry, { ...original, action: retention.action, reason: retention.reason });
  assert.equal(f.entry.process, null);
  assert.equal((await f.owner.readGoal(f.entry)).goal.status, retention.status);
  // The Stop that paused this working turn retired its process, so the next start stands the checker down.
  await f.send("ordinary-after-pause");
  assert.deepEqual(f.behavior.nativeInputs.slice(-2), ["/goal clear", "Explain"]);
  const clears = () => f.behavior.nativeInputs.filter(input => input === "/goal clear").length;
  const clearsAtStart = clears();
  assert.equal((await readClaudeHistory({ configRoot: f.context.workdir, workdir: f.context.workdir, conversationId: f.conversationId })).goal, null);
  assert.deepEqual((await f.owner.readGoal(f.entry)).goal, { ...original, status: retention.status, ...(retention.reason ? { reason: retention.reason } : {}) });
  await f.frame({ type: "result", subtype: "success", result: "Ordinary answer" });
  await f.owner.close(f.entry);
  await f.reopen();
  assert.deepEqual((await f.owner.readGoal(f.entry)).goal, { ...original, status: retention.status, ...(retention.reason ? { reason: retention.reason } : {}) });
  await f.send("ordinary-after-restart");
  assert.deepEqual(f.behavior.nativeInputs.slice(-2), ["Explain", "Explain"], "the checker stayed down: a restart clears nothing again");
  assert.equal(clears(), clearsAtStart);
  await f.frame({ type: "result", subtype: "success", result: "Still ordinary" });
  await f.owner.updateGoal(f.entry, { action: "resume", ...original, messageId: "lifecycle-resume" });
  assert.equal(f.entry.pausedGoal, null);
  assert.equal(f.entry.blockedGoal, null);
  const resumed = (await f.owner.readGoal(f.entry)).goal;
  assert.equal(resumed.status, "active");
  assert.equal(resumed.objective, original.objective);
  await f.owner.updateGoal(f.entry, { action: "pause", ...resumed });
  await f.owner.updateGoal(f.entry, { action: "cancel", ...resumed, messageId: "lifecycle-cancel" });
  assert.equal((await f.owner.readGoal(f.entry)).goal, null);
  assert.equal(f.entry.pausedGoal, null);
  assert.equal(f.entry.blockedGoal, null);
});


test("Claude refuses ordinary input when the paused native goal could not be cleared, then permits a safe retry", { timeout: 5_000 }, async t => {
  const f = await publishedClaudeFixture(t);
  await f.owner.updateGoal(f.entry, { action: "set", objective: "Finish every check", messageId: "refused-set" });
  const goal = (await f.owner.readGoal(f.entry)).goal;
  // Paused with no Claude running, its checker is stood down by the next start.
  await f.owner.stopConversation(f.entry, "The application stopped.");
  await f.owner.updateGoal(f.entry, { action: "pause", ...goal });
  f.behavior.initialize = native => {
    native.client.send = async (message, input) => {
      assert.equal(message, "/goal clear");
      await native.options.onEvent({ type: "result", subtype: "error_during_execution", is_error: true,
        local_command: "goal", user_message_uuid: input.messageId });
    };
  };
  await assert.rejects(f.send("ordinary-refused"), error => error.delivery === "not-sent");
  assert.equal(f.entry.process, null);
  assert.deepEqual((await f.owner.readGoal(f.entry)).goal, { ...goal, status: "paused" });
  f.behavior.initialize = null;
  await f.send("ordinary-refused");
  assert.equal((await f.owner.readGoal(f.entry)).goal.status, "paused");
  assert.deepEqual(f.behavior.nativeInputs.slice(-2), ["/goal clear", "Explain"]);
  await f.frame({ type: "result", subtype: "success", result: "Ordinary retry" });
});


test("a paused goal's start refuses with the reason its native clear failed, timed out or left no receipt, and sends nothing", { timeout: 5_000 }, async t => {
  const deadlines = holdDeadlines(t, 30_000);
  const f = await publishedClaudeFixture(t);
  await f.owner.updateGoal(f.entry, { action: "set", objective: "Finish every check", messageId: "clear-refusals-set" });
  const goal = (await f.owner.readGoal(f.entry)).goal;
  await f.owner.stopConversation(f.entry, "The application stopped.");
  await f.owner.updateGoal(f.entry, { action: "pause", ...goal });
  const cases = [
    ["conversation_claude_goal_suspend_failed", "Claude could not suspend its retained goal checker.",
      (native, input) => native.options.onEvent({ type: "result", subtype: "error_during_execution", is_error: true, local_command: "goal",
        user_message_uuid: input.messageId })],
    ["conversation_claude_goal_suspend_timeout", "Claude timed out suspending its retained goal checker.", () => {}],
    // Claude answers success but its history never records the clear.
    ["conversation_claude_goal_clear_unconfirmed", "Claude has not saved the retained goal's native clear receipt.",
      (native, input) => native.options.onEvent({ type: "result", subtype: "success", local_command: "goal", user_message_uuid: input.messageId })]
  ];
  for (const [code, message, answer] of cases) {
    const sent = [];
    f.behavior.initialize = native => {
      native.client.send = async (text, input) => { sent.push(text); await answer(native, input); };
    };
    await assert.rejects(deadlines.expire(f.send(`ordinary-${code}`), () => sent.length > 0), { code, message, delivery: "not-sent" });
    assert.deepEqual(sent, ["/goal clear"], `${code}: the person's message is never sent`);
    assert.equal(f.entry.process, null, `${code}: the process that could not stand the checker down is stopped`);
    assert.deepEqual((await f.owner.readGoal(f.entry)).goal, { ...goal, status: "paused" });
  }
});


test("Pausing an idle Claude goal retires its warm process before the next ordinary message", { timeout: 5_000 }, async t => {
  const f = await publishedClaudeFixture(t);
  await f.owner.updateGoal(f.entry, { action: "set", objective: "Finish all checks", messageId: "idle-goal" });
  await f.frame({ type: "result", subtype: "success", result: "Waiting for a prerequisite" });
  const goal = (await f.owner.readGoal(f.entry)).goal;
  assert.ok(f.entry.process);
  assert.equal(f.entry.turn.active, false);
  await f.owner.updateGoal(f.entry, { action: "pause", ...goal });
  assert.equal(f.entry.process, null);
  assert.equal(f.behavior.nativeInputs.at(-1), "/goal clear", "the warm process's checker stands down at Pause");
  const clears = f.behavior.nativeInputs.filter(input => input === "/goal clear").length;
  await f.send("ordinary-after-idle-pause");
  assert.deepEqual(f.behavior.nativeInputs.slice(-2), ["/goal clear", "Explain"]);
  assert.equal(f.behavior.nativeInputs.filter(input => input === "/goal clear").length, clears);
  assert.equal((await f.owner.readGoal(f.entry)).goal.status, "paused");
  await f.frame({ type: "result", subtype: "success", result: "Ordinary answer" });
});


// A hosted goal (2026-11-10): the account hit its usage limit, the turn ended
// with the checker still armed and the control read "paused", so the person
// saw it paused while a restart resumed it and ran ~20 continuation turns.
test("A Claude goal whose turn ended without Pause is active, at its usage limit it waits; Pause sends nothing and the next start clears it locally", { timeout: 5_000 }, async t => {
  const f = await publishedClaudeFixture(t);
  await f.owner.updateGoal(f.entry, { action: "set", objective: "Finish all checks", messageId: "limited-goal" });
  await f.behavior.goalAttachmentWork;
  await f.frame({ type: "result", subtype: "success", result: "Partial progress" });
  assert.equal(f.entry.turn.active, false);
  assert.equal((await f.owner.readGoal(f.entry)).goal.status, "active",
    "nothing paused it: the next turn's checker, or a restart, continues it");
  // Claude ends the next turn at the account's usage limit, as its history records.
  const history = path.join(f.context.workdir, "projects", f.context.workdir.replace(/[^a-zA-Z0-9]/gu, "-"),
    `${f.entry.process.options.sessionId}.jsonl`);
  await appendFile(history, JSON.stringify({ type: "assistant", uuid: "limit", timestamp: new Date().toISOString(),
    isApiErrorMessage: true, error: "rate_limit", apiError: "usage_limit_reached",
    apiErrorParams: { rate_limit_info: { status: "rejected", resetsAt: 1794286800 } },
    message: { role: "assistant", content: [{ type: "text", text: "You've hit your session limit · resets 5am (UTC)" }] } }) + "\n");
  const goal = (await f.owner.readGoal(f.entry)).goal;
  assert.equal(goal.status, "usageLimited");
  assert.equal(goal.resetsAt, 1794286800);
  await f.owner.stopConversation(f.entry, "The application stopped.");
  assert.equal(f.entry.process, null);
  assert.equal((await f.owner.readGoal(f.entry)).goal.status, "usageLimited", "a stopped process keeps the goal waiting");
  const inputs = f.behavior.nativeInputs.length;
  const processes = f.processes.length;
  await f.owner.updateGoal(f.entry, { action: "pause", ...goal });
  assert.equal((await f.owner.readGoal(f.entry)).goal.status, "paused");
  assert.equal(f.behavior.nativeInputs.length, inputs, "Pause sends nothing to Claude");
  assert.equal(f.processes.length, processes, "Pause starts no Claude process");
  await f.send("person-after-pause");
  assert.deepEqual(f.behavior.nativeInputs.slice(inputs), ["/goal clear", "Explain"],
    "the next start stands the native goal down with Claude's local command before the person's own message");
  assert.equal((await f.owner.readGoal(f.entry)).goal.status, "paused");
  await f.frame({ type: "result", subtype: "success", result: "Ordinary answer" });
});


test("Claude Block refuses absent reasons and stale identity before interrupting", { timeout: 5_000 }, async t => {
  const f = await publishedClaudeFixture(t);
  await f.owner.updateGoal(f.entry, { action: "set", objective: "Finish checks", messageId: "block-validation" });
  const goal = (await f.owner.readGoal(f.entry)).goal;
  const process = f.entry.process;
  for (const input of [{ reason: "" }, { reason: "x".repeat(1001) }, { reason: "Missing code", createdAt: goal.createdAt + 1 }]) {
    await assert.rejects(f.owner.updateGoal(f.entry, { ...goal, action: "block", ...input }), {
      code: "conversation_invalid_goal", delivery: "not-sent"
    });
    assert.equal(f.entry.process, process);
    assert.equal((await f.owner.readGoal(f.entry)).goal.status, "active");
    assert.equal(f.entry.blockedGoal, null);
  }
});


test("Claude explicitly pauses a blocked goal without resuming native work", async t => {
  const f = await publishedClaudeFixture(t);
  f.entry.blockedGoal = { threadId: f.entry.id, createdAt: 123, objective: "Finish checks", status: "blocked", reason: "Native loop stopped" };
  const result = await f.owner.updateGoal(f.entry, { action: "pause", threadId: f.entry.id, createdAt: 123, objective: "Finish checks" });
  assert.equal(result.goal.status, "paused");
  assert.equal(f.entry.blockedGoal, null);
  assert.equal(f.entry.pausedGoal.status, "paused");
  assert.equal(f.processes.length, 0);
});

test("a live conversation's history folds only what was appended, and reading many others never parses it from its start again", async t => {
  const { appendFile, mkdir: makeDirectory, mkdtemp: makeTemporary, rm: remove, writeFile: write } = await import("node:fs/promises");
  const { createClaudeHistoryState, ownClaudeHistory } = await import("../src/server/conversation/claudeHistory.js");
  // A live conversation's entry keeps one state for its whole life, never saved with the entry.
  const entry = { id: "entry" };
  assert.equal(ownClaudeHistory(entry), ownClaudeHistory(entry));
  assert.equal(JSON.stringify(entry), JSON.stringify({ id: "entry" }));
  const root = await makeTemporary(path.join(os.tmpdir(), "claude-history-state-"));
  t.after(() => remove(root, { recursive: true, force: true }));
  const directory = path.join(root, "projects", root.replace(/[^a-zA-Z0-9]/gu, "-"));
  await makeDirectory(directory, { recursive: true });
  let clock = Date.parse("2026-11-26T00:00:00Z");
  const at = () => new Date(clock += 1000).toISOString();
  const user = id => JSON.stringify({ type: "user", uuid: id, timestamp: at(), message: { content: `Request ${id}` } });
  const toolResult = (id, parent) => JSON.stringify({ type: "user", uuid: id, parentUuid: parent, timestamp: at(),
    message: { content: [{ type: "tool_result", tool_use_id: `tool-${parent}`, content: "output" }] }, toolUseResult: { stdout: "output" } });
  const block = (id, parent, apiId, content) => JSON.stringify({ type: "assistant", uuid: id, parentUuid: parent, timestamp: at(),
    message: { id: apiId, content: [content] } });
  const text = (id, parent, apiId = `api-${id}`) => block(id, parent, apiId, { type: "text", text: `Answer ${id}` });
  const tool = (id, parent, apiId) => block(id, parent, apiId, { type: "tool_use", id: `tool-${id}`, name: "Bash", input: {} });
  // A conversation of `steps` prompts, each answered after one tool call.
  async function conversation(index, steps) {
    const conversationId = `7b1f9a52-1c1e-4d0b-9a55-${String(index).padStart(12, "0")}`;
    const lines = [];
    for (let step = 0; step < steps; step++) {
      lines.push(user(`u${step}`), tool(`c${step}`, `u${step}`, `api-c${step}`), toolResult(`r${step}`, `c${step}`), text(`a${step}`, `r${step}`));
    }
    const file = path.join(directory, `${conversationId}.jsonl`);
    await write(file, `${lines.join("\n")}\n`);
    return { file, history: createClaudeHistoryState(), options: { configRoot: root, workdir: root, conversationId } };
  }
  const read = (c) => readClaudeHistory({ ...c.options, history: c.history });
  const fresh = (c) => readClaudeHistory({ ...c.options, history: createClaudeHistoryState() });
  const parsed = t.mock.method(JSON, "parse");
  const folded = t.mock.method(Date, "parse");
  async function work(run) {
    parsed.mock.resetCalls();
    folded.mock.resetCalls();
    const result = await run();
    return { result, parsed: parsed.mock.callCount(), folded: folded.mock.callCount() };
  }

  // One appended frame costs the same at 20 and at 2,000 prompts.
  async function appendedOne(steps) {
    const c = await conversation(steps, steps);
    await read(c);
    await appendFile(c.file, `${text("late", `a${steps - 1}`)}\n`);
    const { parsed: parsedFrames, folded: foldedFrames } = await work(() => read(c));
    return { parsedFrames, foldedFrames };
  }
  const small = await appendedOne(20);
  const large = await appendedOne(2000);
  assert.deepEqual(large, small, `after one appended frame, 2,000 prompts parsed ${large.parsedFrames} and folded ${large.foldedFrames} frames, 20 prompts ${small.parsedFrames} and ${small.foldedFrames}`);
  assert.equal(small.parsedFrames, 1);

  // Reading more conversations than the shared cache holds never parses this one again from its start.
  const kept = await conversation(1, 200);
  await read(kept);
  const others = [];
  for (let index = 10; index < 20; index++) others.push(await conversation(index, 5));
  for (const other of others) await read(other);
  await appendFile(kept.file, `${user("after-others")}\n`);
  const again = await work(() => read(kept));
  assert.equal(again.parsed, 1, `after ${others.length} other conversations, a read parsed ${again.parsed} frames of one`);
  assert.deepEqual(again.result, await fresh(kept));

  // Folding only what was appended answers what a fresh read answers: a text block becomes commentary once its
  // message's tool call arrives, and a message saved again after a later prompt is folded with everything.
  const streaming = await conversation(2, 3);
  await appendFile(streaming.file, `${user("s1")}\n${text("s1-text", "s1", "api-s1")}\n`);
  assert.equal((await read(streaming)).messages.at(-1).role, "assistant");
  await appendFile(streaming.file, `${tool("s1-tool", "s1-text", "api-s1")}\n`);
  const streamed = await read(streaming);
  assert.equal(streamed.messages.at(-1).role, "commentary");
  assert.deepEqual(streamed, await fresh(streaming));
  await appendFile(streaming.file, `${toolResult("s1-result", "s1-tool")}\n${tool("s1-again", "s1-result", "api-a0")}\n`);
  assert.deepEqual(await read(streaming), await fresh(streaming));
});

test("a live conversation lets its parsed history go ten minutes after its last read unless a turn runs, and then reads it whole again", async t => {
  const { mkdir: makeDirectory, mkdtemp: makeTemporary, rm: remove, writeFile: write } = await import("node:fs/promises");
  const { ownClaudeHistory } = await import("../src/server/conversation/claudeHistory.js");
  const root = await makeTemporary(path.join(os.tmpdir(), "claude-history-idle-"));
  t.after(() => remove(root, { recursive: true, force: true }));
  const directory = path.join(root, "projects", root.replace(/[^a-zA-Z0-9]/gu, "-"));
  await makeDirectory(directory, { recursive: true });
  const conversationId = "7b1f9a52-1c1e-4d0b-9a55-3c8e2f4d6a11";
  const lines = [];
  for (let step = 0; step < 50; step++) {
    lines.push(JSON.stringify({ type: "user", uuid: `u${step}`, ...(step ? { parentUuid: `a${step - 1}` } : {}), message: { content: `Request ${step}` } }),
      JSON.stringify({ type: "assistant", uuid: `a${step}`, parentUuid: `u${step}`, message: { id: `api-a${step}`, content: [{ type: "text", text: `Answer ${step}` }] } }));
  }
  await write(path.join(directory, `${conversationId}.jsonl`), `${lines.join("\n")}\n`);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // As claudeTurn's entry owns it: busy while a turn is in flight.
  const entry = { id: conversationId };
  let turnRunning = false;
  const own = () => ownClaudeHistory(entry, { busy: () => turnRunning });
  const parsed = t.mock.method(JSON, "parse");
  async function read() {
    parsed.mock.resetCalls();
    const result = await readClaudeHistory({ configRoot: root, workdir: root, conversationId, history: own() });
    return { result, parsed: parsed.mock.callCount() };
  }
  const minute = 60_000;
  const first = await read();
  assert.equal(first.parsed, 100);
  const kept = own();
  t.mock.timers.tick(9 * minute);
  assert.equal((await read()).parsed, 0, "read within ten minutes of its last read, it is kept");
  turnRunning = true;
  t.mock.timers.tick(25 * minute);
  assert.equal((await read()).parsed, 0, "a turn in flight keeps it, however long nothing reads it");
  turnRunning = false;
  t.mock.timers.tick(10 * minute);
  assert.notEqual(own(), kept, "ten idle minutes after its last read, the entry holds none of it");
  const again = await read();
  assert.equal(again.parsed, 100);
  assert.deepEqual(again.result, first.result);
});

test("live Claude history parses only frames appended since the previous read", async t => {
  const { appendFile, mkdir: makeDirectory, mkdtemp: makeTemporary, rename: move, rm: remove, writeFile: write } = await import("node:fs/promises");
  const root = await makeTemporary(path.join(os.tmpdir(), "claude-incremental-"));
  t.after(() => remove(root, { recursive: true, force: true }));
  const directory = path.join(root, "projects", root.replace(/[^a-zA-Z0-9]/gu, "-"));
  await makeDirectory(directory, { recursive: true });
  const conversationId = "7b1f9a52-1c1e-4d0b-9a55-3c8e2f4d6a10";
  const file = path.join(directory, `${conversationId}.jsonl`);
  const options = { configRoot: root, workdir: root, conversationId };
  const user = id => JSON.stringify({ type: "user", uuid: id, message: { content: `Request ${id}` } });
  const answer = (id, parent) => JSON.stringify({ type: "assistant", uuid: id, parentUuid: parent,
    message: { id: `api-${id}`, content: [{ type: "text", text: `Answer ${id}` }] } });
  await write(file, [user("u1"), answer("a1", "u1")].join("\n") + "\n");
  const parse = JSON.parse;
  let parsed = 0;
  JSON.parse = (...args) => { parsed += 1; return parse(...args); };
  try {
    assert.deepEqual((await readClaudeHistory(options)).userIds, ["u1"]);
    assert.equal(parsed, 2);
    parsed = 0;
    // A complete appended frame is parsed once; the writer's unfinished tail is not.
    await appendFile(file, user("u2") + "\n" + user("u3").slice(0, 10));
    assert.deepEqual((await readClaudeHistory(options)).userIds, ["u1", "u2"]);
    assert.equal(parsed, 1);
    parsed = 0;
    await appendFile(file, user("u3").slice(10) + "\n");
    const history = await readClaudeHistory(options);
    assert.deepEqual(history.userIds, ["u1", "u2", "u3"]);
    assert.deepEqual(history.messages.map(message => message.text), ["Answer a1"]);
    assert.equal(parsed, 1);
    parsed = 0;
    assert.deepEqual((await readClaudeHistory(options)).userIds, ["u1", "u2", "u3"]);
    assert.equal(parsed, 0);
    // An unfinished frame longer than one look-back block is still left for the next read.
    const long = JSON.stringify({ type: "user", uuid: "u4", message: { content: "x".repeat(200 * 1024) } });
    await appendFile(file, long.slice(0, 150 * 1024));
    assert.deepEqual((await readClaudeHistory(options)).userIds, ["u1", "u2", "u3"]);
    assert.equal(parsed, 0);
    await appendFile(file, long.slice(150 * 1024) + "\n");
    assert.deepEqual((await readClaudeHistory(options)).userIds, ["u1", "u2", "u3", "u4"]);
    assert.equal(parsed, 1);
    // Replacement and truncation discard the parsed prefix.
    await write(`${file}.next`, [user("r1"), answer("ra", "r1")].join("\n") + "\n");
    await move(`${file}.next`, file);
    assert.deepEqual((await readClaudeHistory(options)).userIds, ["r1"]);
    await write(file, user("t1") + "\n");
    assert.deepEqual((await readClaudeHistory(options)).userIds, ["t1"]);
  } finally { JSON.parse = parse; }
});
