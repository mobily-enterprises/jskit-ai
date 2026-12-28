import assert from "node:assert/strict";
import test from "node:test";

import { createSchema } from "@jskit-ai/kernel/shared/validators";
import {
  buildCrudFieldContractMap,
  buildCrudOperationSchemaFields,
  normalizeCrudFieldStorageConfig
} from "../src/shared/crudFieldContract.js";

test("buildCrudOperationSchemaFields projects each field the CRUD contract gives an operation, without losing metadata", () => {
  const serializer = () => "serialized";
  const fields = Object.freeze({
    name: Object.freeze({
      type: "string",
      maxLength: 190,
      search: true,
      ui: Object.freeze({
        label: "Name"
      })
    }),
    createdAt: Object.freeze({
      type: "dateTime",
      storage: Object.freeze({
        column: "created_at",
        writeSerializer: "datetime-utc",
        serialize: serializer
      })
    }),
    workspaceId: Object.freeze({
      type: "id",
      required: true
    })
  });
  const fieldOperations = Object.freeze({
    name: Object.freeze({ output: { required: true }, create: { required: true }, patch: { required: false } }),
    createdAt: Object.freeze({ output: { required: true } }),
    workspaceId: Object.freeze({})
  });

  const outputFields = buildCrudOperationSchemaFields(fields, "output", fieldOperations);
  const createFields = buildCrudOperationSchemaFields(fields, "create", fieldOperations);

  assert.deepEqual(Object.keys(outputFields).sort(), ["createdAt", "name"]);
  assert.deepEqual(Object.keys(createFields).sort(), ["name"]);

  assert.equal(outputFields.name.required, true);
  assert.equal(outputFields.name.maxLength, 190);
  assert.equal(outputFields.name.search, true);
  assert.equal(outputFields.name.ui.label, "Name");
  assert.equal(Object.hasOwn(outputFields.name, "operations"), false);

  assert.equal(outputFields.createdAt.storage.column, "created_at");
  assert.equal(outputFields.createdAt.storage.writeSerializer, "datetime-utc");
  assert.equal(outputFields.createdAt.storage.serialize, serializer);

  assert.equal(createFields.name.required, true);
  assert.equal(Object.hasOwn(fields.name, "required"), false);
});

test("normalizeCrudFieldStorageConfig answers a field's column, virtual mode and write serializer", () => {
  assert.deepEqual(normalizeCrudFieldStorageConfig({ actualField: "full_name" }), { mode: "column", column: "full_name", writeSerializer: "" });
  assert.deepEqual(normalizeCrudFieldStorageConfig({ storage: { column: "created_at", writeSerializer: "DATETIME-UTC" } }),
    { mode: "column", column: "created_at", writeSerializer: "datetime-utc" });
  assert.deepEqual(normalizeCrudFieldStorageConfig({ actualField: "name", storage: { column: "name" } }), { mode: "column", column: "name", writeSerializer: "" });
  assert.deepEqual(normalizeCrudFieldStorageConfig({ storage: { virtual: true } }), { mode: "virtual", column: "", writeSerializer: "" });
});

test("normalizeCrudFieldStorageConfig refuses each storage it cannot honour, naming the field", () => {
  const where = { context: "contacts storage", fieldKey: "name" };
  const refusals = [
    [{ storage: "full_name" }, TypeError, 'contacts storage["name"] must be an object when provided.'],
    [{ storage: ["full_name"] }, TypeError, 'contacts storage["name"] must be an object when provided.'],
    [{ storage: { column: "full_name", index: true } }, Error, 'contacts storage["name"] does not support storage.index.'],
    [{ storage: { writeSerializer: "unix-seconds" } }, Error, 'contacts storage["name"] storage.writeSerializer must be "datetime-utc" when provided.'],
    [{ actualField: "name", storage: { column: "full_name" } }, Error, 'contacts storage["name"] actualField and storage.column must match when both are provided.'],
    [{ storage: { virtual: true, column: "full_name" } }, Error, 'contacts storage["name"] virtual fields cannot define actualField or storage.column.'],
    [{ actualField: "full_name", storage: { virtual: true } }, Error, 'contacts storage["name"] virtual fields cannot define actualField or storage.column.'],
    [{ storage: { virtual: true, writeSerializer: "datetime-utc" } }, Error, 'contacts storage["name"] virtual fields cannot define storage.writeSerializer.']
  ];
  for (const [definition, type, message] of refusals) {
    assert.throws(() => normalizeCrudFieldStorageConfig(definition, where), (error) => {
      assert.equal(error.constructor, type, message);
      assert.equal(error.message, message);
      return true;
    });
  }
  assert.throws(() => normalizeCrudFieldStorageConfig({ storage: 1 }), { name: "TypeError", message: "crud field storage must be an object when provided." });
});

/** A contract whose view output and create body declare the field `name` as given. */
function contractNaming(output, body) {
  return {
    operations: {
      view: { output: { schema: createSchema({ id: { type: "string" }, name: { type: "string", ...output } }) } },
      create: { body: { schema: createSchema({ name: { type: "string", ...body } }) } }
    }
  };
}

test("buildCrudFieldContractMap merges what the view output and the create body say of a field", () => {
  const map = buildCrudFieldContractMap(contractNaming(
    { storage: { column: "full_name" }, parentRouteParamKey: "contactId" },
    { actualField: "full_name", ui: { label: "Name" } }
  ));
  assert.deepEqual(map.name, {
    key: "name",
    actualField: "full_name",
    parentRouteParamKey: "contactId",
    storage: { mode: "column", column: "full_name", writeSerializer: "" },
    relation: null,
    ui: { label: "Name" }
  });
});

test("buildCrudFieldContractMap refuses a field whose operations disagree on its storage, column or route parameter", () => {
  const refusals = [
    [{ storage: { column: "full_name" } }, { storage: { column: "display_name" } }, "storage.column"],
    [{ actualField: "full_name" }, { actualField: "display_name" }, "actualField"],
    [{ storage: { virtual: true } }, {}, "storage.mode"],
    [{ parentRouteParamKey: "contactId" }, { relation: { parentRouteParamKey: "personId" } }, "parentRouteParamKey"]
  ];
  for (const [output, body, metadata] of refusals) {
    assert.throws(() => buildCrudFieldContractMap(contractNaming(output, body)), {
      message: `crud contract field contract["name"] has conflicting ${metadata} metadata.`
    });
  }
  assert.throws(() => buildCrudFieldContractMap(contractNaming({ storage: { column: "a" } }, { storage: { column: "b" } }), { context: "contacts" }), {
    message: 'contacts["name"] has conflicting storage.column metadata.'
  });
});
