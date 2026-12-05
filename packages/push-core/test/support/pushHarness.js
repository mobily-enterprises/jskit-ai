import { createRequire } from "node:module";
import { createPackageTestKnex, startTestFeatures } from "@jskit-ai/resource-runtime/test";
import { PushFeature } from "../../src/server/PushFeature.js";

const require = createRequire(import.meta.url);
const MIGRATIONS = [require("../../migrations/push_devices_initial.cjs"), require("../../migrations/push_settings_initial.cjs")];

/** A logger that keeps what it logs, for the APP_ENV checks. */
function recordingLogger() {
  const lines = [];
  const keep = (level) => (fields, message) => lines.push({ level, fields, message });
  return { lines, debug() {}, info: keep("info"), warn: keep("warn"), error: keep("error"), child() { return this; } };
}

/**
 * PushFeature over the package's own migrations, on SQLite in memory or the run's database (createPackageTestKnex),
 * with `users` 1 to `people` in place for the devices' foreign keys.
 * With `router`, the routes go to that router (the kernel's, for a test over HTTP) instead of a list of their names.
 * @param {import("node:test").TestContext} t
 * @param {{ env?: Record<string, string>, people?: number, router?: { register: Function } }} [options]
 */
async function startPush(t, { env = { APP_ENV: "test" }, people = 3, router = null } = {}) {
  const knex = await createPackageTestKnex(t, { environment: process.env });
  await knex.schema.createTable("users", (table) => {
    table.bigIncrements("id").unsigned().primary();
  });
  await insertPeople(knex, people);
  for (const migration of MIGRATIONS) await migration.up(knex);
  const logger = recordingLogger();
  const routes = [];
  const started = await startTestFeatures({
    knex,
    features: [PushFeature],
    requires: { push: "push.core", actions: "runtime.actions" },
    inputs: {
      "runtime.env": env,
      "runtime.http": { router: router ?? { register: (method, path) => routes.push(`${method} ${path}`) } },
      "runtime.logger": logger
    },
    logger
  });
  t.after(() => started.stop());
  return { knex, push: started.capabilities.push, actions: started.capabilities.actions, logger, routes };
}

/** Inserts users 1 to `count`, in chunks SQLite takes. */
async function insertPeople(knex, count) {
  const ids = Array.from({ length: count }, (_, index) => ({ id: index + 1 }));
  for (let start = 0; start < ids.length; start += 200) await knex("users").insert(ids.slice(start, start + 200));
}

/** The handle options of a signed-in person's request on a user route. */
function as(userId) {
  const id = String(userId);
  return { context: { actor: { id }, visibilityContext: { visibility: "user", scopeOwnerId: id, userId: id } } };
}

export { as, recordingLogger, startPush };
