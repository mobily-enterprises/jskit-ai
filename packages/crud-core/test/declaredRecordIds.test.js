import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import knexLib from "knex";
import { createServiceToolCatalog } from "@jskit-ai/assistant-core/server";
import { normalizeRecordId } from "@jskit-ai/kernel/shared/support/normalize";
import { validateSchemaPayload } from "@jskit-ai/kernel/shared/validators";
import { startTestFeatures } from "@jskit-ai/resource-runtime/test";
import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";
import { defineCrudContract } from "@jskit-ai/resource-crud-core/shared/crudContract";
import { createRouter } from "../../kernel/server/http/lib/router.js";
import { registerRoutes } from "../../kernel/server/http/lib/routeRegistration.js";
import { registerApiErrorHandler } from "../../kernel/server/http/errorHandling.js";
import { CrudContractsProvider } from "../src/server/crudContracts.js";
import { defineCrudFeature } from "../src/server/defineCrudFeature.js";

// A legacy table with one legitimate row 0, as an application's checklist types have: its owner keeps id "0" with its
// own normalizeId, and its CRUD contract's recordId says its ids are 0 or a positive integer.
const ZERO_OR_POSITIVE = "^(0|[1-9][0-9]*)$";
const checklistTypes = defineTableResource({
  name: "checklistTypes",
  tableName: "checklistTypes",
  ownership: "public",
  schema: { name: { type: "string", required: true } }
});
const checklistTemplates = defineTableResource({
  name: "checklistTemplates",
  tableName: "checklistTemplates",
  ownership: "public",
  schema: {
    title: { type: "string", required: true },
    // A link to row 0 is a whole number from 0: an id field takes ids from 1.
    checklistTypeId: { type: "integer", min: 0, nullable: true, lookup: "checklist_types", storage: { column: "checklist_type_id" } }
  }
});
const checklistTemplatesContract = defineCrudContract(checklistTemplates, {
  namespace: "checklist_templates",
  apiAccess: "public",
  operations: ["list", "view", "patch"],
  contract: { lookup: { containerKey: "lookups" } },
  fields: {
    title: { output: "required", patch: "optional" },
    checklistTypeId: { output: { required: false, includeFields: ["name"] }, patch: "optional" }
  }
});

function normalizeChecklistTypeId(value) {
  if (value === 0 || value === 0n || (typeof value === "string" && value.trim() === "0")) return "0";
  return normalizeRecordId(value);
}

/** The checklist types' contract, with the keys a test adds. */
function checklistTypesContract(config = {}) {
  return defineCrudContract(checklistTypes, {
    namespace: "checklist_types",
    apiAccess: "public",
    fields: { name: { output: "required", create: "required", patch: "optional" } },
    ...config
  });
}

/** The field errors validating a payload against an output reports, or null when it passes. */
function outputErrors(output, payload) {
  try {
    validateSchemaPayload(output, payload, { phase: "output" });
    return null;
  } catch (error) {
    return error.fieldErrors ?? error.details?.fieldErrors ?? { error: String(error) };
  }
}

const byId = (left, right) => Number(left.id) - Number(right.id);

test("a CRUD contract that says nothing of its record ids answers positive integer ids only", () => {
  const { operations } = checklistTypesContract();

  assert.equal(outputErrors(operations.list.output, { items: [{ id: "1", name: "Safety" }], nextCursor: null }), null);
  for (const [output, payload, field] of [
    [operations.list.output, { items: [{ id: "0", name: "Legacy" }], nextCursor: null }, "items.0.id"],
    [operations.view.output, { id: "0", name: "Legacy" }, "id"],
    [operations.delete.output, { id: "0", deleted: true }, "id"]
  ]) {
    assert.deepEqual(outputErrors(output, payload), { [field]: "Value does not match the required pattern." }, field);
  }
});

test("a CRUD contract's recordId must stay required text", () => {
  for (const recordId of [ZERO_OR_POSITIVE, { type: "integer" }, { required: false }, { nullable: true }]) {
    assert.throws(() => checklistTypesContract({ recordId }), /defineCrudContract\(checklistTypes\) recordId .*required text/u, JSON.stringify(recordId));
  }
});

test("a CRUD contract whose recordId says its ids takes and answers them: the assistant and the HTTP routes read, change and delete row 0", async (t) => {
  const contract = checklistTypesContract({ recordId: { pattern: ZERO_OR_POSITIVE } });

  // The contract's outputs, which the assistant checks each result against, answer the ids it declares, and only those.
  const { operations } = contract;
  assert.equal(outputErrors(operations.list.output, { items: [{ id: "0", name: "Legacy" }], nextCursor: null }), null);
  assert.equal(outputErrors(operations.view.output, { id: "0", name: "Legacy" }), null);
  assert.equal(outputErrors(operations.delete.output, { id: "0", deleted: true }), null);
  assert.deepEqual(outputErrors(operations.view.output, { id: "00", name: "Legacy" }), { id: "Value does not match the required pattern." });

  const knex = knexLib({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
  t.after(() => knex.destroy());
  const router = createRouter();
  const started = await startTestFeatures({
    knex,
    features: [
      CrudContractsProvider,
      defineCrudFeature({ crud: contract, surface: "home", owns: [{ resource: checklistTypes, normalizeId: normalizeChecklistTypeId }] }),
      defineCrudFeature({ crud: checklistTemplatesContract, surface: "home" })
    ],
    requires: { actions: "runtime.actions" },
    inputs: { "runtime.http": { router } },
    createTables: true
  });
  t.after(started.stop);
  await knex("checklistTypes").insert([{ id: 0, name: "Legacy" }, { id: 1, name: "Safety" }]);
  await knex("checklistTemplates").insert({ id: 1, title: "Morning round", checklist_type_id: 1 });
  const { actions } = started.capabilities;

  // The HTTP routes take the declared ids as their record id, and refuse others.
  const app = Fastify();
  t.after(() => app.close());
  registerApiErrorHandler(app);
  registerRoutes(app, { routes: router.list(), actions });
  const viewPath = router.list().find((route) => route.actionId === "crud.checklist_types.view").path;
  const viewed = await app.inject({ method: "GET", url: viewPath.replace(":recordId", "0") });
  assert.equal(viewed.statusCode, 200, viewed.body);
  assert.deepEqual({ id: viewed.json().data.id, name: viewed.json().data.attributes.name }, { id: "0", name: "Legacy" });
  assert.equal((await app.inject({ method: "GET", url: viewPath.replace(":recordId", "00") })).statusCode, 400);

  const catalog = createServiceToolCatalog(actions, { maxDirectTools: 0 });
  const context = { actor: { id: "7" }, surface: "home" };
  const toolSet = catalog.resolveToolSet(context);
  const call = (toolName, payload) => catalog.executeToolCall({ toolName, argumentsText: JSON.stringify(payload), context, toolSet });
  const execute = (actionId, input) => call("assistant_action_execute", { actionId, version: 1, input });
  async function run(actionId, input) {
    const described = await call("assistant_action_contract", { actionId, version: 1 });
    assert.equal(described.ok, true, JSON.stringify(described));
    const executed = await execute(actionId, input);
    assert.equal(executed.ok, true, `${actionId}: ${JSON.stringify(executed)}`);
    return executed.result.result;
  }

  // The model is told the ids a record takes.
  const described = await call("assistant_action_contract", { actionId: "crud.checklist_types.view", version: 1 });
  assert.equal(described.result.inputSchema.properties.recordId.pattern, ZERO_OR_POSITIVE, JSON.stringify(described));

  const listed = await run("crud.checklist_types.list", { limit: 100 });
  assert.deepEqual({ ...listed, items: listed.items.toSorted(byId) }, {
    items: [{ id: "0", name: "Legacy" }, { id: "1", name: "Safety" }],
    nextCursor: null
  });
  assert.deepEqual(await run("crud.checklist_types.view", { recordId: "0" }), { id: "0", name: "Legacy" });
  assert.equal((await execute("crud.checklist_types.view", { recordId: "00" })).ok, false);
  assert.deepEqual(await run("crud.checklist_types.update", { recordId: "0", name: "Legacy types" }), { id: "0", name: "Legacy types" });

  // A record linked to row 0 reaches the model with its lookup.
  const moved = await run("crud.checklist_templates.update", { recordId: "1", checklistTypeId: 0 });
  assert.equal(String(moved.checklistTypeId), "0");
  const templates = await run("crud.checklist_templates.list", { include: "checklistType" });
  for (const template of [templates.items[0], await run("crud.checklist_templates.view", { recordId: "1", include: "checklistType" })]) {
    assert.equal(template.title, "Morning round");
    assert.deepEqual(template.lookups.checklistType, { id: "0", name: "Legacy types" });
  }

  assert.deepEqual(await run("crud.checklist_types.delete", { recordId: "0" }), { id: "0", deleted: true });
  assert.deepEqual(await knex("checklistTypes").pluck("id"), [1]);
});
