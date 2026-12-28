import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CODEX_APP_SERVER_RECENT_TURN_LIMIT,
  CodexRecentTurnKeys,
  CodexRecentTurnMap,
  codexAppServerInterruptUnavailableResponse
} from "../src/server/conversation/codexTurnState.js";

test("a server's recent turn keys keep only the newest, and a key added again becomes the newest", () => {
  assert.equal(new CodexRecentTurnKeys().limit, CODEX_APP_SERVER_RECENT_TURN_LIMIT);
  const keys = new CodexRecentTurnKeys(3);
  keys.add("t:1").add("t:2").add("t:3");
  keys.add("t:1");
  keys.add("t:4");
  assert.deepEqual([...keys], ["t:3", "t:1", "t:4"], "the oldest key, t:2, is dropped, not the re-added t:1");
});

test("a server's recent turn map keeps only the newest entries, and an entry set again becomes the newest", () => {
  assert.equal(new CodexRecentTurnMap().limit, CODEX_APP_SERVER_RECENT_TURN_LIMIT);
  const map = new CodexRecentTurnMap(2);
  map.set("t:1", "a").set("t:2", "b");
  map.set("t:1", "c");
  map.set("t:3", "d");
  assert.deepEqual([...map], [["t:1", "c"], ["t:3", "d"]]);
});

test("an interrupt with nothing ready to interrupt says whether a turn is still starting", () => {
  assert.deepEqual(codexAppServerInterruptUnavailableResponse({ active: true, threadId: " thread-1 ", turnId: "" }, "app_codex_turn_interrupt_failed"), {
    active: true,
    code: "app_codex_turn_interrupt_failed",
    error: "The active Codex app-server turn is not ready to interrupt yet.",
    ok: false,
    operationOutcome: "interrupt_unavailable",
    refreshRecommended: true,
    retryable: true,
    threadId: "thread-1",
    turnId: ""
  });
  assert.deepEqual(codexAppServerInterruptUnavailableResponse({ threadId: "thread-1", turnId: "turn-9" }), {
    active: false,
    code: "codex_turn_interrupt_failed",
    error: "No active Codex app-server turn is available to interrupt.",
    ok: false,
    operationOutcome: "interrupt_unavailable",
    refreshRecommended: true,
    retryable: false,
    threadId: "thread-1",
    turnId: "turn-9"
  });
});
