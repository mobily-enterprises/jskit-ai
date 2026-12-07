import assert from "node:assert/strict";
import test from "node:test";
import { createGoals, planningNotes, planningTools, startResumer } from "../src/server/index.js";
import { createGoalsRepository } from "../src/server/repositories/goalsRepository.js";
import { FALLBACK_MS, PAST_DUE_MS, RETRY_MS, earliest, startWakeLoop } from "../src/server/wakeLoop.js";

// The goals', summaries' and resumer's loops no longer ask the database every few seconds on every server: each looks
// when it is woken or when the time its last look named comes, at most a minute later. Without a database: the loop's
// timing on a mocked clock, and the stores' statements on stand-in handles.

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("earliest answers the first of the times it is given, leaving out missing ones", () => {
  assert.equal(earliest(null, undefined), null);
  assert.equal(earliest("2026-01-02T00:00:00.000Z", new Date("2026-01-01T00:00:00.000Z"), null).toISOString(), "2026-01-01T00:00:00.000Z");
});

test("a wake loop looks at once, then when its look says, at most a minute later, soon after a failed look, and on a wake", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const FAILED = Symbol("the database unreachable");
  const answers = [new Date(1_000_000 + 30_000), null, FAILED, new Date(0)];
  const looks = [];
  const loop = startWakeLoop({
    look: async () => {
      looks.push(Date.now());
      const answer = answers.shift();
      if (answer === FAILED) throw new Error("database unreachable");
      return answer;
    }
  });
  await settle();
  assert.deepEqual(looks, [1_000_000], "it looks at once");

  t.mock.timers.tick(29_999);
  await settle();
  assert.equal(looks.length, 1, "it sleeps until the time its look named");
  t.mock.timers.tick(1);
  await settle();
  assert.equal(looks.length, 2);

  t.mock.timers.tick(FALLBACK_MS);
  await settle();
  assert.equal(looks.length, 3, "a look that names no time sleeps at most a minute");

  t.mock.timers.tick(RETRY_MS);
  await settle();
  assert.equal(looks.length, 4, "a failed look is tried again soon");

  t.mock.timers.tick(PAST_DUE_MS);
  await settle();
  assert.equal(looks.length, 5, "a time already past is looked at again a second later");

  loop.wake();
  await settle();
  assert.equal(looks.length, 6, "a wake looks at once");
  await loop.stop();
  t.mock.timers.tick(FALLBACK_MS * 2);
  await settle();
  assert.equal(looks.length, 6, "a stopped loop looks no more");
});

test("a wake while a look runs has it look again as soon as that look ends", async () => {
  let release;
  let looks = 0;
  const loop = startWakeLoop({
    look: async () => {
      looks += 1;
      if (looks === 1) await new Promise((resolve) => { release = resolve; });
      return null;
    }
  });
  await settle();
  loop.wake();
  loop.wake();
  release();
  await settle();
  await settle();
  assert.equal(looks, 2, "two wakes during one look give one more look");
  await loop.stop();
});

test("the resumer takes stalled replies over only once the first run has gone stale", async () => {
  let stale = new Date(Date.now() + 60_000);
  const taken = [];
  const runs = {
    nextStale: async () => stale,
    takeOverStalled: async () => {
      taken.push("look");
      return [{ conversation_id: "1" }];
    }
  };
  const resumed = [];
  let resumer = startResumer({ runs, resume: async (run) => resumed.push(run.conversation_id) });
  await settle();
  await resumer.drain(1000);
  assert.deepEqual(taken, [], "nothing is stale yet: no scan of the runs");

  stale = new Date(0);
  resumer = startResumer({ runs, resume: async (run) => resumed.push(run.conversation_id) });
  await settle();
  await settle();
  await resumer.drain(1000);
  assert.deepEqual([taken.length, resumed], [1, ["1"]]);
});

/** A goals handle that records each statement it is asked for. */
function goalsHandle({ goal = null } = {}) {
  const statements = [];
  return {
    statements,
    withTransaction: (options, work) => work(options),
    raw: (sql) => sql,
    query: async ({ filters }) => {
      statements.push(["query", filters]);
      return { records: goal ? [goal] : [] };
    },
    patch: async (id, changes) => statements.push(["patch", id, changes]),
    patchWhere: async (filters, changes) => statements.push(["patchWhere", filters, changes]),
    aggregate: async (request) => {
      statements.push(["aggregate", request]);
      return [{ free: "2026-01-02T00:00:00.000Z", lapsed: null, leases: "2026-01-01T12:00:00.000Z" }];
    }
  };
}

test("the paused goals of many conversations are resumed in one statement, and none for an empty list", async () => {
  const handle = goalsHandle();
  const repository = createGoalsRepository({ goals: handle, options: {} });
  await repository.resumePaused(["7", "8", "7", 9]);
  await repository.resumePaused("10");
  await repository.resumePaused([]);
  assert.deepEqual(handle.statements.map(([kind, filters]) => [kind, filters]), [
    ["patchWhere", { conversationIn: ["7", "8", "9"], status: "paused" }],
    ["patchWhere", { conversationIn: ["10"], status: "paused" }]
  ]);
});

test("the rounds' loop learns when to look again in one read of the active goals", async () => {
  const handle = goalsHandle();
  const due = await createGoalsRepository({ goals: handle, options: {} }).nextDue();
  assert.equal(due.toISOString(), "2026-01-01T12:00:00.000Z", "the first of a queued round and a lease's end");
  assert.equal(handle.statements.length, 1);
  assert.deepEqual(handle.statements[0][1].filters, { status: "active" });
});

test("a goal loop's drain waits for its last look's read, so nothing reaches the database after it", async () => {
  // The look finds nothing due, then reads when to look next; that read is still out when the server stops.
  let answer = null;
  const answered = new Promise((resolve) => { answer = resolve; });
  let reading = null;
  const read = new Promise((resolve) => { reading = resolve; });
  const statements = [];
  const handle = {
    withTransaction: (options, work) => work(options),
    claim: async () => {
      statements.push("claim");
      return [];
    },
    aggregate: async () => {
      statements.push("aggregate");
      reading();
      await answered;
      return [{}];
    }
  };
  const unused = async () => { throw new Error("nothing is due, so no hook is called"); };
  const goals = createGoals({
    resources: { agentGoals: handle }, systemContext: () => ({}), runs: {},
    find: unused, respond: unused, claim: unused, record: unused
  });
  const loop = goals.start();
  await read;
  let drained = false;
  const draining = loop.drain(5000).then(() => { drained = true; });
  await settle();
  assert.equal(drained, false, "the drain waits while the look's read is out");
  answer();
  await draining;
  const done = statements.length;
  await settle();
  assert.deepEqual(statements, ["claim", "aggregate"], "one look, and nothing sent after the drain");
  assert.equal(statements.length, done);
});

test("a goal that stops at its limit adds a full stop after its objective only when it ends in none", async () => {
  const recorded = [];
  for (const objective of ["A big job.", "Is it done?", "Tidy the files"]) {
    const handle = goalsHandle({ goal: { id: 1, conversation_id: "5", objective, status: "active", rounds: 3, max_rounds: 3 } });
    const goals = createGoals({
      resources: { agentGoals: handle },
      systemContext: () => ({}),
      runs: {},
      find: async (goal) => goal,
      respond: async () => {},
      claim: async () => {},
      record: async (_row, message) => recorded.push(message.detail)
    });
    await goals.afterTurn("5");
  }
  assert.deepEqual(recorded, [
    "Stopped after 3 rounds without finishing: A big job. Ask to carry on to continue.",
    "Stopped after 3 rounds without finishing: Is it done? Ask to carry on to continue.",
    "Stopped after 3 rounds without finishing: Tidy the files. Ask to carry on to continue."
  ]);
});

test("a turn's state note reads its to-do list and its notes together, and the tools' inputs are made once", async () => {
  const started = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const planning = {
    currentTodos: async () => { started.push("todos"); await gate; return null; },
    jobNotes: async () => { started.push("notes"); await gate; return ["file a.txt"]; },
    mergeTodos: async () => {},
    setJobNotes: async () => {}
  };
  const note = planningNotes(planning, "5");
  await settle();
  assert.deepEqual(started.sort(), ["notes", "todos"], "both reads start before either answers");
  release();
  await note;
  const first = planningTools({ planning, conversationId: "5", post: async () => {} });
  const second = planningTools({ planning, conversationId: "6", post: async () => {} });
  assert.equal(first.keepNotes.inputSchema, second.keepNotes.inputSchema);
  assert.equal(first.updateTodos.inputSchema, second.updateTodos.inputSchema);
});
