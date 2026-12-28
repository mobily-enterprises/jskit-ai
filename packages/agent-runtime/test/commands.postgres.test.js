import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { COMMAND_LIMITS, commandTools, createCommands, gvisorExecutor, localExecutor } from "../src/server/index.js";
import { OTHER_DATABASE, agentOwner, testDatabase } from "./support/database.js";

// The app's runtime.storage as every server shares it (S3, or a folder every server mounts): the
// raw reads and writes unstorage gives, on one map.
function sharedStorage() {
  const files = new Map();
  return {
    files,
    getItemRaw: async (key) => files.get(key) ?? null,
    setItemRaw: async (key, value) => {
      files.set(key, value);
    }
  };
}

const gvisor = gvisorExecutor();
// No CI run installs runsc, so the gVisor sandbox (no network, hidden folders, the server's environment kept out) is
// unverified: it runs only on a machine with runsc, and nowhere in CI. The reason says so wherever it skips.
const executors = [["local", localExecutor(), false], ["gVisor", gvisor, gvisor.available() ? false : "gVisor's runsc isn't installed (AGENT_RUNSC); no CI run installs it, so the gVisor sandbox is unverified"]];

for (const [name, executor, unavailable] of executors) {
  // Its own timeout, about twice its longest (jskit test gives a test 10 s): 12.6 s in three green Verify runs (9 Dec 2026),
  // measured before its waits were cut by about 6 s; to be set again from CI's PostgreSQL job's next measured time.
  test(`commands run in the workspace (${name}): output cut and read whole, background, the server's environment kept out`, { skip: OTHER_DATABASE || unavailable, timeout: 30_000 }, async (context) => {
    const knex = await testDatabase(context);
    const agent = await agentOwner(knex);
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-commands-"));
    const outputDir = await mkdtemp(path.join(os.tmpdir(), "agent-outputs-"));
    context.after(() => Promise.all([root, outputDir].map((dir) => rm(dir, { recursive: true, force: true }))));
    // Each command's end, as onEnd hears it.
    const ends = new Map();
    const endOf = (run) => {
      if (!ends.has(run)) ends.set(run, Promise.withResolvers());
      return ends.get(run).promise;
    };
    const onEnd = (row) => {
      endOf(String(row.id));
      ends.get(String(row.id)).resolve(row);
    };
    // A cap that only a hang reaches.
    const ending = (run) => {
      let timer;
      return Promise.race([endOf(run), new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`command ${run} did not end within 10 s`)), 10_000);
      })]).finally(() => clearTimeout(timer));
    };
    const commands = createCommands({ ...agent, executor, storage: sharedStorage(), outputDir, onEnd, limits: { ...COMMAND_LIMITS, foregroundSeconds: 1.5, outputHead: 100, outputTail: 100 } });
    const tools = commandTools({ commands, conversationId: 1, root });

    const previousSecret = process.env.AGENT_TEST_SECRET;
    context.after(() => {
      if (previousSecret === undefined) delete process.env.AGENT_TEST_SECRET;
      else process.env.AGENT_TEST_SECRET = previousSecret;
    });
    process.env.AGENT_TEST_SECRET = "hidden";
    const made = await tools.runCommand.execute({ why: "Making a file", script: "echo made > made.txt; echo \"secret=${AGENT_TEST_SECRET:-none}\"; pwd" });
    assert.equal(made.status, "done");
    assert.equal(made.exitCode, 0);
    assert.match(made.output, /secret=none/u, "no server variable reaches a command");
    assert.match(made.output, new RegExp(root.replace(/[/.]/gu, "\\$&"), "u"), "it runs in the workspace, at the same path");
    assert.equal(await readFile(path.join(root, "made.txt"), "utf8"), "made\n");

    const long = await tools.runCommand.execute({ why: "Counting", script: "seq 1 2000" });
    assert.equal(long.truncated, true);
    assert.match(long.output, /characters cut/u);
    const whole = await tools.readCommandOutput.execute({ run: long.run });
    assert.equal(whole.lines, 2001);
    assert.match(whole.output, /^1\n2\n/u);
    assert.match(whole.output, /\n2000(\n|$)/u);
    const fromFile = await tools.runCommand.execute({ why: "Reading the log", script: `tail -1 ${outputDir}/1/${long.run}.log` });
    assert.match(fromFile.output, /^2000/u, "the next command can read the whole output too");

    const failing = await tools.runCommand.execute({ why: "Failing", script: "echo oops >&2; exit 3" });
    assert.equal(failing.status, "failed");
    assert.equal(failing.exitCode, 3);
    assert.match(failing.output, /oops/u);

    const slow = await tools.runCommand.execute({ why: "Waiting", script: "sleep 3; echo finally" });
    assert.equal(slow.status, "running", "past the foreground time it carries on in the background");
    assert.equal((await tools.checkCommand.execute({ run: slow.run })).status, "running");
    await ending(slow.run);
    const checked = await tools.checkCommand.execute({ run: slow.run });
    assert.equal(checked.status, "done");
    assert.match(checked.output, /finally/u);

    // The tool takes at least 5 seconds; the command itself takes any limit, which is what times out here.
    const timed = await commands.run({ conversationId: 1, cwd: root, why: "Too slow", script: "sleep 30", seconds: 2 });
    assert.equal(timed.status, "running", "it is still going past the foreground time");
    await ending(timed.run);
    assert.equal((await tools.checkCommand.execute({ run: timed.run })).status, "timed_out");

    assert.match((await commandTools({ commands, conversationId: 2, root }).checkCommand.execute({ run: made.run })).error, /no such command/u, "another conversation's commands can't be seen");
  });
}

test("a running command whose server stopped is reported stopped", { skip: OTHER_DATABASE }, async (context) => {
  const knex = await testDatabase(context);
  const commands = createCommands({ ...(await agentOwner(knex)), executor: localExecutor(), storage: sharedStorage() });
  const [row] = await knex("agent_commands").insert({ conversation_id: 1, script: "sleep 100", status: "running", server: "gone:1", heartbeat_at: knex.raw("now() - interval '5 minutes'") }).returning("id");
  const checked = await commands.check(1, String(row.id));
  assert.equal(checked.status, "stopped");
  assert.match(checked.output, /server running it stopped/u);
});

test("a command run through one server is followed, and its whole output read, through another", { skip: OTHER_DATABASE }, async (context) => {
  const knex = await testDatabase(context);
  const agent = await agentOwner(knex);
  const storage = sharedStorage();
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-commands-"));
  // Both servers are set up alike (the same outputDir), but each has its own disk: what A wrote to
  // its copy is gone before B is asked.
  const outputDir = path.join(await mkdtemp(path.join(os.tmpdir(), "agent-outputs-")), "agent-runs");
  context.after(() => Promise.all([root, path.dirname(outputDir)].map((dir) => rm(dir, { recursive: true, force: true }))));
  const limits = { ...COMMAND_LIMITS, outputHead: 100, outputTail: 100 };
  const serverA = commandTools({ commands: createCommands({ ...agent, executor: localExecutor(), storage, outputDir, limits, server: "a:1" }), conversationId: 1, root });
  const serverB = commandTools({ commands: createCommands({ ...agent, executor: localExecutor(), storage, outputDir, limits, server: "b:1" }), conversationId: 1, root });

  const long = await serverA.runCommand.execute({ why: "Counting", script: "seq 1 2000; exit 4" });
  assert.equal(long.truncated, true);
  const logPath = path.join(outputDir, "1", `${long.run}.log`);
  assert.ok(long.wholeOutput.includes(logPath), "the model is told where the whole output is");
  await rm(outputDir, { recursive: true, force: true });

  const checked = await serverB.checkCommand.execute({ run: long.run });
  assert.deepEqual([checked.status, checked.exitCode, checked.truncated], ["failed", 4, true], "B sees its status and exit code");
  const whole = await serverB.readCommandOutput.execute({ run: long.run });
  assert.equal(whole.error, undefined, `B reads the whole output: ${whole.error}`);
  assert.equal(whole.lines, 2001);
  assert.match(whole.output, /^1\n2\n/u);
  assert.match(whole.output, /\n2000(\n|$)/u);

  await rm(outputDir, { recursive: true, force: true });
  const fromFile = await serverB.runCommand.execute({ why: "Reading the log", script: `tail -1 ${logPath}` });
  assert.equal(fromFile.status, "done", `a later command on B reads the path the model was given: ${fromFile.output}`);
  assert.match(fromFile.output, /^2000/u);
});

test("a cut output older than the newest recentOutputs commands is still brought to another server", { skip: OTHER_DATABASE }, async (context) => {
  const knex = await testDatabase(context);
  const agent = await agentOwner(knex);
  const storage = sharedStorage();
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-commands-"));
  const outputDir = path.join(await mkdtemp(path.join(os.tmpdir(), "agent-outputs-")), "agent-runs");
  context.after(() => Promise.all([root, path.dirname(outputDir)].map((dir) => rm(dir, { recursive: true, force: true }))));
  const limits = { ...COMMAND_LIMITS, outputHead: 100, outputTail: 100 };
  const serverA = commandTools({ commands: createCommands({ ...agent, executor: localExecutor(), storage, outputDir, limits, server: "a:1" }), conversationId: 1, root });
  const serverB = commandTools({ commands: createCommands({ ...agent, executor: localExecutor(), storage, outputDir, limits, server: "b:1" }), conversationId: 1, root });

  const long = await serverA.runCommand.execute({ why: "Counting", script: "seq 1 2000" });
  assert.equal(long.truncated, true);
  const logPath = path.join(outputDir, "1", `${long.run}.log`);
  await rm(outputDir, { recursive: true, force: true });
  // Then many short commands, more than recentOutputs, none of them cut.
  await knex("agent_commands").insert(Array.from({ length: limits.recentOutputs + 10 }, () => ({ conversation_id: 1, script: "true", status: "done", exit_code: 0, output: "", server: "a:1", ended_at: knex.fn.now() })));

  const fromFile = await serverB.runCommand.execute({ why: "Reading the log", script: `tail -1 ${logPath}` });
  assert.equal(fromFile.status, "done", `a later command on B reads the path the model was given: ${fromFile.output}`);
  assert.match(fromFile.output, /^2000/u);
});

test("check_command on a running command says what its description promises: the output shows once it ends", { skip: OTHER_DATABASE }, async (context) => {
  const knex = await testDatabase(context);
  const commands = createCommands({ ...(await agentOwner(knex)), executor: localExecutor(), storage: sharedStorage() });
  const tools = commandTools({ commands, conversationId: 1, root: os.tmpdir() });
  assert.doesNotMatch(tools.checkCommand.description, /so far/u);
  assert.match(tools.checkCommand.description, /once it ends/u);
  const [row] = await knex("agent_commands").insert({ conversation_id: 1, script: "sleep 100", status: "running", server: "elsewhere:1" }).returning("id");
  const checked = await tools.checkCommand.execute({ run: String(row.id) });
  assert.equal(checked.status, "running");
  assert.match(checked.note, /once it ends/u);
  const read = await tools.readCommandOutput.execute({ run: String(row.id) });
  assert.doesNotMatch(read.error, /so far/u);
  assert.match(read.error, /once it ends/u);
});

test("a command whose sandbox fails to start ends failed, with the error in its output", { skip: OTHER_DATABASE }, async (context) => {
  const knex = await testDatabase(context);
  const outputDir = await mkdtemp(path.join(os.tmpdir(), "agent-outputs-"));
  context.after(() => rm(outputDir, { recursive: true, force: true }));
  const ended = [];
  const executor = { available: () => true, spawn: async () => { throw new Error("runsc went missing"); } };
  const commands = createCommands({ ...(await agentOwner(knex)), executor, storage: sharedStorage(), outputDir, onEnd: (row) => ended.push(row.id) });
  const result = await commands.run({ conversationId: 1, cwd: os.tmpdir(), why: "Trying", script: "true" });
  assert.equal(result.status, "failed");
  assert.match(result.output, /runsc went missing/u);
  const [row] = await knex("agent_commands").where({ conversation_id: 1 });
  assert.equal(row.status, "failed");
  assert.match(row.output, /runsc went missing/u);
  assert.ok(row.ended_at, "it ended");
  assert.deepEqual(ended.map(String), [String(row.id)], "onEnd hears it");
});
