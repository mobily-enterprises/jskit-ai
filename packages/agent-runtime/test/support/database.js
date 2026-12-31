import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPackageTestKnex, skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";
import { createTestResourceRuntime } from "@jskit-ai/resource-runtime/test";
import { agentResources } from "../../src/server/index.js";

// A disposable PostgreSQL schema with only this package's tables, in the test database TEST_DB_NAME
// (with the usual DB_HOST, DB_PORT, DB_USER and DB_PASSWORD). A data test never skips: a run whose
// DB_CLIENT names another database, such as CI's MariaDB run, leaves the PostgreSQL tests to the
// PostgreSQL run (`{ skip: OTHER_DATABASE }`, skipUnlessDialect's); any other run without TEST_DB_NAME
// fails them. Only the PostgreSQL test files import this module.
export const OTHER_DATABASE = skipUnlessDialect("pg", process.env);

// The goal work each test database's tests left running in the background (createGoals' `background`).
const backgroundWork = new WeakMap();

// The test's schema is createPackageTestKnex's, whose session is in UTC as an application's connection is.
export async function testDatabase(context) {
  const running = new Set();
  // A round a test's turn left running ends on its database first (after hooks run in the order they are added): a
  // query that reaches the pool while it closes waits on the pool's 60-second acquire timer, which held the test file
  // open.
  context.after(async () => {
    while (running.size) await Promise.allSettled([...running]);
  });
  const knex = await createPackageTestKnex(context, { environment: { ...process.env, DB_CLIENT: "pg" } });
  await knex.migrate.latest({ directory: path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations"), extension: "cjs", schemaName: knex.client.config.searchPath[0], loadExtensions: [".cjs"] });
  backgroundWork.set(knex, running);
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
