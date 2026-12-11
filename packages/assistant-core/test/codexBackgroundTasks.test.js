import assert from "node:assert/strict";
import test from "node:test";
import { CodexAppServerAgentProvider } from "../src/server/conversation/codexProvider.js";

const THREAD = "thread-1";
const TURN = "turn-1";

// The native command item Codex sends for a command it runs in the background.
function backgroundCommand(id, { processId = `process-${id}`, command = `npm run watch -- ${id}`, source = "unifiedExecStartup" } = {}) {
  return { type: "commandExecution", id, command, cwd: "/work", commandActions: [], status: "inProgress", source,
    ...(processId ? { processId } : {}) };
}

function itemFrame(method, item, { threadId = THREAD, turnId = TURN } = {}) {
  return { method, params: { threadId, turnId, item } };
}

// A provider on a recorded native connection: each request answers from `answer` and is kept in `requests`.
function recordedProvider(answer = () => ({})) {
  const provider = new CodexAppServerAgentProvider({}, { credentials: { assertCurrent() {} } });
  const requests = [];
  const observationFailures = [];
  provider.client = { isOpen: () => true, close() {}, async request(method, params) {
    requests.push([method, params]);
    return answer(method, params);
  } };
  provider.failObservation = error => { observationFailures.push(error); };
  return { provider, requests, observationFailures };
}

test("a Codex thread lists its open background commands from the native frames, capped at 50 entries of 200 characters", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-02T09:00:00.000Z") });
  const { provider } = recordedProvider();
  try {
    const long = `node -e '${"x".repeat(300)}'`;
    provider.publishNotification(itemFrame("item/started", backgroundCommand("watch")));
    t.mock.timers.tick(1000);
    provider.publishNotification(itemFrame("item/started", backgroundCommand("long", { command: long })));
    // A foreground command, one without a native process and another thread's command are not this thread's background work.
    provider.publishNotification(itemFrame("item/started", backgroundCommand("foreground", { source: "agent" })));
    provider.publishNotification(itemFrame("item/started", backgroundCommand("no-process", { processId: "" })));
    provider.publishNotification(itemFrame("item/started", backgroundCommand("elsewhere"), { threadId: "thread-2" }));
    const { backgroundTasks, tasks } = provider.readBackgroundTasks(THREAD);
    assert.equal(backgroundTasks, 2);
    assert.deepEqual(tasks, [
      { id: "watch", kind: "command", description: "npm run watch -- watch", startedAt: "2026-12-02T09:00:00.000Z", status: "running" },
      { id: "long", kind: "command", description: long.slice(0, 200), startedAt: "2026-12-02T09:00:01.000Z", status: "running" }
    ]);
    assert.equal(tasks[1].description.length, 200);
    assert.deepEqual(provider.readBackgroundTasks("thread-2").tasks.map(task => task.id), ["elsewhere"]);

    for (let index = 0; index < 60; index += 1) {
      provider.publishNotification(itemFrame("item/started", backgroundCommand(`extra-${index}`), { turnId: "turn-2" }));
    }
    const { backgroundTasks: open, tasks: capped } = provider.readBackgroundTasks(THREAD);
    assert.equal(open, 62, "The count keeps every open command");
    assert.equal(capped.length, 50);
    assert.deepEqual(capped.slice(0, 3).map(task => task.id), ["watch", "long", "extra-0"]);
  } finally {
    provider.close();
  }
});

test("a Codex background command leaves the list when Codex completes it", () => {
  const { provider } = recordedProvider();
  try {
    provider.publishNotification(itemFrame("item/started", backgroundCommand("watch")));
    provider.publishNotification(itemFrame("item/started", backgroundCommand("server")));
    provider.publishNotification(itemFrame("item/completed", { ...backgroundCommand("watch"), status: "completed", exitCode: 0 }));
    assert.deepEqual(provider.readBackgroundTasks(THREAD).tasks.map(task => task.id), ["server"]);
  } finally {
    provider.close();
  }
});

test("stopping one Codex background command terminates only its process and leaves the turn running", async () => {
  const { provider, requests, observationFailures } = recordedProvider((method, params) => {
    if (method === "thread/backgroundTerminals/list") {
      return { data: [
        { processId: "process-server", itemId: "server", command: "npm run serve", cwd: "/work" },
        { processId: "process-watch", itemId: "watch", command: "npm run watch", cwd: "/work" }
      ], nextCursor: null };
    }
    if (method === "thread/backgroundTerminals/terminate") {
      assert.deepEqual(provider.readBackgroundTasks(THREAD).tasks.find(task => task.id === "watch")?.status, "stopping");
      return { terminated: params.processId === "process-watch" };
    }
    throw new Error(`Unexpected ${method}`);
  });
  try {
    provider.publishNotification(itemFrame("item/started", backgroundCommand("server")));
    provider.publishNotification(itemFrame("item/started", backgroundCommand("watch")));
    assert.deepEqual(await provider.stopBackgroundTask(THREAD, "watch"), { ok: true, stopped: true });
    assert.deepEqual(requests.map(([method]) => method), ["thread/backgroundTerminals/list", "thread/backgroundTerminals/terminate"]);
    assert.deepEqual(requests[1][1], { threadId: THREAD, processId: "process-watch" });
    // Codex reports the killed command as failed; the turn is neither interrupted nor failed.
    provider.publishNotification(itemFrame("item/completed", { ...backgroundCommand("watch"), status: "failed", exitCode: 143 }));
    assert.deepEqual(provider.readBackgroundTasks(THREAD).tasks.map(task => [task.id, task.status]), [["server", "running"]]);
    assert.equal(provider.interruptionOutcome(THREAD, TURN), "");
    assert.deepEqual(observationFailures, []);
  } finally {
    provider.close();
  }
});

test("stopping a Codex background command refuses an id that is not open, without asking Codex", async () => {
  const { provider, requests } = recordedProvider();
  try {
    provider.publishNotification(itemFrame("item/started", backgroundCommand("watch")));
    provider.publishNotification(itemFrame("item/started", backgroundCommand("done")));
    provider.publishNotification(itemFrame("item/completed", { ...backgroundCommand("done"), status: "completed" }));
    provider.publishNotification(itemFrame("item/started", backgroundCommand("foreground", { source: "agent" })));
    for (const [threadId, taskId] of [[THREAD, "missing"], [THREAD, "done"], [THREAD, "foreground"], ["thread-2", "watch"], [THREAD, ""]]) {
      await assert.rejects(provider.stopBackgroundTask(threadId, taskId), error => error.status === 404 &&
        error.code === "codex_background_task_not_running" && error.messageCode === "assistant.codex.backgroundTaskNotRunning" &&
        error.message === "This Codex background command is not running.");
    }
    assert.deepEqual(requests, []);
  } finally {
    provider.close();
  }
});

test("a Codex background command whose process now belongs to another command is not stopped, and the turn keeps running", async () => {
  const { provider, requests, observationFailures } = recordedProvider(method => {
    if (method === "thread/backgroundTerminals/list") {
      return { data: [{ processId: "process-watch", itemId: "recycled", command: "sleep 100", cwd: "/work" }] };
    }
    throw new Error(`Unexpected ${method}`);
  });
  try {
    provider.publishNotification(itemFrame("item/started", backgroundCommand("watch")));
    assert.deepEqual(await provider.stopBackgroundTask(THREAD, "watch"), { ok: false, stopped: false,
      messageCode: "assistant.codex.backgroundTaskStopUnconfirmed", error: "The native command identity changed during Stop." });
    assert.deepEqual(requests.map(([method]) => method), ["thread/backgroundTerminals/list"]);
    assert.deepEqual(provider.readBackgroundTasks(THREAD).tasks.map(task => [task.id, task.status]), [["watch", "running"]]);
    assert.deepEqual(observationFailures, []);
  } finally {
    provider.close();
  }
});
