import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { createServiceToolCatalog } from "@jskit-ai/assistant-core/server";
import { createPackageTestKnex, startTestFeatures } from "@jskit-ai/resource-runtime/test";
import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";
import { defineCrudContract } from "@jskit-ai/resource-crud-core/shared/crudContract";
import { createRouter } from "../../kernel/server/http/lib/router.js";
import { registerRoutes } from "../../kernel/server/http/lib/routeRegistration.js";
import { registerApiErrorHandler } from "../../kernel/server/http/errorHandling.js";
import { CrudContractsProvider } from "../src/server/crudContracts.js";
import { defineCrudFeature } from "../src/server/defineCrudFeature.js";

// A resource searched by searchSchema.q, as BeePollen's drum specs are: its generated list action takes `q` and `limit`
// at the top of its input (the contract an assistant reads), and must search exactly as `filter[q]` does over HTTP.
// Its table resource is named otherwise than its contract's namespace (drumSpecs, drum_specs), as an app's often is.
const drumSpecs = defineTableResource({
  name: "drumSpecs",
  tableName: "drum_specs",
  ownership: "public",
  schema: { name: { type: "string", required: true } }
});
const SEARCH_SCHEMA = Object.freeze({ q: { type: "string", oneOf: ["name"], filterOperator: "like", splitBy: " ", matchAll: true } });

async function drumSpecsApp(t) {
  const knex = await createPackageTestKnex(t, { environment: process.env });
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
  for (const name of ["Double rib 200L", "Single rib 200L", "Double rib 50L", "Open head"]) {
    await started.capabilities.drumSpecs.repository.create({ name }, { context, returning: "none" });
  }
  const app = Fastify();
  t.after(() => app.close());
  registerApiErrorHandler(app);
  registerRoutes(app, { routes: router.list(), actions: started.capabilities.actions });
  const names = (document) => document.data.map((record) => record.attributes.name).sort();
  return {
    actions: started.capabilities.actions,
    names,
    http: async (query) => app.inject({ method: "GET", url: `/api/drum-specs?${query}` })
  };
}

const AUTOMATION = Object.freeze({ channel: "api", surface: "app" });

test("the generated list action searches with a top-level q and limit exactly as filter[q] does over HTTP", async (t) => {
  const { actions, names, http } = await drumSpecsApp(t);
  const overHttp = await http("filter%5Bq%5D=double%20rib");
  assert.equal(overHttp.statusCode, 200, overHttp.body);
  assert.deepEqual(names(overHttp.json()), ["Double rib 200L", "Double rib 50L"]);

  const result = await actions.execute({ actionId: "crud.drum_specs.list", input: { q: "double rib", limit: 50 }, context: AUTOMATION });
  assert.deepEqual(names(result.value), ["Double rib 200L", "Double rib 50L"], "the action searches as filter[q] does");
  const one = await actions.execute({ actionId: "crud.drum_specs.list", input: { q: "double rib", limit: 1 }, context: AUTOMATION });
  assert.equal(one.value.data.length, 1, "and honours its limit");
});

test("a list action input the resource can't take is refused as a 4xx naming the reason, never a bare 500", async (t) => {
  const { actions } = await drumSpecsApp(t);
  const refused = await actions.execute({ actionId: "crud.drum_specs.list", input: { q: "double rib", colour: "red" }, context: AUTOMATION })
    .then(() => null, (error) => error);
  assert.ok(refused, "it is refused");
  const status = Number(refused.status ?? refused.statusCode);
  assert.ok(status >= 400 && status < 500, `a 4xx, not ${status}: ${refused.message}`);
  assert.match(String(refused.message), /\S/u);
});

test("the assistant's catalogue runs crud.drum_specs.list with { q, limit } and answers the search, as BeePollen's home assistant called it", async (t) => {
  const { actions } = await drumSpecsApp(t);
  const catalog = createServiceToolCatalog(actions, { maxDirectTools: 0 });
  const context = Object.freeze({ actor: Object.freeze({ id: "user-7" }), permissions: Object.freeze([]), surface: "app" });
  const toolSet = catalog.resolveToolSet(context);
  // As an assistant does: it reads the action's exact contract, then runs it.
  const contract = await catalog.executeToolCall({
    toolName: "assistant_action_contract",
    argumentsText: JSON.stringify({ actionId: "crud.drum_specs.list", version: 1 }),
    context,
    toolSet
  });
  assert.equal(contract.ok, true, JSON.stringify(contract.error));
  assert.ok(contract.result.inputSchema.properties.q, "the contract offers q at the top of the input");
  const call = (input) => catalog.executeToolCall({
    toolName: "assistant_action_execute",
    argumentsText: JSON.stringify({ actionId: "crud.drum_specs.list", version: 1, input }),
    context,
    toolSet
  });
  const found = await call({ q: "double rib", limit: 50 });
  assert.equal(found.ok, true, JSON.stringify(found.error));
  assert.deepEqual(found.result.result.items.map(({ name }) => name).sort(), ["Double rib 200L", "Double rib 50L"]);

  // An input the action refuses reaches the model as a 4xx with its reason, never "Tool call failed." with a 500.
  const refused = await call({ q: "double rib", colour: "red" });
  assert.equal(refused.ok, false);
  assert.ok(refused.error.status >= 400 && refused.error.status < 500, JSON.stringify(refused.error));
  assert.notEqual(refused.error.code, "assistant_tool_failed", JSON.stringify(refused.error));
});
