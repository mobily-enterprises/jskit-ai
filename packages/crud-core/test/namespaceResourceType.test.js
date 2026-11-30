import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import knexLib from "knex";
import { createServiceToolCatalog } from "@jskit-ai/assistant-core/server";
import { startTestFeatures } from "@jskit-ai/resource-runtime/test";
import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";
import { defineCrudContract } from "@jskit-ai/resource-crud-core/shared/crudContract";
import { createRouter } from "../../kernel/server/http/lib/router.js";
import { registerRoutes } from "../../kernel/server/http/lib/routeRegistration.js";
import { registerApiErrorHandler } from "../../kernel/server/http/errorHandling.js";
import { CrudContractsProvider } from "../src/server/crudContracts.js";
import { defineCrudFeature } from "../src/server/defineCrudFeature.js";

// Tables named in camelCase, served under snake_case namespaces, as an application's checklist types and templates are:
// the namespace is the API's public name, and the JSON:API type its documents carry.
const checklistTypes = defineTableResource({
  name: "checklistTypes",
  tableName: "checklistTypes",
  ownership: "public",
  schema: {
    name: { type: "string", required: true }
  }
});
const checklistTemplates = defineTableResource({
  name: "checklistTemplates",
  tableName: "checklistTemplates",
  ownership: "public",
  schema: {
    title: { type: "string", required: true },
    checklistTypeId: { type: "id", nullable: true, lookup: "checklist_types", storage: { column: "checklist_type_id" } }
  }
});
const checklistTypesContract = defineCrudContract(checklistTypes, {
  namespace: "checklist_types",
  apiAccess: "public",
  fields: {
    name: { output: "required", create: "required", patch: "optional" }
  }
});
const checklistTemplatesContract = defineCrudContract(checklistTemplates, {
  namespace: "checklist_templates",
  apiAccess: "public",
  operations: ["list", "view", "create", "patch"],
  contract: { lookup: { containerKey: "lookups" } },
  fields: {
    title: { output: "required", create: "required", patch: "optional" },
    checklistTypeId: { output: { required: false, includeFields: ["name"] }, create: "optional", patch: "optional" }
  }
});
const API = Object.freeze({ channel: "api", surface: "home" });

async function startChecklists(t) {
  const knex = knexLib({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
  t.after(() => knex.destroy());
  const router = createRouter();
  const started = await startTestFeatures({
    knex,
    features: [
      CrudContractsProvider,
      defineCrudFeature({ crud: checklistTypesContract, surface: "home" }),
      defineCrudFeature({ crud: checklistTemplatesContract, surface: "home" })
    ],
    requires: { actions: "runtime.actions" },
    inputs: { "runtime.http": { router } },
    createTables: true
  });
  t.after(started.stop);
  await knex("checklistTypes").insert([{ id: 1, name: "Safety" }, { id: 2, name: "Hygiene" }]);
  await knex("checklistTemplates").insert({ id: 1, title: "Morning round", checklist_type_id: 1 });
  const app = Fastify();
  t.after(() => app.close());
  registerApiErrorHandler(app);
  registerRoutes(app, { routes: router.list(), actions: started.capabilities.actions });
  const pathOf = (actionId) => router.list().find((route) => route.actionId === actionId).path;
  return { actions: started.capabilities.actions, app, pathOf };
}

const byId = (left, right) => Number(left.id) - Number(right.id);

// The JSON:API type of each primary record a document carries.
function primaryTypes(document) {
  return (Array.isArray(document.data) ? document.data : [document.data]).map(({ type }) => type);
}

test("a CRUD action's documents carry its namespace as their JSON:API type, as its HTTP routes answer, whatever its table is named", async (t) => {
  const { actions, app, pathOf } = await startChecklists(t);
  const execute = async (actionId, input) => (await actions.execute({ actionId, input, context: API })).value;

  // The HTTP routes answer the namespace.
  const listed = await app.inject({ method: "GET", url: pathOf("crud.checklist_types.list") });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.deepEqual(primaryTypes(listed.json()), ["checklist_types", "checklist_types"]);

  // The actions the routes run answer the same type, for every operation that answers a document.
  assert.deepEqual(primaryTypes(await execute("crud.checklist_types.list", {})), ["checklist_types", "checklist_types"]);
  assert.deepEqual(primaryTypes(await execute("crud.checklist_types.view", { recordId: "1" })), ["checklist_types"]);
  assert.deepEqual(primaryTypes(await execute("crud.checklist_types.create", { name: "Fire" })), ["checklist_types"]);
  assert.deepEqual(primaryTypes(await execute("crud.checklist_types.update", { recordId: "3", name: "Fire drill" })), ["checklist_types"]);

  // A record's link and the included record it reaches name the same type, in the action's document and over HTTP, so
  // a reader finds the included record from the link.
  const viewUrl = `${pathOf("crud.checklist_templates.view").replace(":recordId", "1")}?include=checklistType`;
  const viewed = await app.inject({ method: "GET", url: viewUrl });
  assert.equal(viewed.statusCode, 200, viewed.body);
  for (const document of [viewed.json(), await execute("crud.checklist_templates.view", { recordId: "1", include: "checklistType" })]) {
    assert.deepEqual(primaryTypes(document), ["checklist_templates"]);
    const link = document.data.relationships.checklistType.data;
    assert.deepEqual(document.included.map(({ type, id, attributes }) => ({ type, id, attributes })), [
      { type: link.type, id: link.id, attributes: { name: "Safety" } }
    ]);
  }
});

test("the assistant lists, views, creates, updates and deletes the records of a resource whose table is not named as its namespace", async (t) => {
  const { actions } = await startChecklists(t);
  const catalog = createServiceToolCatalog(actions, { maxDirectTools: 0 });
  const context = { actor: { id: "7" }, surface: "home" };
  const toolSet = catalog.resolveToolSet(context);
  const call = (toolName, payload) => catalog.executeToolCall({ toolName, argumentsText: JSON.stringify(payload), context, toolSet });
  async function run(actionId, input) {
    const contract = await call("assistant_action_contract", { actionId, version: 1 });
    assert.equal(contract.ok, true, JSON.stringify(contract));
    const executed = await call("assistant_action_execute", { actionId, version: 1, input });
    assert.equal(executed.ok, true, `${actionId}: ${JSON.stringify(executed)}`);
    return executed.result.result;
  }

  for (const input of [{ limit: 100 }, { fields: { checklist_types: ["name"] } }]) {
    const listed = await run("crud.checklist_types.list", input);
    assert.deepEqual({ ...listed, items: listed.items.toSorted(byId) }, {
      items: [{ id: "1", name: "Safety" }, { id: "2", name: "Hygiene" }],
      nextCursor: null
    }, JSON.stringify(input));
  }
  assert.deepEqual(await run("crud.checklist_types.view", { recordId: "1" }), { id: "1", name: "Safety" });
  const created = await run("crud.checklist_types.create", { name: "Fire" });
  assert.equal(created.name, "Fire");
  assert.deepEqual(await run("crud.checklist_types.update", { recordId: created.id, name: "Fire drill" }), {
    id: created.id,
    name: "Fire drill"
  });
  assert.deepEqual(await run("crud.checklist_types.delete", { recordId: created.id }), { id: created.id, deleted: true });

  // A record's included link reaches the model as its lookup, in a list and in a view.
  const listed = await run("crud.checklist_templates.list", { include: "checklistType" });
  assert.equal(listed.items.length, 1);
  for (const template of [listed.items[0], await run("crud.checklist_templates.view", { recordId: "1", include: "checklistType" })]) {
    assert.equal(template.title, "Morning round");
    assert.deepEqual(template.lookups.checklistType, { id: "1", name: "Safety" });
  }
  const moved = await run("crud.checklist_templates.update", { recordId: "1", checklistTypeId: "2" });
  assert.equal(String(moved.checklistTypeId), "2");
});

test("a sparse fieldset named by the namespace narrows the records of a resource whose name the namespace does not spell", async (t) => {
  const knex = knexLib({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
  t.after(() => knex.destroy());
  const taskTypes = defineTableResource({
    name: "taskTypes",
    tableName: "taskTypes",
    ownership: "public",
    schema: { name: { type: "string", required: true }, code: { type: "string", nullable: true } }
  });
  const jobKinds = defineCrudContract(taskTypes, {
    namespace: "job_kinds",
    apiAccess: "public",
    operations: ["list", "view"],
    fields: { name: { output: "required" }, code: { output: { required: false } } }
  });
  const router = createRouter();
  const started = await startTestFeatures({
    knex,
    features: [CrudContractsProvider, defineCrudFeature({ crud: jobKinds, surface: "home" })],
    requires: { actions: "runtime.actions" },
    inputs: { "runtime.http": { router } },
    createTables: true
  });
  t.after(started.stop);
  await knex("taskTypes").insert({ id: 1, name: "Inspection", code: "INS" });
  const { actions } = started.capabilities;

  for (const [actionId, input] of [["crud.job_kinds.list", {}], ["crud.job_kinds.view", { recordId: "1" }]]) {
    const document = (await actions.execute({ actionId, input: { ...input, fields: { job_kinds: ["name"] } }, context: API })).value;
    const [record] = Array.isArray(document.data) ? document.data : [document.data];
    assert.deepEqual({ type: record.type, attributes: record.attributes }, { type: "job_kinds", attributes: { name: "Inspection" } }, actionId);
  }
});
