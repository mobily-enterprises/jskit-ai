import assert from "node:assert/strict";
import test from "node:test";
import { createSchema } from "json-rest-schema";

import { __testables, normalizeActionDefinition, toRegisteredContributor } from "./actionDefinitions.js";
import { noActionPolicy } from "./actionPolicy.js";

function createMockJsonRestSchema() {
  return {
    create(payload = {}) {
      return {
        validatedObject: payload,
        errors: {}
      };
    },
    replace(payload = {}) {
      return this.create(payload);
    },
    patch(payload = {}) {
      return this.create(payload);
    },
    toJsonSchema() {
      return {
        type: "object"
      };
    }
  };
}

function createWorkspaceSlugSchema() {
  return {
    schema: createSchema({
      workspaceSlug: {
        type: "string",
        minLength: 1
      }
    }),
    mode: "patch"
  };
}

function createPatchSchema() {
  return {
    schema: createSchema({
      name: {
        type: "string",
        minLength: 1
      }
    }),
    mode: "patch"
  };
}

test("normalizeActionSchema accepts a single schema definition, as input or output, keeping its schema and mode", () => {
  const input = createPatchSchema();
  const inputDefinition = __testables.normalizeActionSchema(input, "input", { required: true, defaultMode: "patch" });
  assert.equal(inputDefinition.schema, input.schema);
  assert.equal(inputDefinition.mode, "patch");

  const output = {
    schema: createSchema({
      ok: {
        type: "boolean",
        required: true
      }
    })
  };
  const outputDefinition = __testables.normalizeActionSchema(output, "output", { defaultMode: "replace" });
  assert.equal(outputDefinition.schema, output.schema);
  assert.equal(outputDefinition.mode, "replace");
});

test("normalizeActionSchema rejects section-map syntax for input and output", () => {
  for (const [fieldName, options] of [
    ["input", { required: true, defaultMode: "patch" }],
    ["output", { defaultMode: "replace" }]
  ]) {
    assert.throws(
      () => __testables.normalizeActionSchema({ payload: createPatchSchema() }, fieldName, options),
      new RegExp(`Action definition ${fieldName} must be a schema definition object`)
    );
  }
});

test("normalizeActionSchema rejects bare schema instances", () => {
  assert.throws(
    () =>
      __testables.normalizeActionSchema(
        createSchema({
          name: {
            type: "string",
            minLength: 1
          }
        }),
        "input",
        { required: true, defaultMode: "patch" }
      ),
    /Action definition input must be a schema definition object/
  );
});

test("normalizeActionSchema rejects validator arrays", () => {
  assert.throws(
    () =>
      __testables.normalizeActionSchema(
        [
          createWorkspaceSlugSchema(),
          createPatchSchema()
        ],
        "input",
        { required: true, defaultMode: "patch" }
      ),
    /input must be a single schema definition/
  );
});

test("normalizeActionExtensions keeps plain objects", () => {
  const extensions = __testables.normalizeActionExtensions({
    assistant: {
      description: "Update workspace settings."
    }
  });

  assert.equal(typeof extensions, "object");
  assert.equal(extensions.assistant?.description, "Update workspace settings.");
});

test("normalizeActionDefinition stays channel-agnostic and ignores unknown extra fields", () => {
  const definition = normalizeActionDefinition({
    id: "demo.workspace.settings.update",
    domain: "demo",
    version: 1,
    kind: "command",
    channels: ["automation"],
    surfaces: ["admin"],
    input: {
      schema: createSchema({})
    },
    output: {
      schema: createSchema({})
    },
    customExtension: {
      description: "Ignored field"
    },
    execute: async () => ({})
  });

  assert.equal(typeof definition, "object");
  assert.equal(Object.prototype.hasOwnProperty.call(definition, "customExtension"), false);
});

test("normalizeActionDefinition refuses a definition that declares idempotency", () => {
  assert.throws(
    () => normalizeActionDefinition({
      id: "demo.notes.create",
      domain: "demo",
      channels: ["api"],
      surfaces: ["app"],
      input: { schema: createSchema({}) },
      idempotency: "optional",
      execute: async () => ({})
    }),
    {
      message: "Action definition \"demo.notes.create\" declares idempotency. Action definitions no longer declare idempotency."
    }
  );
});

test("normalizeActionSchema preserves mode for json-rest-schema definitions", () => {
  const definition = __testables.normalizeActionSchema(
    {
      schema: createMockJsonRestSchema(),
      mode: "patch"
    },
    "input",
    { required: true, defaultMode: "patch" }
  );

  assert.equal(definition.mode, "patch");
});

test("normalizeActionSchema rejects a missing required schema and allows a missing optional one", () => {
  assert.equal(__testables.normalizeActionSchema(null, "output"), null);
  assert.throws(
    () => __testables.normalizeActionSchema(undefined, "input", { required: true }),
    /Action definition input is required/
  );
});

test("normalizeActionDefinition keeps only the contract the runtime enforces", () => {
  const definition = normalizeActionDefinition({
    id: "demo.status.read",
    domain: "demo",
    channels: ["api"],
    surfaces: ["app"],
    input: { schema: createSchema({}) },
    audit: { actionName: "demo.status.read" },
    observability: {},
    execute: async () => ({})
  });

  assert.equal(Object.hasOwn(definition, "audit"), false);
  assert.equal(Object.hasOwn(definition, "observability"), false);
  assert.deepEqual(Object.keys(definition).sort(), [
    "channels",
    "checkInput",
    "contributorId",
    "domain",
    "events",
    "execute",
    "extensions",
    "id",
    "input",
    "kind",
    "output",
    "permission",
    "surfaces",
    "version"
  ]);
});

test("normalizeActionDefinition keeps a checkInput function and refuses anything else", () => {
  const base = {
    id: "demo.books.list",
    domain: "demo",
    channels: ["api"],
    surfaces: ["app"],
    input: { schema: createSchema({}) },
    execute: async () => ({})
  };
  const checkInput = () => {};
  assert.equal(normalizeActionDefinition({ ...base, checkInput }).checkInput, checkInput);
  assert.equal(normalizeActionDefinition(base).checkInput, null);
  assert.throws(
    () => normalizeActionDefinition({ ...base, checkInput: "fields" }),
    { message: 'Action definition "demo.books.list" checkInput must be a function when provided.' }
  );
});

test("normalizeActionDefinition validates domains with the architecture id pattern", () => {
  const base = {
    id: "demo.status.read",
    channels: ["api"],
    surfaces: ["app"],
    input: { schema: createSchema({}) },
    execute: async () => ({})
  };
  assert.equal(normalizeActionDefinition({ ...base, domain: " Demo.Status " }).domain, "demo.status");
  assert.throws(() => normalizeActionDefinition({ ...base, domain: "1demo" }), {
    message: /domain must match/
  });
});

test("normalizeActionDefinition refuses oneOf on an input field and names enum", () => {
  const base = {
    id: "demo.notes.list",
    domain: "demo",
    channels: ["api"],
    surfaces: ["app"],
    execute: async () => ({})
  };

  assert.throws(
    () => normalizeActionDefinition({
      ...base,
      input: { schema: createSchema({ status: { type: "string", oneOf: ["open", "closed"] } }) }
    }),
    {
      message: "Action definition input field \"status\" declares oneOf, which does not restrict its value; " +
        "list the allowed values with enum."
    }
  );

  const declared = { ...base, input: { schema: createSchema({ status: { type: "string", enum: ["open", "closed"] } }) } };
  const definition = normalizeActionDefinition(declared);
  assert.equal(definition.input.schema.create({ status: "other" }).errors.status?.code, "ENUM_VALUE");

  // A policy's input is checked like a declared one.
  const contributor = { contributorId: "demo.notes", domain: "demo", actions: [declared] };
  const scopedPolicy = {
    ...noActionPolicy,
    input: () => ({ schema: createSchema({ scope: { type: "string", oneOf: ["mine"] } }) })
  };
  assert.throws(() => toRegisteredContributor(contributor, scopedPolicy), { message: /input field "scope" declares oneOf/ });
});

test("normalizeActionSchema refuses oneOf on nested input fields and leaves output alone", () => {
  const refuse = { required: true, defaultMode: "create", refuseOneOf: true };

  assert.throws(
    () => __testables.normalizeActionSchema({
      schema: createSchema({
        filter: { type: "object", schema: createSchema({ status: { type: "string", oneOf: ["open"] } }) }
      })
    }, "input", refuse),
    { message: /input field "filter\.status" declares oneOf.*with enum\.$/ }
  );
  assert.throws(
    () => __testables.normalizeActionSchema({
      schema: createSchema({
        tags: { type: "array", items: { type: "string", oneOf: ["a"] } }
      })
    }, "input", refuse),
    { message: /input field "tags\[\]" declares oneOf/ }
  );
  assert.throws(
    () => __testables.normalizeActionSchema({
      schema: createSchema({
        lines: { type: "array", items: createSchema({ status: { type: "string", oneOf: ["open"] } }) }
      })
    }, "input", refuse),
    { message: /input field "lines\[\]\.status" declares oneOf/ }
  );
  assert.throws(
    () => __testables.normalizeActionSchema({
      schema: createSchema({
        labels: { type: "object", values: { type: "string", oneOf: ["red"] } }
      })
    }, "input", refuse),
    { message: /input field "labels\.\*" declares oneOf/ }
  );

  const searchLike = { schema: createSchema({ q: { type: "string", oneOf: ["title", "author"] } }) };
  assert.equal(__testables.normalizeActionSchema(searchLike, "output", { defaultMode: "replace" }).schema, searchLike.schema);
  assert.equal(
    __testables.normalizeActionSchema({ schema: createMockJsonRestSchema() }, "input", refuse).mode,
    "create"
  );
});

test("normalizeActionDefinition refuses a permission whose list nothing would check", () => {
  const base = {
    id: "demo.settings.update",
    domain: "demo",
    channels: ["api"],
    surfaces: ["app"],
    input: { schema: createSchema({}) },
    execute: async () => ({})
  };
  // Without require, or with "none" or "authenticated", a list is never read: any signed-in caller would run it.
  for (const permission of [
    { permissions: ["workspace.settings.update"] },
    { require: "authenticated", permissions: ["workspace.settings.update"] },
    { require: "none", permissions: ["workspace.settings.update"] }
  ]) {
    assert.throws(() => normalizeActionDefinition({ ...base, permission }), {
      message: /Action definition "demo\.settings\.update" permission lists permissions .*require: "all"/u
    }, JSON.stringify(permission));
  }
  // "all" or "any" with no permission, a misspelled "permission" key included, would let any signed-in caller through.
  for (const permission of [
    { require: "all" },
    { require: "any", permissions: [] },
    { require: "all", permission: ["workspace.settings.update"] },
    { require: "any", permissions: ["  "] }
  ]) {
    assert.throws(() => normalizeActionDefinition({ ...base, permission }), {
      message: /Action definition "demo\.settings\.update" permission\.require ".*" needs at least one permission in permission\.permissions/u
    }, JSON.stringify(permission));
  }
  assert.deepEqual(normalizeActionDefinition({ ...base, permission: { require: "all", permissions: ["x"] } }).permission.permissions, ["x"]);
  assert.equal(normalizeActionDefinition({ ...base, permission: { require: "authenticated" } }).permission.require, "authenticated");
  assert.equal(normalizeActionDefinition({ ...base, permission: {} }).permission.require, "authenticated");
});

test("normalizeActionDefinition refuses each malformed definition with its own message", () => {
  const base = {
    id: "demo.notes.create",
    domain: "demo",
    channels: ["api"],
    surfaces: ["app"],
    input: { schema: createSchema({}) },
    execute: async () => ({})
  };
  const cases = [
    [{ ...base, id: "  " }, "Action definition id is required."],
    [{ ...base, kind: "Job" }, 'Action definition "demo.notes.create" has unsupported kind "job".'],
    [{ ...base, channels: [] }, "Action definition channels must include at least one value."],
    [{ ...base, channels: [" "] }, "Action definition channels must include at least one value."],
    [{ ...base, surfaces: undefined }, "Action definition surfaces must include at least one value."],
    [{ ...base, execute: undefined }, 'Action definition "demo.notes.create" execute handler is required.'],
    [{ ...base, events: () => null }, 'Action definition "demo.notes.create" events must be an array.'],
    [{ ...base, events: [() => null, "notes.created"] }, 'Action definition "demo.notes.create" events[1] must be a function.'],
    [{ ...base, extensions: ["assistant"] }, "Action definition extensions must be an object when provided."],
    [{ ...base, permission: "admin" }, 'Action definition "demo.notes.create" permission must be an object when provided.'],
    [
      { ...base, permission: { require: "owner" } },
      'Action definition "demo.notes.create" permission.require must be one of: none, authenticated, all, any.'
    ]
  ];
  for (const [definition, message] of cases) {
    assert.throws(() => normalizeActionDefinition(definition), { message }, message);
  }

  for (const contributorId of [undefined, "  "]) {
    assert.throws(
      () => toRegisteredContributor({ contributorId, domain: "demo", actions: [base] }, noActionPolicy),
      { message: "Action contributor contributorId is required." }
    );
  }
});
