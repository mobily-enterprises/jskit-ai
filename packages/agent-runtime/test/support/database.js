import path from "node:path";
import { fileURLToPath } from "node:url";
import knexLib from "knex";
import { requireTestDatabase } from "@jskit-ai/database-runtime/server/testDatabases";
import { createTestResourceRuntime } from "@jskit-ai/resource-runtime/test";
import { agentResources } from "../../src/server/index.js";

// A disposable PostgreSQL schema with only this package's tables, in the test database TEST_DB_NAME
// (with the usual DB_HOST, DB_PORT, DB_USER and DB_PASSWORD). A data test never skips: a run whose
// DB_CLIENT names another database, such as CI's MariaDB run, leaves the PostgreSQL tests to the
// PostgreSQL run (`{ skip: OTHER_DATABASE }`); any other run without TEST_DB_NAME fails them, as
// testDatabase() calls requireTestDatabase().
export const OTHER_DATABASE = process.env.DB_CLIENT && process.env.DB_CLIENT !== "pg"
  ? `a PostgreSQL test, on a ${process.env.DB_CLIENT} run`
  : false;

// The goal work each test database's tests left running in the background (createGoals' `background`).
const backgroundWork = new WeakMap();

export async function testDatabase(context) {
  requireTestDatabase(process.env);
  const schema = `agent_test_${process.pid}_${Date.now()}`;
  const connection = { host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 5432, user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.TEST_DB_NAME };
  const admin = knexLib({ client: "pg", connection });
  await admin.raw(`create schema "${schema}"`);
  const knex = knexLib({ client: "pg", connection, searchPath: [schema] });
  await knex.migrate.latest({ directory: path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations"), extension: "cjs", schemaName: schema, loadExtensions: [".cjs"] });
  const running = new Set();
  backgroundWork.set(knex, running);
  context.after(async () => {
    // A round a test's turn left running ends on its database first: a query that reaches the pool while it
    // closes waits on the pool's 60-second acquire timer, which held the test file open.
    while (running.size) await Promise.allSettled([...running]);
    await knex.destroy();
    await admin.raw(`drop schema "${schema}" cascade`);
    await admin.destroy();
  });
  return knex;
}

// What the stores take from the feature that owns the agent's tables, on the test's schema: its
// handles, its system context factory, and the `background` createGoals keeps its rounds going with,
// which the test database's teardown waits for. `columns` adds the app's own columns, as
// agentResources takes them; add them to the table before.
export async function agentOwner(knex, { columns } = {}) {
  const runtime = await createTestResourceRuntime({ knex });
  const resources = await runtime.own("agent.test", Object.values(agentResources({ columns })));
  const systemContext = runtime.declareSystemScope("agent.test", "the agent's stores, under test");
  const running = backgroundWork.get(knex);
  const background = (work) => {
    const settled = Promise.resolve(work).catch(() => {}).finally(() => running.delete(settled));
    running.add(settled);
    return work;
  };
  return { resources, systemContext, background };
}

// The app's own column the tests add to a table.
export const BOT_COLUMN = Object.freeze({ bot_id: Object.freeze({ type: "id", nullable: true }) });
