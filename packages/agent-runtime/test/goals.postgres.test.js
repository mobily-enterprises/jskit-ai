import assert from "node:assert/strict";
import test from "node:test";
import { GOAL_LIMITS, createGoals, createRuns, goalTools } from "../src/server/index.js";
import { OTHER_DATABASE, agentOwner, testDatabase } from "./support/database.js";

// Goal rounds (after DeepSeek Harness P3–P5), with scripted turns in place of the model: a reply
// that stops short is sent another round until it marks the goal complete; "blocked" needs real
// attempts; the round cap and the cost limit end it; only the person's own turn opens one.
async function setup(context, script, { limits = {}, spent = 0 } = {}) {
  const knex = await testDatabase(context);
  const agent = await agentOwner(knex);
  const runs = createRuns(agent);
  const recorded = [];
  const notified = [];
  const prompts = [];
  let goals = null;
  const turn = async (row, options) => {
    prompts.push(options.prompt);
    return script(goalTools(goals.operationsFor(row, { human: !options.goalTurn, ...options })), options.prompt);
  };
  goals = createGoals({
    ...agent,
    runs,
    limits: { ...GOAL_LIMITS, retryMs: 200, ...limits },
    find: async (goal) => ({ conversation_id: goal.conversation_id }),
    respond: turn,
    claim: (row) => runs.claim(row.conversation_id),
    record: async (_row, event) => recorded.push(event),
    notify: async (_row, event) => notified.push(event.type),
    spent: async () => spent
  });
  // The person's own turn, then whatever rounds it leads to.
  const ask = async (conversationId = 1) => {
    await turn({ conversation_id: conversationId }, { prompt: "", goalTurn: false });
    await goals.afterTurn(conversationId);
    await goals.runDue();
  };
  const goalOf = (conversationId = 1) => knex("agent_goals").where({ conversation_id: conversationId }).orderBy("id", "desc").first();
  return { knex, runs, goals, ask, goalOf, recorded, notified, prompts };
}

test("a reply that stops short gets another round and finishes the goal", { skip: OTHER_DATABASE }, async (context) => {
  const { ask, goalOf, recorded, prompts } = await setup(context, async (tools, prompt) => {
    if (!prompt) return tools.createGoal.execute({ objective: "Make the report and check it." });
    assert.match(prompt, /<goal_round>/u);
    assert.match(prompt, /Round: 1\/24/u);
    assert.match(prompt, /inspect them instead of assuming earlier narration/u);
    const done = await tools.updateGoal.execute({ action: "complete" });
    assert.match(done.note, /closing message/u);
    return done;
  });
  await ask();
  const goal = await goalOf();
  assert.equal(goal.status, "complete");
  assert.equal(goal.rounds, 1, "one round was enough");
  assert.equal(prompts.length, 2);
  assert.deepEqual(recorded.map((event) => event.text), ["Working on a goal", "Goal complete"]);
});

test("blocked is refused before three rounds", { skip: OTHER_DATABASE }, async (context) => {
  const answers = [];
  const { ask, goalOf, recorded } = await setup(context, async (tools, prompt) => {
    if (!prompt) return tools.createGoal.execute({ objective: "Do something hard." });
    answers.push(await tools.updateGoal.execute({ action: "blocked", reason: "stuck" }));
    return null;
  }, { limits: { maxRounds: 5 } });
  await ask();
  assert.match(answers[0].error, /at least 3 rounds/u, "round 1 can't give up");
  assert.match(answers[1].error, /at least 3 rounds/u, "nor round 2");
  assert.equal(answers[2].status, "blocked", "round 3 can");
  assert.match(answers[2].note, /concrete blocking condition/u);
  const goal = await goalOf();
  assert.equal(goal.status, "blocked");
  assert.equal(goal.rounds, 3);
  assert.equal(goal.reason, "stuck");
  assert.equal(recorded.at(-1).detail, "Blocked: Do something hard.. stuck");
});

test("the round cap stops a goal that never completes, and says so", { skip: OTHER_DATABASE }, async (context) => {
  const { ask, goalOf, recorded, notified } = await setup(context, async (tools, prompt) => (prompt ? null : tools.createGoal.execute({ objective: "Endless." })), { limits: { maxRounds: 3 } });
  await ask();
  const goal = await goalOf();
  assert.equal(goal.status, "blocked");
  assert.equal(goal.rounds, 3);
  assert.match(goal.reason, /limit of 3 rounds/u);
  assert.equal(recorded.at(-1).text, "Stopped working on the goal", "the person is told");
  assert.match(recorded.at(-1).detail, /^Stopped after 3 rounds without finishing: Endless\. Ask to carry on to continue\.$/u);
  assert.equal(notified.at(-1), "messages");
});

test("only the person's own turn opens a goal, one at a time", { skip: OTHER_DATABASE }, async (context) => {
  const { goals, goalOf } = await setup(context, async () => null);
  const row = { conversation_id: 1 };
  assert.match((await goals.operationsFor(row).create("A routine's goal")).error, /only be set up in reply to the person's own message/u);
  assert.equal(await goalOf(), undefined);
  const made = await goals.operationsFor(row, { human: true, timeZone: "Europe/Rome", language: "it" }).create("Plan the trip");
  assert.equal(made.status, "created");
  assert.deepEqual(made.goal, { objective: "Plan the trip", status: "active", rounds: 0, maxRounds: 24 });
  assert.match((await goals.operationsFor(row, { human: true }).create("Another one")).error, /already a goal here/u);
  const goal = await goalOf();
  assert.equal(goal.time_zone, "Europe/Rome");
  assert.equal(goal.language, "it");
  assert.deepEqual(await goals.operationsFor(row).get(), { goal: made.goal });
  assert.equal((await goals.operationsFor(row).update({ action: "edit", objective: "Plan the whole trip" })).status, "edited");
  assert.match((await goals.operationsFor(row).update({ action: "edit" })).error, /new objective/u);
  assert.match((await goals.operationsFor(row).update({ action: "explode" })).error, /Use edit, pause, complete or blocked/u);
  assert.equal((await goals.operationsFor(row).update({ action: "pause" })).status, "paused");
  assert.equal((await goalOf()).status, "paused");
  await goals.afterTurn(1);
  assert.equal((await goalOf()).round_at, null, "a paused goal gets no round");
  await goals.resume(1);
  assert.equal((await goalOf()).status, "active", "the person carrying on makes it active again");
  assert.match((await goals.operationsFor({ conversation_id: 2 }).update({ action: "complete" })).error, /no open goal/u);
});

test("a reply that ran out of steps carries on by itself", { skip: OTHER_DATABASE }, async (context) => {
  const { goals, goalOf, prompts } = await setup(context, async (tools) => tools.updateGoal.execute({ action: "complete" }));
  const opened = await goals.openFor({ conversation_id: 1 }, "Tidy up all my files", { timeZone: "UTC" });
  assert.equal(opened.status, "created");
  await goals.afterTurn(1);
  await goals.runDue();
  const goal = await goalOf();
  assert.equal(goal.objective, "Finish what the person asked: Tidy up all my files");
  assert.equal(goal.status, "complete", "its round finished the job");
  assert.match(prompts[0], /<goal_round>/u, "carried on in a round, not by the person");
});

test("a job stops at its cost limit and says so", { skip: OTHER_DATABASE }, async (context) => {
  const { ask, goalOf, recorded } = await setup(context, async (tools, prompt) => (prompt ? null : tools.createGoal.execute({ objective: "A big job." })), { limits: { costUsd: 0.5 }, spent: 0.75 });
  await ask();
  const goal = await goalOf();
  assert.equal(goal.status, "blocked");
  assert.equal(goal.rounds, 0, "no round after the limit");
  assert.match(goal.reason, /cost limit of \$0.5/u);
  assert.match(recorded.at(-1).detail, /cost limit \(\$0.5\)/u);
});

test("a reply running in the conversation goes first; the round waits, and an error pauses the goal", { skip: OTHER_DATABASE }, async (context) => {
  let fail = false;
  const { knex, runs, goals, goalOf, prompts } = await setup(context, async (tools, prompt) => {
    if (!prompt) return tools.createGoal.execute({ objective: "Wait your turn." });
    if (fail) throw new Error("the model is unavailable");
    return tools.updateGoal.execute({ action: "complete" });
  });
  await goals.operationsFor({ conversation_id: 1 }, { human: true }).create("Wait your turn.");
  assert.equal(await runs.claim(1), true, "the person's reply holds the conversation");
  await goals.afterTurn(1);
  await goals.runDue();
  const waiting = await goalOf();
  assert.equal(waiting.rounds, 0, "no round while the reply runs");
  assert.ok(new Date(waiting.round_at) > new Date(Date.now() - 1000), "tried again shortly");
  assert.ok(new Date(waiting.round_at) < new Date(Date.now() + 1000), "within the retry's time, not later");
  assert.equal(waiting.lease_until, null);
  await runs.release(1);
  // The round falls due again by the database's clock, as claimDue reads it.
  const due = () => knex("agent_goals").where({ conversation_id: 1 }).where("round_at", "<=", knex.fn.now()).first();
  for (let waited = 0; !(await due()) && waited < 5000; waited += 25) await new Promise((resolve) => setTimeout(resolve, 25));
  await goals.runDue();
  assert.equal((await goalOf()).status, "complete");
  assert.equal(prompts.length, 1);

  fail = true;
  await goals.operationsFor({ conversation_id: 3 }, { human: true }).create("Fails.");
  await goals.afterTurn(3);
  await goals.runDue();
  const failed = await goalOf(3);
  assert.equal(failed.status, "paused", "an error stops the rounds");
  assert.equal(failed.reason, "the model is unavailable");
  assert.equal(await runs.saved(3), undefined, "and frees the conversation");
});

// A round that cannot start (its goal row cannot be written) stops renewing its lease and frees the
// conversation, as a round that fails later does: the renewal used to start before it and run forever.
test("a round that cannot start frees the conversation and stops renewing its lease", { skip: OTHER_DATABASE }, async (context) => {
  const knex = await testDatabase(context);
  const agent = await agentOwner(knex);
  const runs = createRuns(agent);
  const handle = agent.resources.agentGoals;
  let failStart = true;
  const agentGoals = { ...handle, patch: (id, changes, options) => {
    if (failStart && Object.hasOwn(changes, "rounds")) {
      failStart = false;
      return Promise.reject(new Error("the goal could not be saved"));
    }
    return handle.patch(id, changes, options);
  } };
  const intervals = new Set();
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  globalThis.setInterval = (...args) => { const timer = realSetInterval(...args); intervals.add(timer); return timer; };
  globalThis.clearInterval = (timer) => { intervals.delete(timer); return realClearInterval(timer); };
  context.after(() => {
    for (const timer of intervals) realClearInterval(timer);
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  });
  const goals = createGoals({
    ...agent, resources: { ...agent.resources, agentGoals }, runs, limits: { ...GOAL_LIMITS, retryMs: 200 },
    find: async (goal) => ({ conversation_id: goal.conversation_id }),
    respond: async () => assert.fail("a round that could not start never replies"),
    claim: (row) => runs.claim(row.conversation_id),
    record: async () => {},
    notify: async () => {}
  });
  await goals.operationsFor({ conversation_id: 5 }, { human: true }).create("Start fails.");
  await goals.afterTurn(5);
  await goals.runDue();
  assert.equal(intervals.size, 0, "the lease renewal stopped");
  assert.equal(await runs.saved(5), undefined, "the conversation is free again");
  const goal = await knex("agent_goals").where({ conversation_id: 5 }).first();
  assert.equal(goal.status, "paused", "the rounds stopped");
  assert.equal(goal.reason, "the goal could not be saved");
});

test("a server that stops hands its goal round over at once: the round stops mid model call, is due again as the same round, and another server carries it on straight away", { skip: OTHER_DATABASE }, async (context) => {
  const knex = await testDatabase(context);
  const agent = await agentOwner(knex);
  // Notices as the servers share them: what one publishes reaches every listener at once.
  const listeners = new Set();
  const notices = {
    publish: async () => { for (const listener of [...listeners]) listener({}); },
    subscribe: (_channel, _key, listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  };
  let started = false;
  let stoppedBy = null;
  /** A server: its own goals and runs on the one database, whose rounds go as `round` says. */
  const server = (round) => {
    const runs = createRuns(agent);
    let goals = null;
    goals = createGoals({
      ...agent,
      runs,
      notices,
      limits: { ...GOAL_LIMITS, retryMs: 200 },
      find: async (goal) => ({ conversation_id: goal.conversation_id }),
      respond: (row, options) => round(goalTools(goals.operationsFor(row, { human: !options.goalTurn, ...options })), options),
      claim: (row) => runs.claim(row.conversation_id),
      record: async () => {},
      notify: async () => {}
    });
    return goals;
  };
  // This server's round talks for 22 s, unless something stops it first; the other's completes the goal.
  const stopping = server(async (_tools, options) => {
    started = true;
    stoppedBy = await new Promise((resolve) => {
      const late = setTimeout(() => resolve(null), 22_000);
      options.signal?.addEventListener("abort", () => {
        clearTimeout(late);
        resolve(options.signal.reason);
      }, { once: true });
    });
    if (stoppedBy) throw stoppedBy;
  });
  const other = server((tools) => tools.updateGoal.execute({ action: "complete" }));
  await stopping.operationsFor({ conversation_id: 7 }, { human: true }).create("Carry on elsewhere.");
  await stopping.afterTurn(7);
  for (let waited = 0; !started && waited < 5000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(started, "this server's round started");
  // The other server's loop looks once now (the round is this server's) and next in an hour.
  const loop = other.start();
  let took;
  try {
    const before = performance.now();
    await stopping.start().drain(20_000);
    took = performance.now() - before;
    for (let waited = 0; (await knex("agent_goals").where({ conversation_id: 7 }).first()).status !== "complete" && waited < 5000; waited += 25) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    // The other server stops before the test's database closes, as an app's loops drain before its database does:
    // the goal is complete before that server's last look ends, and the look's query reaching a closing pool waited on
    // the pool's 60-second acquire timer, which held the test file open.
    await loop.drain(5000);
  }
  assert.ok(took < 5000, `handed over without waiting for the drain's time (${Math.round(took)} ms)`);
  assert.ok(stoppedBy instanceof Error, `the stop ended its model call (${stoppedBy})`);
  const goal = await knex("agent_goals").where({ conversation_id: 7 }).first();
  assert.deepEqual([goal.status, goal.rounds], ["complete", 1], "carried on as the same round");
});

test("a goal loop asked to look while it scans looks again before it ends, so a round queued meanwhile isn't left to its next scan", { skip: OTHER_DATABASE }, async (context) => {
  const knex = await testDatabase(context);
  const agent = await agentOwner(knex);
  const runs = createRuns(agent);
  const handle = agent.resources.agentGoals;
  // The loop's first look finds nothing due and, before it ends, waits for the person's turn to queue the round.
  let looks = 0;
  let looked = null;
  const firstLook = new Promise((resolve) => { looked = resolve; });
  let queue = null;
  const queued = new Promise((resolve) => { queue = resolve; });
  const agentGoals = { ...handle, claim: async (query, options) => {
    looks += 1;
    const claimed = await handle.claim(query, options);
    if (looks === 1) {
      looked();
      await queued;
    }
    return claimed;
  } };
  let rounds = 0;
  let goals = null;
  goals = createGoals({
    ...agent, resources: { ...agent.resources, agentGoals }, runs, limits: { ...GOAL_LIMITS, retryMs: 200 },
    find: async (goal) => ({ conversation_id: goal.conversation_id }),
    respond: (row, options) => {
      rounds += 1;
      return goalTools(goals.operationsFor(row, { human: !options.goalTurn, ...options })).updateGoal.execute({ action: "complete" });
    },
    claim: (row) => runs.claim(row.conversation_id),
    record: async () => {},
    notify: async () => {}
  });
  await goals.operationsFor({ conversation_id: 8 }, { human: true }).create("Queued mid-scan.");
  const scan = goals.runDue();
  await firstLook;
  // The turn ends now, while the scan that found nothing is still under way: its round is queued and the loop told.
  await goals.afterTurn(8);
  queue();
  await scan;
  assert.equal(rounds, 1, "the scan looked again and ran the round queued meanwhile");
  assert.equal((await knex("agent_goals").where({ conversation_id: 8 }).first()).status, "complete");
});

test("goal work a test leaves running in the background ends before that test's database closes", { skip: OTHER_DATABASE }, async (context) => {
  // The round answers once the turn's test has ended, so it is still running as that test's teardown begins, and the
  // loop's last look (its second claim) ends the work the turn left.
  let looks = 0;
  let closedWhileRunning = null;
  let endTurn = null;
  const turnEnded = new Promise((resolve) => { endTurn = resolve; });
  await context.test("a turn that leaves its goal's round running", async (inner) => {
    const knex = await testDatabase(inner);
    // When the test's teardown closes its database, has the round's work ended?
    const { client } = knex;
    const destroy = client.destroy.bind(client);
    client.destroy = (...input) => {
      closedWhileRunning ??= looks < 2;
      return destroy(...input);
    };
    const agent = await agentOwner(knex);
    const runs = createRuns(agent);
    const handle = agent.resources.agentGoals;
    const agentGoals = { ...handle, claim: async (query, options) => {
      const claimed = await handle.claim(query, options);
      looks += 1;
      return claimed;
    } };
    let goals = null;
    goals = createGoals({
      ...agent, resources: { ...agent.resources, agentGoals }, runs, limits: { ...GOAL_LIMITS, retryMs: 200 },
      find: async (goal) => ({ conversation_id: goal.conversation_id }),
      respond: async (row, options) => {
        await turnEnded;
        return goalTools(goals.operationsFor(row, { human: !options.goalTurn, ...options })).updateGoal.execute({ action: "complete" });
      },
      claim: (row) => runs.claim(row.conversation_id),
      record: async () => {},
      notify: async () => {}
    });
    await goals.operationsFor({ conversation_id: 9 }, { human: true }).create("Finish after the turn.");
    // The turn ends here; its round goes on in the background.
    await goals.afterTurn(9);
    endTurn();
  });
  assert.equal(closedWhileRunning, false, "the test's database closed while the round its turn queued was still running");
  assert.equal(looks, 2, "the round ran, and the loop looked once more and found nothing due");
});

// Two servers on one database, as every JSKIT app runs: server A starts a goal's round and dies before its reply saves a
// step (nothing it does reaches the database any more: no lease renewal, no heartbeat, no finished round). Server B
// never takes a round whose lease is live; once A's lease has run out, B carries the goal on, once.
async function twoServers(context, { maxRounds = GOAL_LIMITS.maxRounds } = {}) {
  const knex = await testDatabase(context);
  const agent = await agentOwner(knex);
  let dead = false;
  // What server A writes or reads once it is dead fails, as the statements of a server that stopped never arrive.
  const STATEMENTS = ["aggregate", "claim", "create", "delete", "get", "patch", "patchWhere", "query", "queryAll", "scopedQuery", "withTransaction"];
  const mortal = (handle) => ({
    ...handle,
    ...Object.fromEntries(STATEMENTS.map((name) => [name, (...input) => (dead ? Promise.reject(new Error("server A is gone")) : handle[name](...input))]))
  });
  const resourcesOfA = { ...agent.resources, agentGoals: mortal(agent.resources.agentGoals), agentRuns: mortal(agent.resources.agentRuns) };
  let started = null;
  const roundStarted = new Promise((resolve) => (started = resolve));
  let die = null;
  const died = new Promise((resolve) => (die = resolve));
  const responded = { A: [], B: [] };
  const server = (name, resources, respond) => {
    const runs = createRuns({ ...agent, resources });
    let goals = null;
    goals = createGoals({
      ...agent,
      resources,
      runs,
      limits: { ...GOAL_LIMITS, retryMs: 200, maxRounds },
      find: async (goal) => ({ conversation_id: goal.conversation_id }),
      respond: (row, options) => {
        responded[name].push(options.prompt.match(/Round: \d+\/\d+/u)[0]);
        return respond(goalTools(goals.operationsFor(row, { human: !options.goalTurn, ...options })));
      },
      claim: (row) => runs.claim(row.conversation_id),
      record: async () => {},
      notify: async () => {}
    });
    return goals;
  };
  // A's reply runs until A dies, and its server's end leaves nothing behind.
  const serverA = server("A", resourcesOfA, async () => {
    started();
    await died;
  });
  const serverB = server("B", agent.resources, (tools) => tools.updateGoal.execute({ action: "complete" }));
  const goalOf = () => knex("agent_goals").where({ conversation_id: 1 }).first();
  /** Server A dies, and the time its lease and its run's heartbeat had left passes. */
  const killA = async () => {
    dead = true;
    die();
    await knex("agent_goals").where({ conversation_id: 1 }).update({ lease_until: knex.raw("now() - interval '1 second'") });
    await knex("agent_runs").where({ conversation_id: 1 }).update({ heartbeat_at: knex.raw("now() - interval '10 minutes'") });
  };
  return { knex, serverA, serverB, roundStarted, killA, goalOf, responded };
}

test("a goal whose round's server died before a step was saved is carried on by another server, once, and never while the round is live", { skip: OTHER_DATABASE }, async (context) => {
  const { knex, serverA, serverB, roundStarted, killA, goalOf, responded } = await twoServers(context);
  await serverA.operationsFor({ conversation_id: 1 }, { human: true }).create("Survive a server's death.");
  await serverA.afterTurn(1);
  await roundStarted;
  assert.deepEqual(responded.A, ["Round: 1/24"], "server A claimed the goal and started its round");
  const running = await goalOf();
  assert.equal(running.rounds, 1);
  assert.ok(running.lease_until > new Date(), "under A's live lease");
  assert.equal((await knex("agent_runs").where({ conversation_id: 1 }).first()).steps, null, "no step saved");

  await serverB.runDue();
  assert.deepEqual(responded.B, [], "a live round is never claimed by another server");

  await killA();
  await serverB.runDue();
  await serverB.runDue();
  assert.deepEqual(responded.B, ["Round: 2/24"], "once A's lease ran out, B ran the goal's next round, once");
  assert.deepEqual(responded.A, ["Round: 1/24"]);
  const goal = await goalOf();
  assert.deepEqual([goal.status, goal.rounds, goal.round_at, goal.lease_until], ["complete", 2, null, null]);
  assert.equal(await knex("agent_runs").where({ conversation_id: 1 }).first(), undefined, "and freed the conversation");
});

test("a goal whose server died in its last round stops at the round limit instead of running one more", { skip: OTHER_DATABASE }, async (context) => {
  const { serverA, serverB, roundStarted, killA, goalOf, responded } = await twoServers(context, { maxRounds: 1 });
  await serverA.operationsFor({ conversation_id: 1 }, { human: true }).create("Survive a server's death.");
  await serverA.afterTurn(1);
  await roundStarted;
  await killA();
  await serverB.runDue();
  assert.deepEqual(responded.B, [], "no round past the limit");
  const goal = await goalOf();
  assert.deepEqual([goal.status, goal.rounds, goal.round_at], ["blocked", 1, null]);
  assert.match(goal.reason, /limit of 1 rounds/u);
});
