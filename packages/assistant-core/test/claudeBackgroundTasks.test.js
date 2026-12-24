import assert from "node:assert/strict";
import test from "node:test";
import { createClaudeConversationTurn } from "../src/server/conversation/claudeNativeTurn.js";
import { claudeNativeMessageId } from "../src/server/conversation/claudeHistory.js";
import { createClaudeBackgroundTasks } from "../src/server/conversation/claudeBackgroundTasks.js";

// A native turn whose process hands out Claude's control client, as the
// retained owner's getProcess does; without control, the process is gone.
function fixture({ control = true } = {}) {
  const events = [];
  const requests = [];
  const client = {
    async send(_message, { messageId }) { await turn.receive({ type: "user", uuid: messageId, session_id: "native-session" }); },
    async interrupt() {},
    async request(request) { requests.push(request); return {}; }
  };
  const turn = createClaudeConversationTurn({ conversationId: "native-session", onEvent: async event => events.push(event),
    process: { getProcess: () => control ? { client } : null } });
  turn.begin({ id: "turn-1" });
  const send = (id = "first") => turn.send(client, "Hello", { messageId: claudeNativeMessageId(id), accept: async () => {} });
  const diagnostics = () => events.filter(event => event.type === "diagnostic" && event.stage === "background_tasks");
  const settled = () => events.filter(event => event.type === "settled");
  return { turn, events, client, requests, send, diagnostics, settled };
}

// Frame shapes from Claude Code's stream-json, as the recorded frames in
// claudeTurn.test.js carry them: task_started names task_type, description and
// tool_use_id; a background_tasks_changed entry names task_id, task_type and ambient.
const started = (taskId, fields = {}) => ({ type: "system", subtype: "task_started", task_id: taskId, tool_use_id: `toolu_${taskId}`,
  task_type: "local_bash", is_backgrounded: true, ...fields });
const notified = (taskId, status) => ({ type: "system", subtype: "task_notification", task_id: taskId, status });

test("Claude's background tasks are listed from each task frame, with ambient work skipped", async () => {
  const { turn, send, diagnostics } = fixture();
  await send();
  await turn.receive(started("b0server", { description: "Start the dev server" }));
  await turn.receive(started("agent-1", { task_type: "local_agent", description: "Review the diff" }));
  await turn.receive(started("ambient-1", { ambient: true, description: "Ambient watcher" }));
  const listed = turn.read().tasks;
  assert.deepEqual(listed.map(({ startedAt, ...task }) => task), [
    { id: "b0server", kind: "local_bash", description: "Start the dev server", status: "running" },
    { id: "agent-1", kind: "local_agent", description: "Review the diff", status: "running" }
  ]);
  assert.ok(listed.every(task => !Number.isNaN(Date.parse(task.startedAt))));
  assert.equal(turn.read().backgroundTasks, 2);
  assert.deepEqual(diagnostics().at(-1).tasks, listed, "The background_tasks diagnostic lists the same open tasks");
  assert.equal(diagnostics().at(-1).backgroundTasks, 2);

  await turn.receive({ type: "system", subtype: "task_updated", task_id: "agent-1", patch: { status: "running", is_backgrounded: true } });
  assert.equal(turn.read().backgroundTasks, 2);
  // Claude's full list replaces the open set: a task it no longer lists ends,
  // one it lists first is opened, and an ambient one is never counted.
  await turn.receive({ type: "system", subtype: "background_tasks_changed", tasks: [
    { task_id: "b0server", task_type: "local_bash" }, { task_id: "remote", task_type: "remote_agent" },
    { task_id: "watcher", task_type: "local_bash", ambient: true }
  ] });
  assert.deepEqual(turn.read().tasks.map(task => [task.id, task.kind, task.description, task.status]),
    [["b0server", "local_bash", "Start the dev server", "running"], ["remote", "remote_agent", "", "running"]]);
  await turn.receive({ type: "system", subtype: "task_updated", task_id: "remote", patch: { status: "completed" } });
  await turn.receive(notified("b0server", "failed"));
  assert.deepEqual([turn.read().tasks, turn.read().backgroundTasks], [[], 0]);
  assert.deepEqual(diagnostics().at(-1).tasks, []);
  turn.stop();
});

test("a listed task carries Claude's own description, cut to 200 characters, never command text", async () => {
  const { turn, send } = fixture();
  await send();
  await turn.receive({ type: "assistant", uuid: "call", message: { id: "api", stop_reason: "tool_use", content: [{ type: "tool_use",
    id: "toolu_secret", name: "Bash", input: { command: "curl -H 'Authorization: secret-token' example.test", run_in_background: true } }] } });
  await turn.receive(started("secret", { tool_use_id: "toolu_secret", command: "curl -H 'Authorization: secret-token' example.test" }));
  await turn.receive(started("long", { description: "é".repeat(150) + "x".repeat(100) }));
  const [secret, long] = turn.read().tasks;
  assert.equal(secret.description, "", "A task without Claude's description shows none");
  assert.equal(JSON.stringify(turn.read().tasks).includes("secret-token"), false);
  assert.equal(long.description, "é".repeat(150) + "x".repeat(50));
  turn.stop();
});

test("the tasks list holds at most 50 open tasks while the count keeps them all", async () => {
  const { turn, send, diagnostics } = fixture();
  await send();
  await turn.receive({ type: "system", subtype: "background_tasks_changed",
    tasks: Array.from({ length: 60 }, (_, index) => ({ task_id: `task-${index}`, task_type: "local_bash" })) });
  assert.equal(turn.read().backgroundTasks, 60);
  assert.equal(turn.read().tasks.length, 50);
  assert.equal(turn.read().tasks[0].id, "task-0");
  assert.equal(diagnostics().at(-1).tasks.length, 50);
  turn.stop();
});

test("stopBackgroundTask sends Claude's stop_task control for an open task and refuses any other id", async () => {
  const { turn, send, requests } = fixture();
  await send();
  await turn.receive(started("b0watch", { description: "Watch the build" }));
  await turn.receive(started("b0done"));
  await turn.receive(notified("b0done", "completed"));
  for (const taskId of ["unknown", "b0done", "", undefined]) {
    await assert.rejects(turn.stopBackgroundTask(taskId), {
      code: "assistant_claude_background_task_not_running", messageCode: "assistant.claude.backgroundTaskNotRunning" });
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(await turn.stopBackgroundTask("b0watch"), { ok: true, stopped: true });
  assert.deepEqual(requests, [{ subtype: "stop_task", task_id: "b0watch" }]);
  assert.equal(turn.read().tasks[0].status, "stopping");
  assert.equal(turn.read().backgroundTasks, 1, "The task stays open until Claude reports it ended");
  await turn.receive(notified("b0watch", "stopped"));
  await assert.rejects(turn.stopBackgroundTask("b0watch"), { messageCode: "assistant.claude.backgroundTaskNotRunning" });
  turn.stop();
});

test("stopBackgroundTask refuses without a control client and answers Claude's refusal", async () => {
  const unavailable = fixture({ control: false });
  await unavailable.send();
  await unavailable.turn.receive(started("b0watch"));
  await assert.rejects(unavailable.turn.stopBackgroundTask("b0watch"), {
    code: "assistant_claude_background_task_control_unavailable", messageCode: "assistant.claude.backgroundTaskControlUnavailable" });
  unavailable.turn.stop();

  const { turn, send, client } = fixture();
  await send();
  await turn.receive(started("b0watch"));
  client.request = async () => { throw new Error("No task found with ID: b0watch"); };
  assert.deepEqual(await turn.stopBackgroundTask("b0watch"), { ok: false, stopped: false,
    messageCode: "assistant.claude.backgroundTaskStopRefused", error: "No task found with ID: b0watch" });
  assert.equal(turn.read().tasks[0].status, "running", "A refused stop leaves the task as it was");
  turn.stop();
});

// Reported from Vibe64 (public issue #64): Claude answered, then stopped its own
// leftover watcher. Claude reports the stopped task and writes no new result, so
// the finished turn waited for one until a later stop marked it interrupted
// ("Stopped before it finished.").
for (const [name, end] of [
  ["Claude's own stop", async turn => turn.receive(notified("b0watch", "stopped"))],
  ["Claude's own kill", async turn => turn.receive(notified("b0watch", "killed"))],
  ["a requested stop", async turn => {
    await turn.stopBackgroundTask("b0watch");
    await turn.receive(notified("b0watch", "stopped"));
  }],
  ["a requested stop Claude's list reports first", async turn => {
    await turn.stopBackgroundTask("b0watch");
    await turn.receive({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    await turn.receive(notified("b0watch", "stopped"));
  }],
  ["Claude's own stop its list reports first", async turn => {
    await turn.receive({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    await turn.receive(notified("b0watch", "stopped"));
  }]
]) test(`a finished turn whose last background task ends by ${name} settles completed with its answer`, async () => {
  const { turn, send, settled } = fixture();
  await send();
  await turn.receive(started("b0watch", { description: "Watch the dev server log" }));
  await turn.receive({ type: "result", subtype: "success", result: "Done. The server is running." });
  assert.deepEqual([turn.read().active, turn.read().phase], [true, "background"]);
  await end(turn);
  assert.deepEqual([turn.read().active, turn.read().status, turn.read().text, turn.read().error],
    [false, "completed", "Done. The server is running.", ""]);
  assert.deepEqual(settled().map(event => [event.status, event.text]), [["completed", "Done. The server is running."]]);
  turn.stop("Claude's process ended.");
  assert.equal(turn.read().status, "completed", "A later process stop leaves the finished turn completed");
});

test("a task that ends on its own after the result still waits for Claude's answer to it", async () => {
  const { turn, send, settled } = fixture();
  await send();
  await turn.receive(started("b0build"));
  await turn.receive({ type: "result", subtype: "success", result: "Build started." });
  await turn.receive(notified("b0build", "completed"));
  assert.deepEqual([turn.read().active, settled().length], [true, 0]);
  await turn.receive({ type: "user", uuid: "notice", origin: { kind: "task-notification" } });
  await turn.receive({ type: "result", subtype: "success", result: "The build passed." });
  assert.deepEqual(settled().map(event => [event.status, event.text]), [["completed", "The build passed."]]);
});

test("a stopped task's notification after a model loop resumed cannot settle that loop with the old answer", async () => {
  const { turn, send, settled } = fixture();
  await send();
  await turn.receive(started("b0watch"));
  await turn.receive({ type: "result", subtype: "success", result: "Watching." });
  await turn.receive({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  await turn.receive({ type: "stream_event", event: { type: "message_start", message: { id: "follow-up" } } });
  await turn.receive(notified("b0watch", "stopped"));
  assert.deepEqual([turn.read().active, settled().length], [true, 0]);
  await turn.receive({ type: "result", subtype: "success", result: "Watcher gone." });
  assert.deepEqual(settled().map(event => event.text), ["Watcher gone."]);
});

test("a stopped task while other tasks run keeps the background wait", async () => {
  const { turn, send, settled } = fixture();
  await send();
  await turn.receive(started("b0watch"));
  await turn.receive(started("b0build"));
  await turn.receive({ type: "result", subtype: "success", result: "Both running." });
  await turn.receive(notified("b0watch", "killed"));
  assert.deepEqual([turn.read().active, turn.read().phase, settled().length], [true, "background", 0]);
  await turn.receive(notified("b0build", "stopped"));
  assert.deepEqual(settled().map(event => [event.status, event.text]), [["completed", "Both running."]]);
});

test("a task that leaves Claude's list after many others closed still gives the turn's outcome back when its stop is notified", () => {
  const tasks = createClaudeBackgroundTasks({ failure: message => new Error(message) });
  const frame = (subtype, fields) => ({ type: "system", subtype, ...fields });
  // The oldest task, then fifty that start and end on their own while it runs.
  tasks.received(frame("task_started", { task_id: "oldest", task_type: "local_bash" }), null);
  for (let index = 0; index < 50; index += 1) {
    tasks.received(frame("task_started", { task_id: `task-${index}`, task_type: "local_bash" }), null);
    tasks.received(frame("task_notification", { task_id: `task-${index}`, status: "completed" }), null);
  }
  // The oldest leaves Claude's list as the turn finishes: its outcome waits for its notification.
  assert.equal(tasks.received(frame("background_tasks_changed", { tasks: [] }), "outcome"), null);
  // It was stopped, so no model loop answers it and the outcome comes back.
  assert.equal(tasks.received(frame("task_notification", { task_id: "oldest", status: "stopped" }), null), "outcome");
});
