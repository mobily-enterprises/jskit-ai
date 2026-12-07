import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import knex from "knex";
import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import { answer, assistantDatabase, assistantServer, eventually, migrateAssistantDatabase } from "./chatStreamServer.js";

// Two copies of the application on one database, as a load balancer without sticky routing serves them: a browser's
// Stop, its next message and its retry may each reach the copy that is not running the conversation's turn. Each
// scenario takes `databases(t)`, which answers the two servers' Knex instances on one database; the SQLite, MySQL
// and PostgreSQL test files each run them on theirs.

// Short lease timings, so a test sees a heartbeat, a stop mark and a lease running out within a second.
const TIMING = Object.freeze({ heartbeatMs: 25, leaseMs: 2000, pollMs: 25 });

/**
 * Both servers on one SQLite database in memory, through one Knex.
 * @param {import("node:test").TestContext} t
 */
async function sqliteDatabases(t) {
  const database = await assistantDatabase();
  return { a: database, b: database, destroy: () => database.destroy() };
}

/**
 * Both servers on one test database of the run's DB_CLIENT (createPackageTestKnex's: a lettered copy of TEST_DB_NAME
 * on MySQL, a schema of the test's own on PostgreSQL), each through a Knex of its own, as two servers have.
 * @param {"mysql2" | "pg"} client
 */
function claimedDatabases(client) {
  return async () => {
    const teardown = [];
    const a = await createPackageTestKnex({ after: cleanup => teardown.push(cleanup) },
      { environment: { ...process.env, DB_CLIENT: client } });
    await migrateAssistantDatabase(a);
    const b = knex(a.client.config);
    return { a, b, async destroy() {
      await b.destroy();
      for (const cleanup of teardown) await cleanup();
    } };
  };
}

/**
 * Two servers, `a` and `b`, on one database. `options` go to both; `optionsA` and `optionsB` to one.
 * @param {import("node:test").TestContext} t
 */
async function twoServers(t, databases, stepsA, stepsB, options = {}, { a: optionsA = {}, b: optionsB = {} } = {}) {
  const database = await databases(t);
  // The database goes after both servers have closed: t.after hooks run in the order they were added.
  let servers;
  try {
    servers = {
      a: await assistantServer(t, stepsA, { database: database.a, turnLease: TIMING, ...options, ...optionsA }),
      b: await assistantServer(t, stepsB, { database: database.b, turnLease: TIMING, ...options, ...optionsB })
    };
  } finally {
    t.after(() => database.destroy());
  }
  return servers;
}

// A step that streams a few words, then runs until its model request is aborted, as a long turn does, or the test ends.
async function* runsUntilStopped(_body, signal, model) {
  model.started.resolve();
  signal.addEventListener("abort", () => model.stopped.resolve(), { once: true });
  yield { choices: [{ delta: { content: "Looking at your week" } }] };
  const ends = AbortSignal.any([signal, model.ending.signal]);
  await new Promise((_resolve, reject) => {
    if (ends.aborted) reject(ends.reason);
    else ends.addEventListener("abort", () => reject(ends.reason), { once: true });
  });
}

// A step that answers `text` once `released` settles, or the test ends.
function answersOnceReleased(released, text) {
  return async function* (_body, _signal, model) {
    model.started.resolve();
    await Promise.race([released, new Promise(resolve => model.ending.signal.addEventListener("abort", resolve, { once: true }))]);
    yield* answer(text);
  };
}

/** `promise`, or a failure saying `message` once `timeoutMs` passes first. */
async function within(promise, message, timeoutMs = 5000) {
  const timeout = new AbortController();
  try {
    return await Promise.race([promise, delay(timeoutMs, null, { signal: timeout.signal }).then(() => assert.fail(message))]);
  } finally {
    timeout.abort();
  }
}

const statuses = async server => (await server.turnRequests()).map(row => row.status);

async function stopReachesTheOtherServer(t, databases) {
  const { a, b } = await twoServers(t, databases, [runsUntilStopped], []);
  const first = a.stream({ messageId: "first", input: "Plan my week" });
  await a.model.started.promise;
  const conversationId = await a.conversationOf(first);

  const before = Date.now();
  const stopped = await b.stop(conversationId);
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  assert.deepEqual(stopped.body, { conversationId: String(conversationId), cancelled: true });
  await within(a.model.stopped.promise, "Server A's model request is aborted");
  const events = await first.ended;
  const error = events.find(event => event.type === "error");
  assert.deepEqual([error?.code, events.at(-1).status], ["assistant_stream_aborted", "aborted"], JSON.stringify(events));
  assert.deepEqual([error.message, error.stopped.by], ["Stopped by Ava Moretti.", "person"]);
  assert.ok(Date.parse(error.stopped.at) >= before - 1000);
  assert.deepEqual(await statuses(a), ["aborted"]);
}

async function messageWaitsForTheOtherServersTurn(t, databases) {
  const release = Promise.withResolvers();
  const { a, b } = await twoServers(t, databases, [answersOnceReleased(release.promise, "Your week is planned.")],
    [() => answer("Rest on Sunday.")], { whileAnswering: "wait" });
  const first = a.stream({ messageId: "first", input: "Plan my week" });
  await a.model.started.promise;
  const conversationId = await a.conversationOf(first);

  const second = b.stream({ messageId: "second", conversationId, input: "And Sunday?" });
  await eventually(() => second.events.length > 0, "The second message's stream starts while it waits");
  // jskit-test: fixed-wait - the window in which server B must run no second turn beside server A's
  await delay(200);
  assert.deepEqual(second.events.map(event => event.type), ["meta"], JSON.stringify(second.events));
  assert.equal(b.model.requests.length, 0, "Server B runs no second turn beside server A's");

  release.resolve();
  assert.equal((await first.ended).at(-1).status, "completed");
  const events = await second.ended;
  assert.equal(events.at(-1).status, "completed", JSON.stringify(events));
  assert.equal(events.filter(event => event.type === "assistant_message").at(-1).text, "Rest on Sunday.");
  assert.ok(JSON.stringify(b.model.requests[0].messages).includes("Your week is planned."),
    "The second turn is answered with the first turn's answer in view");
  assert.deepEqual(await statuses(a), ["completed", "completed"]);
}

async function messageInterruptsTheOtherServersTurn(t, databases) {
  const { a, b } = await twoServers(t, databases, [runsUntilStopped], [() => answer("Rest on Sunday.")]);
  const first = a.stream({ messageId: "first", input: "Plan my week" });
  await a.model.started.promise;
  const conversationId = await a.conversationOf(first);

  const second = b.stream({ messageId: "second", conversationId, input: "And Sunday?" });
  await within(a.model.stopped.promise, "Server B's message stops server A's answer");
  const stopped = (await first.ended).find(event => event.type === "error");
  assert.deepEqual([stopped?.code, stopped?.stopped?.by], ["assistant_stream_aborted", "message"], JSON.stringify(stopped));
  const events = await second.ended;
  assert.equal(events.at(-1).status, "completed", JSON.stringify(events));
  assert.equal(events.filter(event => event.type === "assistant_message").at(-1).text, "Rest on Sunday.");
  assert.deepEqual(await statuses(a), ["aborted", "completed"]);
}

async function stoppedServersTurnIsTakenOver(t, databases) {
  // Server A never beats again after its claim, as a server that stopped mid-turn: its lease runs out after a second.
  const { a, b } = await twoServers(t, databases, [runsUntilStopped], [() => answer("Rest on Sunday.")], { whileAnswering: "wait" },
    { a: { turnLease: { heartbeatMs: 60_000, leaseMs: 1000, pollMs: 25 } } });
  const first = a.stream({ messageId: "first", input: "Plan my week" });
  await a.model.started.promise;
  const conversationId = await a.conversationOf(first);

  const second = b.stream({ messageId: "second", conversationId, input: "And Sunday?" });
  await eventually(() => second.events.length > 0, "The second message's stream starts while it waits");
  assert.equal(b.model.requests.length, 0, "The lease of server A's turn has not run out yet");
  const events = await within(second.ended, "The second message is answered once the lease runs out");
  assert.equal(events.at(-1).status, "completed", JSON.stringify(events));
  assert.equal(events.filter(event => event.type === "assistant_message").at(-1).text, "Rest on Sunday.");

  const [abandoned] = await a.turnRequests();
  assert.equal(abandoned.status, "failed", "The stopped server's turn is failed, not left running");
  assert.equal(JSON.parse(abandoned.response_json).failure.messageCode, "assistant.runtime.request.serverStopped");
  const replayed = await b.stream({ messageId: "first", input: "Plan my week" }).ended;
  assert.deepEqual(replayed.slice(-2).map(event => event.code || event.status), ["assistant_turn_server_stopped", "failed"],
    JSON.stringify(replayed));
}

async function stopFailsAStoppedServersTurn(t, databases) {
  const { a, b } = await twoServers(t, databases, [runsUntilStopped], [], {},
    { a: { turnLease: { heartbeatMs: 60_000, leaseMs: 500, pollMs: 25 } } });
  const first = a.stream({ messageId: "first", input: "Plan my week" });
  await a.model.started.promise;
  const conversationId = await a.conversationOf(first);

  const stopped = await within(b.stop(conversationId), "Stop answers once the lease runs out");
  assert.deepEqual(stopped.body, { conversationId: String(conversationId), cancelled: true });
  assert.deepEqual(await statuses(a), ["failed"]);
}

async function stoppedMessageIsRefusedOnTheOtherServer(t, databases) {
  const { a, b } = await twoServers(t, databases, [runsUntilStopped], []);
  const request = { messageId: "first", input: "Plan my week" };
  const first = a.stream(request);
  await a.model.started.promise;
  const conversationId = await a.conversationOf(first);
  assert.equal((await a.stop(conversationId)).body.cancelled, true);
  await first.ended;

  // Its receipt, saved in the database, answers it on any server: the words it streamed, then its stop.
  const replayed = await b.stream(request).ended;
  assert.deepEqual(replayed.map(event => event.type), ["meta", "assistant_message", "error", "done"], JSON.stringify(replayed));
  assert.deepEqual([replayed[2].code, replayed[2].stopped.by, replayed[3].status], ["assistant_stream_aborted", "person", "aborted"]);
  assert.equal(b.model.requests.length, 0, "Server B's model never hears the stopped message");
  assert.deepEqual(await statuses(a), ["aborted"]);
}

export {
  claimedDatabases,
  messageInterruptsTheOtherServersTurn,
  messageWaitsForTheOtherServersTurn,
  sqliteDatabases,
  stopFailsAStoppedServersTurn,
  stopReachesTheOtherServer,
  stoppedMessageIsRefusedOnTheOtherServer,
  stoppedServersTurnIsTakenOver
};
