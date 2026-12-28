import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import Fastify from "fastify";
import { startTestFeatures } from "@jskit-ai/resource-runtime/test";
import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";
import { defineCrudContract } from "@jskit-ai/resource-crud-core/shared/crudContract";
import { createRouter } from "../../../kernel/server/http/lib/router.js";
import { registerRoutes } from "../../../kernel/server/http/lib/routeRegistration.js";
import { registerApiErrorHandler } from "../../../kernel/server/http/errorHandling.js";
import { CrudContractsProvider } from "../../src/server/crudContracts.js";
import { defineCrudFeature } from "../../src/server/defineCrudFeature.js";

// A list searched by a `like` filter answers the same rows on every database, through the generated list action
// (`crud.<namespace>.list` with `{ q, limit }`) and its HTTP list (`filter[q]`). PostgreSQL's LIKE compares case
// by case, MySQL's and SQLite's do not under their default collations, so these tests first make the column compare
// case-sensitively on each (SQLite's case_sensitive_like, a utf8mb4_bin column on MySQL and MariaDB; PostgreSQL
// already does), as an application's PostgreSQL database does.
const drumSpecs = defineTableResource({
  name: "drumSpecs",
  tableName: "drum_specs",
  ownership: "public",
  schema: { name: { type: "string", required: true, max: 255 } }
});
const SEARCH_SCHEMA = Object.freeze({ q: { type: "string", oneOf: ["name"], filterOperator: "like", splitBy: " ", matchAll: true } });
const NAMES = Object.freeze(["Double rib 200L", "Single rib 200L", "Double rib 50L", "DOUBLE RIB 30L", "Open head", "50% off drum", "500 off drum"]);
const AUTOMATION = Object.freeze({ channel: "api", surface: "app" });

/**
 * Makes `drum_specs.name` compare case-sensitively, as PostgreSQL's LIKE does, then proves it: a plain LIKE finds no
 * row for a lowercase prefix of "Double rib". SQLite's pragma holds for its connection, and an in-memory database's
 * Knex has one (its tables live on it), so every statement the test makes sees it.
 * @param {import("knex").Knex} knex
 */
async function compareCaseSensitively(knex) {
  const client = knex.client.config.client;
  if (client === "better-sqlite3") {
    assert.equal(knex.client.pool.max, 1, "SQLite in memory runs on one connection, which the pragma holds for");
    await knex.raw("PRAGMA case_sensitive_like = ON");
  } else if (client === "mysql2") {
    await knex.raw("ALTER TABLE ?? MODIFY ?? VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL", ["drum_specs", "name"]);
  }
  const [{ count }] = await knex("drum_specs").whereRaw("?? like ?", ["name", "double rib%"]).count({ count: "*" });
  assert.equal(Number(count), 0, `on ${client} a plain LIKE now tells "double rib" from "Double rib", as PostgreSQL's does`);
}

async function drumSpecsApp(t, knex) {
  const router = createRouter();
  const started = await startTestFeatures({
    knex,
    features: [
      CrudContractsProvider,
      defineCrudFeature({
        crud: defineCrudContract(drumSpecs, { namespace: "drum_specs", apiAccess: "public", operations: ["list", "view"], fields: { name: { output: "required" } } }),
        operations: ["list"],
        surface: "app",
        owns: [{ resource: drumSpecs, searchSchema: SEARCH_SCHEMA }]
      })
    ],
    requires: { actions: "runtime.actions", drumSpecs: "crud.drum_specs" },
    inputs: { "runtime.http": { router } },
    createTables: true
  });
  t.after(started.stop);
  const context = started.resources.declareSystemScope("test.drum_specs", "The test seeds the drum specs.")("seed them");
  for (const name of NAMES) {
    await started.capabilities.drumSpecs.repository.create({ name }, { context, returning: "none" });
  }
  await compareCaseSensitively(knex);
  const app = Fastify();
  t.after(() => app.close());
  registerApiErrorHandler(app);
  registerRoutes(app, { routes: router.list(), actions: started.capabilities.actions });
  return {
    async overHttp(q) {
      const response = await app.inject({ method: "GET", url: `/api/drum-specs?filter%5Bq%5D=${encodeURIComponent(q)}` });
      assert.equal(response.statusCode, 200, response.body);
      return response.json().data.map((record) => record.attributes.name).sort();
    },
    async throughAction(q, limit = 50) {
      const result = await started.capabilities.actions.execute({ actionId: "crud.drum_specs.list", input: { q, limit }, context: AUTOMATION });
      return result.value.data.map((record) => record.attributes.name).sort();
    }
  };
}

/**
 * The list search cases, on the Knex `openKnex(t)` answers: the app is started and seeded once, and every case only
 * reads it.
 * @param {(t: { after(cleanup: () => unknown): unknown }) => Promise<import("knex").Knex>} openKnex
 * @param {{ skip?: string | false }} [options]
 */
function listSearchCases(openKnex, { skip = false } = {}) {
  describe("a like search on a case-sensitive column", { skip }, () => {
    let app;
    const cleanups = [];
    before(async () => {
      const context = { after: (cleanup) => cleanups.push(cleanup) };
      app = await drumSpecsApp(context, await openKnex(context));
    });
    after(async () => {
      for (const cleanup of cleanups.reverse()) await cleanup();
    });

    test("finds its rows whatever their case, the same through crud.<ns>.list and filter[q], and the action honours its limit", async () => {
      const searches = [
        ["double rib", ["DOUBLE RIB 30L", "Double rib 200L", "Double rib 50L"]],
        ["DOUBLE RIB", ["DOUBLE RIB 30L", "Double rib 200L", "Double rib 50L"]],
        ["rib 200l", ["Double rib 200L", "Single rib 200L"]],
        ["OPEN", ["Open head"]],
        ["no such drum", []]
      ];
      for (const [q, expected] of searches) {
        assert.deepEqual(await app.overHttp(q), expected, `filter[q]=${q}`);
        assert.deepEqual(await app.throughAction(q), expected, `crud.drum_specs.list { q: ${q} }`);
      }
      const [one, ...more] = await app.throughAction("double rib", 1);
      assert.deepEqual(more, [], "crud.drum_specs.list { q, limit: 1 } answers one row");
      assert.ok(searches[0][1].includes(one), `${one} is one of the rows the search finds`);
    });

    test("matches % and _ as written, whatever the case", async () => {
      for (const q of ["50%", "50% OFF"]) {
        assert.deepEqual(await app.overHttp(q), ["50% off drum"], `filter[q]=${q}`);
        assert.deepEqual(await app.throughAction(q), ["50% off drum"], `crud.drum_specs.list { q: ${q} }`);
      }
      assert.deepEqual(await app.overHttp("rib_"), [], "an underscore is no wildcard");
      assert.deepEqual(await app.throughAction("rib_"), []);
    });
  });
}

export { listSearchCases };
