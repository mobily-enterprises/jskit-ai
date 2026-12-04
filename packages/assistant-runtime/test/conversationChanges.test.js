import assert from "node:assert/strict";
import test from "node:test";
import { createConversationChangeFollower } from "../src/client/support/conversationChanges.js";

// A browser following a shared conversation's change notices: the list is refreshed for its surface, the open
// conversation is read again, and never while this browser's own answer streams or a read is under way.
function follower({ active = "12", busy = false } = {}) {
  const state = { active, busy, lists: 0, reads: [] };
  const changes = createConversationChangeFollower({
    surfaceId: () => "team",
    readerId: () => "1",
    activeConversationId: () => state.active,
    busy: () => state.busy,
    refreshList: async () => { state.lists += 1; },
    readConversation: async id => { state.reads.push(id); }
  });
  return { state, changes };
}

test("a notice for the open conversation refreshes the list and reads it again; others only refresh the list", async () => {
  const { state, changes } = follower();
  await changes.notice({ surfaceId: "team", conversationId: "12" });
  await changes.notice({ surfaceId: "team", conversationId: "40" });
  await changes.notice({ surfaceId: "other", conversationId: "12" });
  assert.equal(state.lists, 2, "Another surface's notice changes nothing here");
  assert.deepEqual(state.reads, ["12"]);
});

test("while this browser is busy, notices wait and give one read once it is idle", async () => {
  const { state, changes } = follower({ busy: true });
  await changes.notice({ surfaceId: "team", conversationId: "12" });
  await changes.notice({ surfaceId: "team", conversationId: "12" });
  assert.deepEqual(state.reads, [], "Its own streaming answer is never interrupted");
  state.busy = false;
  await changes.idle();
  await changes.idle();
  assert.deepEqual(state.reads, ["12"], "Two notices while busy give one read");
});

test("with no conversation open, a notice only refreshes the list", async () => {
  const { state, changes } = follower({ active: "" });
  await changes.notice({ surfaceId: "team", conversationId: "12" });
  await changes.idle();
  assert.deepEqual([state.lists, state.reads], [1, []]);
});

test("a notice this reader's own message caused refreshes the list but never re-reads what this browser already shows", async () => {
  const { state, changes } = follower();
  await changes.notice({ surfaceId: "team", conversationId: "12", actorId: "1" });
  await changes.notice({ surfaceId: "team", conversationId: "12", actorId: "2" });
  assert.deepEqual([state.lists, state.reads], [2, ["12"]], "Only the other person's message is read again");
});

test("change reads run one at a time: notices during a read give one more read once it ends", async () => {
  const gate = Promise.withResolvers();
  let running = 0;
  let mostAtOnce = 0;
  const reads = [];
  const changes = createConversationChangeFollower({
    surfaceId: () => "team", readerId: () => "1", activeConversationId: () => "12", busy: () => false,
    refreshList: async () => {},
    readConversation: async id => {
      running += 1;
      mostAtOnce = Math.max(mostAtOnce, running);
      reads.push(id);
      if (reads.length === 1) await gate.promise;
      running -= 1;
    }
  });
  const first = changes.notice({ surfaceId: "team", conversationId: "12", actorId: "2" });
  await changes.notice({ surfaceId: "team", conversationId: "12", actorId: "2" });
  await changes.notice({ surfaceId: "team", conversationId: "12", actorId: "2" });
  gate.resolve();
  await first;
  assert.deepEqual([reads.length, mostAtOnce], [2, 1], "Two notices during the first read give one more read, never two at once");
});
