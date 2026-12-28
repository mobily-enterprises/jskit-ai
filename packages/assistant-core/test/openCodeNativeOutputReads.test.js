import assert from "node:assert/strict";
import test from "node:test";
import { createOpenCodeTemporaryConversations } from "../src/server/conversation/openCodeTemporaryConversations.js";
import { nativeOutputKey } from "../src/server/conversation/nativeOutputCursor.js";

// A Temporary chat's OpenCode read after the record's native output cursor reads the newest message pages back to the
// one holding the cursor's message, never the whole session: the same rows at 50 turns as at 5,000. A cursor OpenCode
// can no longer place reads every row, so the scoped conversation reconciles in full.

const SMALL = 50;
const LARGE = 5_000;

/** An answered native turn's rows: the request, then its reasoning and answer. */
function answeredTurn(index) {
  return [
    { id: `user-${index}`, type: "user", time: { created: 2 * index }, content: [{ type: "text", text: `Question ${index}` }] },
    { id: `answer-${index}`, type: "assistant", time: { created: 2 * index + 1, completed: 2 * index + 1 }, finish: "stop", content: [
      { type: "reasoning", id: `reasoning-${index}`, text: `Reasoning ${index}` },
      { type: "text", text: `Answer ${index}` }
    ] }
  ];
}

/** An OpenCode session of `size` answered turns, counting the rows each read returns. */
function openCodeSession(size) {
  const session = { rows: Array.from({ length: size }, (_, index) => answeredTurn(index + 1)).flat(), returned: 0, pages: 0 };
  const client = {
    async sessionStatus() { return { type: "idle" }; },
    // A limited read is the newest page; `before` continues with older rows, as OpenCode's own reads.
    async messages(_id, { limit, before } = {}) {
      const end = before ? Number(before) : session.rows.length;
      const start = limit ? Math.max(0, end - limit) : 0;
      const data = structuredClone(session.rows.slice(start, end));
      session.pages += 1;
      session.returned += data.length;
      return { data, ...(limit && start > 0 ? { nextCursor: String(start) } : {}) };
    }
  };
  const target = { server: { client }, abortController: new AbortController(), sessionId: "session" };
  const conversations = createOpenCodeTemporaryConversations({
    processes: new Map([["session", target]]),
    temporaryConversations: new Map(),
    processOwner: { async stopUnobservedSession() { throw new Error("An idle session is never stopped."); } }
  });
  session.read = (input = {}, inputMessageId = "") => conversations.readPreparedConversation({
    key: "session", conversationId: "conversation", persistent: true, process: async () => ({}),
    messages: { messageId: (...parts) => parts.join(":"), readError: () => "", inputMessageId },
    failure: error => { throw error; }
  }, { persistent: true, ...input });
  /** What a read costs: the native pages it asks for and the rows they return. */
  session.cost = async (input, inputMessageId) => {
    const [pages, returned] = [session.pages, session.returned];
    const result = await session.read(input, inputMessageId);
    return { result, pages: session.pages - pages, returned: session.returned - returned };
  };
  return session;
}

/** The cursor a scoped conversation keeps once it has settled the first `settled` of these messages. */
function cursorAt(messages, settled) {
  return { settled, lastId: nativeOutputKey(messages[settled - 1]) };
}

test("an OpenCode read after the cursor reads the same rows at 50 turns as at 5,000, and returns the output from the cursor on", async () => {
  const costs = {};
  for (const size of [SMALL, LARGE]) {
    const session = openCodeSession(size);
    const whole = (await session.read()).messages;
    assert.equal(whole.length, 2 * size);
    session.rows.push(...answeredTurn(size + 1));
    const { result, ...cost } = await session.cost({ after: cursorAt(whole, whole.length) }, `user-${size + 1}`);
    costs[size] = cost;
    assert.equal(result.fromCursor, true);
    assert.deepEqual(result.messages.map(message => message.text), [`Answer ${size}`, `Reasoning ${size + 1}`, `Answer ${size + 1}`]);
    assert.equal(result.admitted, true, "the request the window's rows hold is admitted");
    assert.equal(result.runId, `user-${size + 1}`);
    assert.equal(result.text, `Answer ${size + 1}`);
  }
  assert.deepEqual(costs[LARGE], costs[SMALL], `A read cost ${JSON.stringify(costs[SMALL])} at ${SMALL} turns and ${JSON.stringify(costs[LARGE])} at ${LARGE}.`);
});

test("output after a cursor held many turns back is all returned, read back only to the cursor's page", async () => {
  const costs = {};
  for (const size of [2 * 100, LARGE]) {
    const session = openCodeSession(size);
    const whole = (await session.read()).messages;
    // Output still being written held the cursor 70 turns back; those turns all ended since.
    const { result, ...cost } = await session.cost({ after: cursorAt(whole, whole.length - 140) });
    costs[size] = cost;
    assert.equal(result.fromCursor, true);
    assert.equal(result.messages.length, 141);
    assert.equal(result.messages[0].text, `Answer ${size - 70}`);
    assert.equal(result.messages.at(-1).text, `Answer ${size}`);
  }
  assert.deepEqual(costs[LARGE], costs[2 * 100]);
  assert.equal(costs[LARGE].pages, 2, "two newest pages hold the 70 turns since the cursor");
});

test("a cursor whose message OpenCode no longer holds reads every row, so the conversation reconciles in full", async () => {
  const session = openCodeSession(SMALL);
  const whole = (await session.read()).messages;
  const after = cursorAt(whole, whole.length);
  // The session was reverted past the cursor's answer and answered again.
  session.rows.splice(-2, 2, ...answeredTurn(SMALL + 1));
  const { result, returned, pages } = await session.cost({ after });
  assert.equal(result.fromCursor, undefined);
  assert.equal(result.messages.length, 2 * SMALL);
  // Every row was read again, once: the session's 100 rows are one native page.
  assert.deepEqual({ returned, pages }, { returned: 2 * SMALL, pages: 1 });
});

test("a steer's tail stays incomplete while it is written and keeps its identity once complete", async () => {
  const session = openCodeSession(SMALL);
  const whole = (await session.read()).messages;
  const after = cursorAt(whole, whole.length);
  const answer = { id: "answer-next", type: "assistant", time: { created: 1_000_001 }, content: [{ type: "text", text: "Looking at the logs." }] };
  session.rows.push(
    { id: "user-next", type: "user", time: { created: 1_000_000 }, content: [{ type: "text", text: "Check the logs" }] }, answer,
    { id: "user-steer", type: "user", time: { created: 1_000_002 }, content: [{ type: "text", text: "Only today's" }] });
  const during = await session.read({ after }, "user-steer");
  assert.equal(during.admitted, true);
  assert.deepEqual(during.messages.slice(1).map(message => [message.text, message.complete]), [["Looking at the logs.", false]]);
  Object.assign(answer, { time: { created: 1_000_001, completed: 1_000_003 }, finish: "stop" });
  session.rows.push({ id: "answer-steer", type: "assistant", time: { created: 1_000_004, completed: 1_000_005 }, finish: "stop",
    content: [{ type: "text", text: "Today's logs are clean." }] });
  const ended = await session.read({ after });
  assert.equal(ended.fromCursor, true);
  assert.deepEqual(ended.messages.slice(1).map(message => [message.text, message.complete]),
    [["Looking at the logs.", true], ["Today's logs are clean.", true]]);
  assert.equal(nativeOutputKey(ended.messages[1]), nativeOutputKey(during.messages[1]));
  assert.equal(ended.runId, "user-steer");
});

test("a new OpenCode session's empty cursor reads its rows from the start", async () => {
  const session = openCodeSession(1);
  const { result, pages } = await session.cost({ after: { settled: 0, lastId: "" } });
  assert.equal(pages, 1);
  assert.equal(result.fromCursor, undefined);
  assert.deepEqual(result.messages.map(message => message.text), ["Reasoning 1", "Answer 1"]);
});
