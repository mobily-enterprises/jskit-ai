import assert from "node:assert/strict";
import test from "node:test";
import {
  changeoverBriefingPending,
  changeoverCaughtUp,
  changeoverPending,
  changeoverPendingMessages,
  changeoverReplacement,
  changeoverRetiredConversations
} from "../src/server/conversation/index.js";

const pendingCodex = {
  messageId: "m-7",
  message: "Continue.",
  displayMessage: "Continue.",
  displayAttachments: [],
  attachmentIds: [],
  seen: { "m-1": "v-1" },
  seenThrough: 41,
  attempted: true,
  threadId: "t-1",
  turnMetadata: {}
};

function replacement(status) {
  return {
    operationId: "op-1",
    engineId: "codex",
    status,
    handover: "Earlier conversation.",
    previous: { engineId: "codex", conversationId: "t-0" }
  };
}

test("a missing record has nothing pending, is caught up and has nothing retired", () => {
  for (const record of [null, undefined]) {
    assert.equal(changeoverPending(record, "codex"), null);
    assert.deepEqual(changeoverPendingMessages(record), []);
    assert.equal(changeoverCaughtUp(record, "codex"), true);
    assert.equal(changeoverReplacement(record), null);
    assert.equal(changeoverBriefingPending(record), false);
    assert.deepEqual(changeoverRetiredConversations(record), []);
  }
});

test("an empty record has nothing pending and is caught up for no engine", () => {
  const record = { lastEngine: "", engines: {} };
  assert.equal(changeoverPending(record, "codex"), null);
  assert.deepEqual(changeoverPendingMessages(record), []);
  assert.equal(changeoverCaughtUp(record, "codex"), false);
  assert.equal(changeoverCaughtUp(record, ""), true);
  assert.equal(changeoverReplacement(record), null);
  assert.equal(changeoverBriefingPending(record), false);
  assert.deepEqual(changeoverRetiredConversations(record), []);
});

test("a record shaped as earlier releases stored it reads without seenThrough or a replacement", () => {
  const record = {
    lastEngine: "codex",
    engines: { codex: { seen: { "m-1": "v-1" } }, api: { seen: {} } },
    rewind: { completed: true }
  };
  assert.equal(changeoverPending(record, "codex"), null);
  assert.equal(changeoverPending(record, "api"), null);
  assert.equal(changeoverPending(record, "claude"), null);
  assert.deepEqual(changeoverPendingMessages(record), []);
  assert.equal(changeoverCaughtUp(record, "codex"), true);
  assert.equal(changeoverCaughtUp(record, "api"), false);
  assert.equal(changeoverReplacement(record), null);
  assert.equal(changeoverBriefingPending(record), false);
  assert.deepEqual(changeoverRetiredConversations(record), []);
});

test("a pending attempt is read for its engine and listed with its engine id", () => {
  const record = {
    lastEngine: "api",
    engines: { codex: { seen: {}, seenThrough: 41, pending: pendingCodex }, api: { seen: {}, seenThrough: 12 } }
  };
  assert.deepEqual(changeoverPending(record, "codex"), pendingCodex);
  assert.equal(changeoverPending(record, "api"), null);
  assert.deepEqual(changeoverPendingMessages(record), [{ engineId: "codex", ...pendingCodex }]);
  assert.equal(changeoverCaughtUp(record, "codex"), false);
  assert.equal(changeoverCaughtUp(record, "api"), true);
});

test("a preparing replacement is read but its briefing is not pending; a ready one's is", () => {
  const preparing = { lastEngine: "codex", engines: { codex: { seen: {} } }, replacement: replacement("preparing") };
  assert.deepEqual(changeoverReplacement(preparing), replacement("preparing"));
  assert.equal(changeoverBriefingPending(preparing), false);

  const ready = { lastEngine: "codex", engines: { codex: { seen: {} } }, replacement: replacement("ready") };
  assert.deepEqual(changeoverReplacement(ready), replacement("ready"));
  assert.equal(changeoverBriefingPending(ready), true);
});

test("retired conversations are returned as a copy the caller may change", () => {
  const retired = { engineId: "codex", conversationId: "t-0", operationId: "op-1", successorConversationId: "t-1",
    acceptedAt: "2026-12-01T00:00:00.000Z" };
  const record = { lastEngine: "codex", engines: {}, retiredConversations: [retired] };
  const read = changeoverRetiredConversations(record);
  assert.deepEqual(read, [retired]);
  read.push({ engineId: "api" });
  assert.equal(record.retiredConversations.length, 1);
});

test("a record that is not an object is refused", () => {
  const accessors = [
    record => changeoverPending(record, "codex"),
    changeoverPendingMessages,
    record => changeoverCaughtUp(record, "codex"),
    changeoverReplacement,
    changeoverBriefingPending,
    changeoverRetiredConversations
  ];
  for (const accessor of accessors) {
    for (const record of ["{\"lastEngine\":\"codex\"}", 7, true, [{ lastEngine: "codex" }]]) {
      assert.throws(() => accessor(record), TypeError);
    }
  }
});
