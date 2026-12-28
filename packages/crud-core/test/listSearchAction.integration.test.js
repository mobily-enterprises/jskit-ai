import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServiceToolCatalog } from "@jskit-ai/assistant-core/server";
import { createPackageTestKnex, startTestFeatures } from "@jskit-ai/resource-runtime/test";
import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";
import { defineCrudContract } from "@jskit-ai/resource-crud-core/shared/crudContract";
import { createRouter } from "../../kernel/server/http/lib/router.js";
import { CrudContractsProvider } from "../src/server/crudContracts.js";
import { defineCrudFeature } from "../src/server/defineCrudFeature.js";

// A resource searched by searchSchema.q, as BeePollen's drum specs are: its generated list action takes `q` and `limit`
// at the top of its input (the contract an assistant reads). That it searches exactly as `filter[q]` does over HTTP, and
// honours its limit, is support/listSearchCases.js's; this file proves what an assistant and a refused input get.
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
  return { actions: started.capabilities.actions };
}

// Started and seeded once for the file: every test below only reads.
let shared;
const cleanups = [];
before(async () => {
  shared = await drumSpecsApp({ after: (cleanup) => cleanups.push(cleanup) });
});
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

const AUTOMATION = Object.freeze({ channel: "api", surface: "app" });

test("a list action input the resource can't take is refused as a 4xx naming the reason, never a bare 500", async () => {
  const { actions } = shared;
  const refused = await actions.execute({ actionId: "crud.drum_specs.list", input: { q: "double rib", colour: "red" }, context: AUTOMATION })
    .then(() => assert.fail("the list took colour"), (error) => error);
  assert.equal(refused.status, 400, refused.message);
  assert.equal(refused.code, "ACTION_VALIDATION_FAILED");
  assert.deepEqual(refused.details.fieldErrors, { colour: "Field not allowed" });
});

test("the assistant's catalogue runs crud.drum_specs.list with { q, limit } and answers the search, as BeePollen's home assistant called it", async () => {
  const { actions } = shared;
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
  const { status, code, message, changedNothing } = refused.error;
  assert.deepEqual({ status, code, message, changedNothing }, {
    status: 400,
    code: "ACTION_VALIDATION_FAILED",
    message: "Validation failed. colour: Field not allowed",
    changedNothing: true
  });
  assert.equal(refused.error.contract.actionId, "crud.drum_specs.list");
});
