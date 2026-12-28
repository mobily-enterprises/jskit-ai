import assert from "node:assert/strict";
import test from "node:test";
import { createCodexConversationCommands } from "../src/server/conversation/codexConversations.js";
import { nativeOutputKey } from "../src/server/conversation/nativeOutputCursor.js";

// A Temporary chat's Codex read after the record's native output cursor reads the newest turns back to the turn
// holding the cursor's message, never the whole thread: the same turns at 50 turns as at 5,000. A cursor Codex can no
// longer place reads every turn, so the scoped conversation reconciles in full.

const SMALL = 50;
const LARGE = 5_000;

/** An answered native turn: its request, reasoning and final answer. */
function answeredTurn(index, status = "completed") {
  return { id: `turn-${index}`, status, items: [
    { type: "userMessage", id: `user-${index}`, clientId: `msg-${index}`, content: [{ type: "text", text: `Question ${index}` }] },
    { type: "reasoning", id: `reasoning-${index}`, summary: [`Reasoning ${index}`] },
    { type: "agentMessage", id: `answer-${index}`, phase: "final_answer", text: `Answer ${index}` }
  ] };
}

/** A paginated Codex thread of `size` answered turns, counting the turns each read returns. */
function codexThread(size) {
  const thread = { turns: Array.from({ length: size }, (_, index) => answeredTurn(index + 1)), returned: 0, pages: 0 };
  const provider = {
    subscribe: () => () => {},
    async readThreadStatus(threadId) { return { raw: { id: threadId, historyMode: "paginated", status: "idle" } }; },
    async listThreadTurns(_threadId, { limit, sortDirection, cursor }) {
      const ordered = sortDirection === "desc" ? thread.turns.toReversed() : thread.turns;
      const offset = Number(cursor || 0);
      const data = structuredClone(ordered.slice(offset, offset + limit));
      thread.pages += 1;
      thread.returned += data.length;
      return { data, nextCursor: offset + limit < ordered.length ? String(offset + limit) : null };
    },
    async readGoal() { return { goal: null }; },
    async stopThreadForObservationLoss() {}
  };
  const commands = createCodexConversationCommands({
    async checkpoint() {},
    async deferCheckpoint() {},
    isClosing: () => false,
    captureContext: () => null,
    runInContext: (_context, operation) => operation(),
    codexAppServerConversationMessageId: (...parts) => parts.join(":"),
    conversationPreparation: { async context() { return { result: { provider } }; } },
    namespace: sessionId => sessionId,
    providerSessions: { owner: { providers: new Map([["provider", provider]]), holdProvider: () => () => {} } },
    turnOutcomes: { USER_CANCELLED: "user_cancelled", SERVICE_RESTART: "service_restart" }
  });
  // The conversation this server already observes, as a running chat's is.
  commands.observeCodexConversation("session", "thread", provider);
  thread.read = (input = {}) => commands.readPersistentCodexConversation("session", { conversationId: "thread", ...input }, { provider });
  /** What a read costs: the provider pages it asks for and the turns they return. */
  thread.cost = async (input) => {
    const [pages, returned] = [thread.pages, thread.returned];
    const result = await thread.read(input);
    return { result, pages: thread.pages - pages, returned: thread.returned - returned };
  };
  return thread;
}

/** The cursor a scoped conversation keeps once it has settled the first `settled` of these messages. */
function cursorAt(messages, settled) {
  return { settled, lastId: nativeOutputKey(messages[settled - 1]) };
}

test("a Codex read after the cursor reads the same turns at 50 turns as at 5,000, and returns the output from the cursor on", async () => {
  const costs = {};
  for (const size of [SMALL, LARGE]) {
    const thread = codexThread(size);
    const whole = (await thread.read()).messages;
    assert.equal(whole.length, 2 * size);
    thread.turns.push(answeredTurn(size + 1));
    const { result, ...cost } = await thread.cost({ after: cursorAt(whole, whole.length), messageId: `msg-${size + 1}` });
    costs[size] = cost;
    assert.equal(result.fromCursor, true);
    assert.deepEqual(result.messages.map(message => message.text), [`Answer ${size}`, `Reasoning ${size + 1}`, `Answer ${size + 1}`]);
    assert.equal(result.admitted, true, "the request the window's turns hold is admitted");
    assert.equal(result.runId, `turn-${size + 1}`);
  }
  assert.deepEqual(costs[LARGE], costs[SMALL], `A read cost ${JSON.stringify(costs[SMALL])} at ${SMALL} turns and ${JSON.stringify(costs[LARGE])} at ${LARGE}.`);
});

test("output after a cursor held several turns back is all returned, read back only to the cursor's turn", async () => {
  const costs = {};
  for (const size of [SMALL, LARGE]) {
    const thread = codexThread(size);
    const whole = (await thread.read()).messages;
    // Output still being written held the cursor at turn size - 7's answer; seven turns ended since.
    const { result, ...cost } = await thread.cost({ after: cursorAt(whole, whole.length - 14) });
    costs[size] = cost;
    assert.equal(result.fromCursor, true);
    assert.equal(result.messages.length, 15);
    assert.equal(result.messages[0].text, `Answer ${size - 7}`);
    assert.equal(result.messages.at(-1).text, `Answer ${size}`);
  }
  assert.deepEqual(costs[LARGE], costs[SMALL]);
  assert.ok(costs[LARGE].returned < 20, `The read returned ${costs[LARGE].returned} turns.`);
});

test("a cursor whose message Codex no longer holds reads every turn, so the conversation reconciles in full", async () => {
  const thread = codexThread(SMALL);
  const whole = (await thread.read()).messages;
  const after = cursorAt(whole, whole.length);
  // The thread was rolled back past the cursor's turn and answered again.
  thread.turns.splice(-2, 2, answeredTurn(SMALL + 1));
  const { result, returned, pages } = await thread.cost({ after });
  assert.equal(result.fromCursor, undefined);
  assert.equal(result.messages.length, 2 * (SMALL - 1));
  // Every turn is read once, newest first, five to a page, looking for the cursor's message; no second full read.
  assert.deepEqual({ returned, pages }, { returned: SMALL - 1, pages: Math.ceil((SMALL - 1) / 5) }, "every turn was read again, once");
});

test("a steer's tail stays incomplete while its turn runs and keeps its output's identity once the turn ends", async () => {
  const thread = codexThread(SMALL);
  const whole = (await thread.read()).messages;
  const after = cursorAt(whole, whole.length);
  const running = { id: `turn-${SMALL + 1}`, status: "inProgress", items: [
    { type: "userMessage", id: "user-next", clientId: "msg-next", content: [{ type: "text", text: "Check the logs" }] },
    { type: "agentMessage", id: "looking", text: "Looking at the logs." },
    { type: "userMessage", id: "user-steer", clientId: "msg-steer", content: [{ type: "text", text: "Only today's" }] },
    { type: "agentMessage", id: "steered", text: "Reading today's logs." }
  ] };
  thread.turns.push(running);
  const during = await thread.read({ after, messageId: "msg-steer" });
  assert.equal(during.status, "inProgress");
  assert.equal(during.admitted, true);
  assert.deepEqual(during.messages.slice(1).map(message => [message.text, message.complete]),
    [["Looking at the logs.", false], ["Reading today's logs.", false]]);
  running.status = "completed";
  running.items.push({ type: "agentMessage", id: "done", phase: "final_answer", text: "Today's logs are clean." });
  const ended = await thread.read({ after });
  assert.equal(ended.fromCursor, true);
  assert.deepEqual(ended.messages.slice(1).map(message => [message.text, message.complete]), [
    ["Looking at the logs.", true], ["Reading today's logs.", true], ["Today's logs are clean.", true]
  ]);
  assert.equal(ended.messages.at(-1).role, "assistant");
  assert.deepEqual(ended.messages.slice(1, 3).map(nativeOutputKey), during.messages.slice(1).map(nativeOutputKey),
    "a message whose role changed as its turn went on keeps the identity the cursor compares");
});

test("a new Codex thread's empty cursor reads its turns from the start", async () => {
  const thread = codexThread(1);
  const { result, pages } = await thread.cost({ after: { settled: 0, lastId: "" } });
  assert.equal(pages, 1);
  assert.equal(result.fromCursor, undefined);
  assert.deepEqual(result.messages.map(message => message.text), ["Reasoning 1", "Answer 1"]);
});
