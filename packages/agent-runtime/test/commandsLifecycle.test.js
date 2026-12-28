import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { COMMAND_LIMITS, createCommands, localExecutor } from "../src/server/index.js";

// What createCommands does on this server itself, apart from the table: stopping its live commands on shutdown, and a
// cut output that the shared storage could not keep. The commands table is a stand-in for the agentCommands handle
// (create, patch and query, as the owner's handle answers them); commands.postgres.test.js runs the table itself.
function commandsTable() {
  const rows = new Map();
  let next = 1;
  const copy = (row) => ({ ...row });
  return {
    withTransaction: (options, work) => work(options),
    raw: () => new Date().toISOString(),
    async create(attributes) {
      const now = new Date().toISOString();
      const row = { id: next++, why: "", output: null, exit_code: null, truncated: false, heartbeat_at: now, started_at: now, ended_at: null, ...attributes };
      rows.set(row.id, row);
      return copy(row);
    },
    async patch(id, changes, { onlyIf } = {}) {
      const row = rows.get(Number(id));
      if (!row || (onlyIf && Object.entries(onlyIf).some(([column, value]) => row[column] !== value))) return null;
      Object.assign(row, changes);
      return copy(row);
    },
    async query({ filters, sort = [] }) {
      const records = [...rows.values()].filter((row) =>
        String(row.conversation_id) === String(filters.conversation_id) &&
        (filters.id === undefined || row.id === Number(filters.id)) &&
        (filters.truncated === undefined || row.truncated === filters.truncated));
      if (sort.includes("-id")) records.reverse();
      return { records: records.map(copy) };
    }
  };
}

async function setUp(context, { storage, limits }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-commands-"));
  const outputDir = await mkdtemp(path.join(os.tmpdir(), "agent-outputs-"));
  context.after(() => Promise.all([root, outputDir].map((dir) => rm(dir, { recursive: true, force: true }))));
  const ends = new Map();
  const endOf = (run) => {
    if (!ends.has(run)) ends.set(run, Promise.withResolvers());
    return ends.get(run).promise;
  };
  const commands = createCommands({
    resources: { agentCommands: commandsTable() },
    systemContext: () => ({}),
    executor: localExecutor(),
    storage,
    outputDir,
    limits: { ...COMMAND_LIMITS, ...limits },
    onEnd: (row) => {
      endOf(String(row.id));
      ends.get(String(row.id)).resolve(row);
    }
  });
  return { root, outputDir, commands, endOf };
}

// Only a hang reaches it: a command killed by stop() ends in milliseconds.
function withinCap(promise, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not happen within 10 s`)), 10_000);
    })
  ]).finally(() => clearTimeout(timer));
}

test("stop() ends the commands still running on this server, and their rows say they ended", async (context) => {
  const storage = { getItemRaw: async () => null, setItemRaw: async () => {} };
  const { root, commands, endOf } = await setUp(context, { storage, limits: { foregroundSeconds: 0.2 } });
  const started = await commands.run({ conversationId: 1, cwd: root, why: "Waiting", script: "sleep 30; echo never" });
  assert.equal(started.status, "running");
  assert.equal((await commands.check(1, started.run)).status, "running");

  await commands.stop();
  const ended = await withinCap(endOf(started.run), "the stopped command's end");
  assert.equal(ended.status, "failed");
  const checked = await commands.check(1, started.run);
  assert.equal(checked.status, "failed");
  assert.equal(checked.output, "");
  assert.equal(checked.exitCode, undefined, "a killed command has no exit code");
});

test("a cut output storage could not keep says so, and asking for it whole once this server's copy is gone says it wasn't kept", async (context) => {
  const storage = {
    getItemRaw: async () => null,
    setItemRaw: async () => {
      throw new Error("the bucket is unreachable");
    }
  };
  const { root, outputDir, commands } = await setUp(context, { storage, limits: { outputHead: 100, outputTail: 100 } });
  const counted = await commands.run({ conversationId: 1, cwd: root, why: "Counting", script: "seq 1 2000" });
  assert.equal(counted.status, "done");
  assert.equal(counted.truncated, true);
  assert.ok(
    counted.output.endsWith("\n(Its whole output couldn't be kept for the other servers: the bucket is unreachable)"),
    `the result says storage could not keep it: ${counted.output.slice(-120)}`
  );
  // This server still has its own copy.
  assert.equal((await commands.wholeOutput(1, counted.run)).lines, 2001);

  await rm(path.join(outputDir, "1"), { recursive: true, force: true });
  assert.deepEqual(await commands.wholeOutput(1, counted.run), { error: "Its whole output wasn't kept." });
});
