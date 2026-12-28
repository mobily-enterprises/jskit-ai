import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createCodexProviderTurns } from "../src/server/conversation/codexProviderTurns.js";

/** Provider turns over an open client that answers each request with `answer(method, params)`, recording each. */
function providerTurns(answer) {
  const requests = [];
  const provider = {
    errorPrefix: "app_",
    configuration: { controlEnvironmentPrefix: "JSKIT_", controlProbePrefix: "JSKIT_CONTROL_CHECK_" },
    publishNotification() {},
    failObservation() {},
    client: { isOpen: () => true, async request(method, params) { requests.push({ method, params }); return answer(method, params); } }
  };
  return { turns: createCodexProviderTurns({ provider }), provider, requests };
}

const GOAL = Object.freeze({ status: "active", createdAt: 100, objective: "Ship the release" });

test("stopping a lost observation pauses the same goal, interrupts the running turn and confirms it idle", async () => {
  const statuses = ["active", "idle"];
  const { turns, requests } = providerTurns((method, params) => {
    if (method === "thread/goal/get") return { goal: GOAL };
    if (method === "thread/goal/set") return { goal: { ...GOAL, status: params.status } };
    if (method === "thread/read") return { thread: { status: { type: statuses.shift() } } };
    if (method === "thread/turns/list") return { data: [{ id: "turn-9" }] };
    return {};
  });
  assert.deepEqual(await turns.stopThreadForObservationLoss("thread-1", ""), { goal: { ...GOAL, status: "paused" } });
  assert.deepEqual(requests.map(({ method, params }) => [method, params.turnId ?? params.status ?? ""]), [
    ["thread/goal/get", ""], ["thread/goal/set", "paused"], ["thread/read", ""], ["thread/turns/list", ""],
    ["turn/interrupt", "turn-9"], ["thread/read", ""]
  ]);
});

test("stopping a lost observation refuses an unconfirmed goal pause, an unknown running turn and a turn still running", async () => {
  const changedGoal = providerTurns((method) => (method === "thread/goal/get" ? { goal: GOAL }
    : { goal: { ...GOAL, status: "paused", createdAt: 200 } }));
  await assert.rejects(changedGoal.turns.stopThreadForObservationLoss("thread-1", "turn-1"), {
    message: "Codex did not confirm that the same goal was paused.", messageCode: "assistant.codex.goalPauseUnconfirmed"
  });
  assert.equal(changedGoal.requests.some(({ method }) => method === "turn/interrupt"), false);

  const unknown = providerTurns((method) => (method === "thread/goal/get" ? { goal: null }
    : method === "thread/read" ? { thread: { status: "active" } } : { data: [] }));
  await assert.rejects(unknown.turns.stopThreadForObservationLoss("thread-1", ""), { message: "Codex's running turn could not be identified." });
  assert.equal(unknown.requests.some(({ method }) => method === "turn/interrupt"), false);

  const running = providerTurns((method) => (method === "thread/goal/get" ? { goal: { ...GOAL, status: "paused" } }
    : method === "thread/read" ? { thread: { status: { type: "active" } } } : {}));
  await assert.rejects(running.turns.stopThreadForObservationLoss("thread-1", "turn-1"), {
    message: "Codex did not confirm that its turn stopped.", messageCode: "assistant.codex.turnStopUnconfirmed"
  });
  assert.deepEqual(running.requests.map(({ method }) => method), ["thread/goal/get", "thread/read", "turn/interrupt", "thread/read"],
    "a paused goal is not paused again");

  const idle = providerTurns((method) => (method === "thread/goal/get" ? {} : { thread: { status: "notLoaded" } }));
  assert.deepEqual(await idle.turns.stopThreadForObservationLoss("thread-1", "turn-1"), { goal: undefined });
  assert.deepEqual(idle.requests.map(({ method }) => method), ["thread/goal/get", "thread/read"], "an idle thread is not interrupted");
});

test("a thread's control probe whose digest does not match its environment is refused as a retained binding", async () => {
  const environment = { JSKIT_RUN: "run-1", HOME: "/home/person" };
  const expected = createHash("sha256").update(JSON.stringify([["JSKIT_RUN", "run-1"]])).digest("hex");
  for (const [digest, refused] of [["0".repeat(64), true], [expected, false]]) {
    const { turns } = providerTurns(() => ({}));
    const request = async (method, params) => {
      assert.equal(method, "thread/shellCommand");
      const marker = /JSKIT_CONTROL_CHECK_[0-9a-f-]+:/u.exec(params.command)[0];
      const frame = (notificationMethod, extra) => turns.observeNotification({ method: notificationMethod, params: { threadId: "thread-1", turnId: "probe-turn", ...extra } });
      frame("turn/started", { turn: { id: "probe-turn" } });
      frame("item/started", { item: { type: "commandExecution", id: "probe-item", command: params.command } });
      frame("item/completed", { item: { type: "commandExecution", id: "probe-item", exitCode: 0, aggregatedOutput: `${marker}${digest}\n` } });
      frame("turn/completed", {});
      return {};
    };
    const verifying = turns.verifyThreadEnvironment("thread-1", environment, request, AbortSignal.timeout(5_000));
    if (refused) {
      await assert.rejects(verifying, { code: "assistant_agent_control_binding_retained",
        message: "Another native subscriber retained the previous assistant settings. Close the native assistant terminal and retry Resume." });
    } else {
      await verifying;
      assert.equal(turns.isControlProbeTurn("thread-1", "probe-turn"), true);
    }
  }
});

test("stopping a background command refuses an inventory that repeats its cursor, and says the stop is unconfirmed", async () => {
  const { turns, requests } = providerTurns((method) => {
    assert.equal(method, "thread/backgroundTerminals/list");
    return { data: [], nextCursor: "page-2" };
  });
  turns.observeNotification({ method: "item/started", params: { threadId: "thread-1", turnId: "turn-1", item: {
    type: "commandExecution", id: "watch", command: "npm run watch", source: "unifiedExecStartup", processId: "process-1"
  } } });
  const changes = [];
  assert.deepEqual(await turns.stopBackgroundTask("thread-1", "watch", { onChange: (change) => changes.push(change) }), {
    ok: false, stopped: false, messageCode: "assistant.codex.backgroundTaskStopUnconfirmed", error: "Codex repeated its command inventory cursor."
  });
  assert.deepEqual(changes, ["stop_requested", "stop_unconfirmed"]);
  assert.deepEqual(requests.map(({ params }) => params.cursor), [undefined, "page-2"]);
  assert.equal(turns.readBackgroundTasks("thread-1").tasks[0].status, "running", "the command is still reported running");
});
