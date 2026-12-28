import assert from "node:assert/strict";
import test from "node:test";
import { createSchema } from "json-rest-schema";

import { createActionCatalogue, isExecutionLogged } from "@jskit-ai/kernel/server/actions";
import { AppError, createValidationError, DomainValidationError, NotFoundError } from "@jskit-ai/kernel/server/runtime/errors";
import { createServiceToolCatalog } from "../src/server/lib/serviceToolCatalog.js";

function schema(fields = {}, mode = "patch") {
  return { schema: createSchema(fields), mode };
}

function createActions(definitions = []) {
  const actions = createActionCatalogue();
  actions.register({
    contributorId: "test.tools",
    domain: "demo",
    actions: definitions
  });
  return actions;
}

function action({
  id = "demo.books.list",
  version = 1,
  kind = "query",
  channels = ["automation"],
  surfaces = ["admin"],
  permission = { require: "authenticated" },
  input = schema({}),
  output = schema({ ok: { type: "boolean", required: true } }),
  extensions = {},
  checkInput = null,
  execute = async () => ({ ok: true })
} = {}) {
  return {
    id,
    version,
    kind,
    channels,
    surfaces,
    permission,
    input,
    output,
    extensions,
    checkInput,
    execute
  };
}

test("assistant tools expose only automation actions allowed for the actor and surface", () => {
  const actions = createActions([
    action(),
    action({
      id: "demo.books.delete",
      permission: { require: "all", permissions: ["books.delete"] }
    }),
    action({ id: "demo.books.internal", channels: ["internal"] }),
    action({ id: "demo.books.other", surfaces: ["app"] })
  ]);
  const catalog = createServiceToolCatalog(actions);

  assert.equal(catalog.resolveToolSet({ surface: "admin" }).tools.length, 0);
  assert.deepEqual(
    catalog.resolveToolSet({ actor: { id: "7" }, surface: "admin" }).tools.map((entry) => entry.actionId ?? entry.name),
    ["demo.books.list", "assistant_result_read"]
  );
  assert.deepEqual(
    catalog.resolveToolSet({
      actor: { id: "7" },
      permissions: ["books.delete"],
      surface: "admin"
    }).tools.map((entry) => entry.actionId ?? entry.name),
    ["demo.books.delete", "demo.books.list", "assistant_result_read"]
  );
});

test("application tool policy scopes observations and rechecks retained discovery and execution", async () => {
  const executions = [];
  let commandsAllowed = true;
  const actions = createActions([action(), action({ id: "demo.books.delete", kind: "command",
    execute: async () => { executions.push("delete"); return { ok: true }; } })]);
  const context = { actor: { id: "7" }, surface: "admin" };
  const catalog = createServiceToolCatalog(actions, {
    isActionAvailable: ({ kind, context }) => kind === "query" || (!context.observation && commandsAllowed)
  });
  assert.deepEqual(catalog.resolveToolSet({ ...context, observation: true }).tools.map(tool => tool.actionId ?? tool.name),
    ["demo.books.list", "assistant_result_read"]);
  const direct = catalog.resolveToolSet(context);
  const discovery = catalog.resolveToolSet(context, { discoveryOnly: true });
  const invoke = (toolName, args) => catalog.executeToolCall({ toolSet: discovery, context, toolName, argumentsText: JSON.stringify(args) });
  assert.equal((await invoke("assistant_action_contract", { actionId: "demo.books.delete" })).ok, true);
  commandsAllowed = false;
  assert.deepEqual((await invoke("assistant_action_search", {})).result.items.map(item => item.actionId), ["demo.books.list"]);
  assert.equal((await invoke("assistant_action_contract", { actionId: "demo.books.delete" })).ok, false);
  assert.equal((await invoke("assistant_action_execute", { actionId: "demo.books.delete", input: {} })).ok, false);
  assert.equal((await catalog.executeToolCall({ toolSet: direct, context,
    toolName: direct.tools.find(tool => tool.actionId === "demo.books.delete").name, argumentsText: "{}" })).ok, false);
  assert.deepEqual(executions, []);
  assert.throws(() => createServiceToolCatalog(actions, { isActionAvailable: async () => true }).resolveToolSet(context), /return a boolean/);
});

test("assistant tools honor barred ids, prefixes, schemas, and explicit descriptions", () => {
  const actions = createActions([
    action({
      id: "demo.books.list",
      input: schema({ search: { type: "string", required: false } }),
      extensions: { assistant: { description: "Search the catalogue." } }
    }),
    action({ id: "demo.books.delete" }),
    action({ id: "system.health.read" })
  ]);
  const catalog = createServiceToolCatalog(actions, {
    barredActionIds: ["demo.books.delete"],
    skipActionPrefixes: ["system."]
  });
  const [tool] = catalog.resolveToolSet({ actor: { id: "7" }, surface: "admin" }).tools;

  assert.equal(tool.actionId, "demo.books.list");
  assert.equal(tool.description, "Search the catalogue.");
  assert.equal(tool.parameters.properties.search.type, "string");
  assert.equal(tool.outputSchema.properties.ok["x-json-rest-schema"].castType, "boolean");
  assert.equal(catalog.toOpenAiToolSchema(tool).function.name, tool.name);
});

test("assistant tools require complete action or explicit assistant contracts", () => {
  const actions = createActions([
    action({ id: "demo.complete" }),
    action({ id: "demo.no-output", output: null }),
    action({
      id: "demo.assistant-output",
      output: null,
      extensions: {
        assistant: {
          output: schema({ ok: { type: "boolean", required: true } }, "replace")
        }
      }
    })
  ]);
  const tools = createServiceToolCatalog(actions)
    .resolveToolSet({ actor: { id: "7" }, surface: "admin" })
    .tools;

  assert.deepEqual(tools.map((entry) => entry.actionId ?? entry.name), ["demo.assistant-output", "demo.complete", "assistant_result_read"]);
});

test("assistant-specific result transforms are validated against their explicit contract", async () => {
  const actions = createActions([action({
    id: "demo.books.transformed",
    output: null,
    extensions: {
      assistant: {
        output: schema({
          id: { type: "string", required: true },
          title: { type: "string", required: true }
        }, "replace"),
        transformResult(result) {
          return {
            id: result.data.id,
            title: result.data.attributes.title
          };
        }
      }
    },
    execute: async () => ({
      data: {
        id: "42",
        attributes: { title: "Kindred" }
      }
    })
  })]);
  const catalog = createServiceToolCatalog(actions);
  const context = { actor: { id: "7" }, surface: "admin" };
  const toolSet = catalog.resolveToolSet(context);

  assert.equal(toolSet.tools[0].outputSchema.properties.title.type, "string");
  assert.deepEqual(await catalog.executeToolCall({
    toolName: toolSet.tools[0].name,
    context,
    toolSet
  }), {
    ok: true,
    result: { id: "42", title: "Kindred" }
  });

  const invalidCatalog = createServiceToolCatalog(createActions([action({
    id: "demo.books.invalid-transform",
    output: null,
    extensions: {
      assistant: {
        output: schema({ title: { type: "string", required: true } }, "replace"),
        transformResult() {
          return {};
        }
      }
    }
  })]));
  const invalidToolSet = invalidCatalog.resolveToolSet(context);
  // The action is a read: a result its contract refuses changed nothing, and the model is told so, with the code.
  assert.deepEqual(await invalidCatalog.executeToolCall({
    toolName: invalidToolSet.tools[0].name,
    context,
    toolSet: invalidToolSet
  }), {
    ok: false,
    error: {
      code: "assistant_tool_output_invalid",
      message: "The read failed and changed nothing.",
      status: 500,
      changedNothing: true
    }
  });
});

test("a read whose result cannot be shown says it failed and changed nothing, directly and through discovery; a change's stays a generic failure", async () => {
  const decodeFailure = new Error("Expected JSON:API resource type checklist_types, received checklistTypes.");
  const assistant = {
    output: schema({ title: { type: "string", required: true } }, "replace"),
    transformResult() {
      throw decodeFailure;
    }
  };
  const actions = createActions([
    action({ id: "demo.books.list", kind: "query", output: null, extensions: { assistant } }),
    action({ id: "demo.books.create", kind: "command", output: null, extensions: { assistant } })
  ]);
  const context = { actor: { id: "7" }, surface: "admin" };
  const failures = [];
  const readFailed = {
    ok: false,
    error: { code: "assistant_read_failed", message: "The read failed and changed nothing.", status: 500, changedNothing: true }
  };

  const direct = createServiceToolCatalog(actions);
  const directToolSet = direct.resolveToolSet(context);
  const call = (toolName) => direct.executeToolCall({
    toolName,
    argumentsText: "{}",
    context,
    toolSet: directToolSet,
    onFailure: (error) => failures.push(error)
  });
  const read = await call("demo_books_list");
  assert.deepEqual(read, readFailed);
  assert.equal(JSON.stringify(read).includes("checklistTypes"), false, "Never the developer text");
  assert.equal(failures[0].cause, decodeFailure, "The failure observer still reaches what failed");
  assert.deepEqual(await call("demo_books_create"), {
    ok: false,
    error: { code: "assistant_tool_failed", message: "Tool call failed.", status: 500 }
  });
  assert.equal(failures[1], decodeFailure);

  const discovery = createServiceToolCatalog(actions, { maxDirectTools: 0 });
  const discoveryToolSet = discovery.resolveToolSet(context);
  const discover = (toolName, payload) => discovery.executeToolCall({
    toolName,
    argumentsText: JSON.stringify(payload),
    context,
    toolSet: discoveryToolSet
  });
  assert.equal((await discover("assistant_action_contract", { actionId: "demo.books.list", version: 1 })).ok, true);
  assert.deepEqual(await discover("assistant_action_execute", { actionId: "demo.books.list", version: 1, input: {} }), readFailed);
});

test("assistant tools hide workspaceSlug and overwrite model values with trusted workspace context", async () => {
  let executed = null;
  const actions = createActions([action({
    input: schema({
      workspaceSlug: { type: "string", required: true },
      title: { type: "string", required: true }
    }),
    execute: async (input, context) => {
      executed = { input, context };
      return { ok: true };
    }
  })]);
  const catalog = createServiceToolCatalog(actions);
  const context = {
    actor: { id: "7" },
    surface: "admin",
    workspace: { slug: "library" }
  };
  const toolSet = catalog.resolveToolSet(context);

  assert.equal(Object.hasOwn(toolSet.tools[0].parameters.properties, "workspaceSlug"), false);
  const response = await catalog.executeToolCall({
    toolName: toolSet.tools[0].name,
    argumentsText: JSON.stringify({ workspaceSlug: "other", title: "Kindred" }),
    context,
    toolSet
  });

  assert.deepEqual(response, { ok: true, result: { ok: true } });
  assert.deepEqual(executed.input, { workspaceSlug: "library", title: "Kindred" });
  assert.equal(executed.context.channel, "automation");
});

test("assistant tools expose safe field-level input guidance to the model", async () => {
  const actions = createActions([action({
    input: schema({
      include: {
        type: "string",
        required: false,
        messages: {
          default: "include expects a comma-separated string such as \"pet,service\"."
        }
      }
    })
  })]);
  const catalog = createServiceToolCatalog(actions);
  const context = { actor: { id: "7" }, surface: "admin" };
  const toolSet = catalog.resolveToolSet(context);

  assert.deepEqual(await catalog.executeToolCall({
    toolName: toolSet.tools[0].name,
    argumentsText: JSON.stringify({ include: ["pet"] }),
    context,
    toolSet
  }), {
    ok: false,
    error: {
      code: "ACTION_VALIDATION_FAILED",
      message: "Validation failed. include: include expects a comma-separated string such as \"pet,service\".",
      status: 400,
      changedNothing: true
    }
  });
});

test("assistant tools give the model the field and the type to use when an action's own input check refuses a key", async () => {
  let executed = false;
  const actions = createActions([action({
    input: schema({ fields: { type: "object", required: false, additionalProperties: true } }),
    // A check of what the schema cannot judge, such as a fieldset key only the application's tables can name.
    checkInput(input) {
      if (input.fields?.pet) {
        throw createValidationError({
          "fields.pet": {
            code: "demo.fieldsKeys",
            params: { type: "pets" },
            message: "fields keys must be resource types. Allowed keys: \"books\", \"pets\"; use \"pets\" instead of \"pet\"."
          }
        });
      }
    },
    execute: async () => {
      executed = true;
      return { ok: true };
    }
  })]);
  const catalog = createServiceToolCatalog(actions);
  const context = { actor: { id: "7" }, surface: "admin" };
  const toolSet = catalog.resolveToolSet(context);

  assert.deepEqual(await catalog.executeToolCall({
    toolName: toolSet.tools[0].name,
    argumentsText: JSON.stringify({ fields: { pet: ["name"] } }),
    context,
    toolSet
  }), {
    ok: false,
    error: {
      code: "ACTION_VALIDATION_FAILED",
      message: "Validation failed. fields.pet: fields keys must be resource types. Allowed keys: \"books\", \"pets\"; " +
        "use \"pets\" instead of \"pet\".",
      status: 400,
      changedNothing: true
    }
  });
  assert.equal(executed, false);
});

test("an action's own validation refusal reaches the model with its reason and field errors, as a person sees them", async () => {
  let refusal = null;
  const actions = createActions([action({ kind: "command", execute: async () => { throw refusal; } })]);
  const catalog = createServiceToolCatalog(actions);
  const context = { actor: { id: "7" }, surface: "admin" };
  const toolSet = catalog.resolveToolSet(context);
  const call = () => catalog.executeToolCall({ toolName: toolSet.tools[0].name, argumentsText: "{}", context, toolSet });

  // Rules no input schema states, which the action checks against its records as it runs.
  refusal = createValidationError({
    parcels: "The parcel weights add up to 12 kg, not the 15 kg recorded.",
    note: "Add a note when the inspection fails."
  });
  assert.deepEqual(await call(), {
    ok: false,
    error: {
      code: "validation_failed",
      message: "Validation failed. note: Add a note when the inspection fails. " +
        "parcels: The parcel weights add up to 12 kg, not the 15 kg recorded.",
      status: 400
    }
  });

  refusal = new DomainValidationError(
    { fieldErrors: { grade: "A shipment that mixes two sources cannot be graded premium." } },
    { message: "This shipment cannot be graded." }
  );
  assert.deepEqual(await call(), {
    ok: false,
    error: {
      code: "domain_validation_failed",
      message: "This shipment cannot be graded. grade: A shipment that mixes two sources cannot be graded premium.",
      status: 422
    }
  });
});

test("an internal failure, a permission refusal and a not-found refusal stay as generic as before", async () => {
  let failure = null;
  const actions = createActions([
    action({
      kind: "command",
      execute: async (_input, context) => {
        if (failure) throw failure;
        // An action that runs another the caller may not: the action runtime's own permission refusal.
        return actions.execute({ actionId: "demo.books.audit", version: 1, input: {}, context });
      }
    }),
    action({ id: "demo.books.audit", permission: { require: "all", permissions: ["books.audit"] } })
  ]);
  const catalog = createServiceToolCatalog(actions);
  const context = { actor: { id: "7" }, surface: "admin" };
  const toolSet = catalog.resolveToolSet(context);
  const call = () => catalog.executeToolCall({ toolName: "demo_books_list", argumentsText: "{}", context, toolSet });

  const refused = await call();
  assert.deepEqual(refused, { ok: false, error: { code: "ACTION_PERMISSION_DENIED", message: "Forbidden.", status: 403 } });
  assert.equal(JSON.stringify(refused).includes("books.audit"), false, "Never the action or the permission refused");

  failure = new NotFoundError("Not found.", { details: { resourceId: "shipment-4471" } });
  assert.deepEqual(await call(), { ok: false, error: { code: "not_found", message: "Not found.", status: 404 } });

  failure = Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5432"), { stack: "Error: at private/database.js:7" });
  assert.deepEqual(await call(), { ok: false, error: { code: "assistant_tool_failed", message: "Tool call failed.", status: 500 } });

  // A server fault stays hidden even when it carries field errors.
  failure = new AppError(500, "Column private_notes is missing.", {
    code: "internal_server_error",
    details: { fieldErrors: { private_notes: "Unknown column." } }
  });
  assert.deepEqual(await call(), { ok: false, error: { code: "internal_server_error", message: "Tool call failed.", status: 500 } });
});

// json-rest-api's errors, built as its classes build them (assistant-core does not depend on json-rest-api). A
// RestApiValidationError carries no status; a RestApiWriteError, json-rest-api's wrapper for an error thrown in a write,
// copies the cause's message and these fields, keeps the cause, and reports the transaction's outcome.
function restApiValidationError(message, fields) {
  return Object.assign(new Error(message), {
    name: "RestApiValidationError",
    code: "REST_API_VALIDATION",
    type: "rest_api_validation",
    details: { fields, violations: fields.map((field) => ({ field, rule: "invalid", message })) }
  });
}

function restApiWriteErrorAround(cause) {
  const error = Object.assign(new Error(cause.message), { name: "RestApiWriteError", code: "REST_API_WRITE" });
  for (const field of ["code", "type", "subtype", "details", "statusCode", "status", "path", "parameter", "validation"]) {
    if (field in cause) {
      error[field] = cause[field];
    }
  }
  Object.defineProperty(error, "cause", { value: cause });
  error.transactionOutcome = "rolledBack";
  return error;
}

function restApiResourceError(message, subtype) {
  return Object.assign(new Error(message), { name: "RestApiResourceError", code: "REST_API_RESOURCE", type: "rest_api_resource", subtype });
}

test("a refusal json-rest-api throws or wraps reaches the model with the HTTP layer's status and no developer text, and an internal failure stays hidden", async () => {
  let failure = null;
  const actions = createActions([action({ kind: "command", execute: async () => { throw failure; } })]);
  const catalog = createServiceToolCatalog(actions);
  const context = { actor: { id: "7" }, surface: "admin" };
  const toolSet = catalog.resolveToolSet(context);
  const call = () => catalog.executeToolCall({ toolName: toolSet.tools[0].name, argumentsText: "{}", context, toolSet });

  // json-rest-api's own sentences are for the code that called it: they name internal resource types and record ids.
  const refusedByStore = restApiValidationError("Foreign key fields cannot be set directly in attributes", ["data.attributes.shelfId"]);
  const storeRefusal = { ok: false, error: { code: "REST_API_VALIDATION", message: "Tool call failed.", status: 422 } };
  failure = refusedByStore;
  assert.deepEqual(await call(), storeRefusal);
  failure = restApiWriteErrorAround(refusedByStore);
  assert.deepEqual(await call(), storeRefusal, "inside a write, as json-rest-api wraps it");
  for (const [thrown, status] of [
    [restApiResourceError("Cannot create relationship to non-existent shelves with id 4471", "not_found"), 404],
    [restApiResourceError("Resource not found", "not_found"), 404],
    [restApiResourceError("The shelves record these conflict keys match cannot be changed by the caller", "forbidden"), 403],
    // A conflict json-rest-api raises over a database error, whose text quotes the stored values.
    [Object.assign(restApiResourceError("Duplicate entry 'private-row-7' for key 'shelves.code'", "conflict"), { cause: { code: "ER_DUP_ENTRY", errno: 1062 } }), 409]
  ]) {
    failure = thrown;
    const answered = await call();
    assert.deepEqual(answered, { ok: false, error: { code: "REST_API_RESOURCE", message: "Tool call failed.", status } });
    assert.equal(JSON.stringify(answered).includes("shelves"), false, "never the resource type");
  }
  // An error that copies a json-rest-api error's message, as the resource runtime maps a sparse-fieldset refusal to a 400.
  failure = new AppError(400, "Unknown field 'secret' in fields[shelves]", {
    code: "JSON_API_FIELDSET_INVALID",
    cause: restApiValidationError("Unknown field 'secret' in fields[shelves]", ["fields"])
  });
  assert.deepEqual(await call(), { ok: false, error: { code: "JSON_API_FIELDSET_INVALID", message: "Tool call failed.", status: 400 } });

  // An action's own refusal from inside a write.
  failure = restApiWriteErrorAround(createValidationError({ parcels: "The parcel weights add up to 12 kg, not the 15 kg recorded." }));
  assert.deepEqual(await call(), {
    ok: false,
    error: { code: "validation_failed", message: "Validation failed. parcels: The parcel weights add up to 12 kg, not the 15 kg recorded.", status: 400 }
  });
  failure = restApiWriteErrorAround(new NotFoundError("That parcel is no longer in this shipment."));
  assert.deepEqual(await call(), { ok: false, error: { code: "not_found", message: "That parcel is no longer in this shipment.", status: 404 } });

  for (const internal of [
    Object.assign(new Error("Hook failed reading private-row 7"), { code: "HOOK_FAILED" }),
    Object.assign(new Error("Stored date private-row 7 cannot be read"), { code: "REST_API_TEMPORAL_DATA_INVALID" })
  ]) {
    for (const thrown of [internal, restApiWriteErrorAround(internal)]) {
      failure = thrown;
      assert.deepEqual(await call(), { ok: false, error: { code: internal.code, message: "Tool call failed.", status: 500 } });
    }
  }
});

test("large authorized catalogs use compact paged discovery, exact contracts, and execution checked by the action's own input", async () => {
  const executions = [];
  let clockExecution = null;
  const workspaceInput = schema({
    workspaceSlug: { type: "string", required: true },
    q: { type: "string", required: false }
  });
  const definitions = [
    action({
      id: "demo.clock.read",
      input: workspaceInput,
      extensions: {
        assistant: {
          alwaysAvailable: true
        }
      },
      execute: async (input, context) => {
        clockExecution = { input, context };
        return { ok: true };
      }
    }),
    action({
      id: "demo.books.list",
      input: workspaceInput,
      execute: async (input, context) => {
        executions.push({ input, context });
        return { ok: true };
      }
    }),
    action({ id: "demo.books.view", input: workspaceInput }),
    action({
      id: "demo.books.delete",
      permission: { require: "all", permissions: ["books.delete"] }
    }),
    action({ id: "demo.books.other-surface", surfaces: ["app"] }),
    action({ id: "demo.books.internal", channels: ["internal"] })
  ];
  const catalog = createServiceToolCatalog(createActions(definitions), {
    maxDirectTools: 1,
    discoveryPageSize: 1
  });
  const context = {
    actor: { id: "7" },
    surface: "admin",
    workspace: { slug: "library" }
  };
  const toolSet = catalog.resolveToolSet(context);

  assert.deepEqual(toolSet.tools.map((entry) => entry.name), [
    "assistant_action_search",
    "assistant_action_contract",
    "assistant_action_execute",
    "demo_clock_read"
  ]);
  const clockTool = toolSet.tools.find((entry) => entry.actionId === "demo.clock.read");
  assert.equal(clockTool.alwaysAvailable, true);
  assert.equal(clockTool.parameters.required?.includes("workspaceSlug") || false, false);
  assert.deepEqual(await catalog.executeToolCall({
    toolName: clockTool.name,
    argumentsText: "{}",
    context,
    toolSet
  }), {
    ok: true,
    result: { ok: true }
  });
  assert.deepEqual(clockExecution.input, { workspaceSlug: "library" });
  assert.equal(clockExecution.context.channel, "automation");

  const firstPage = await catalog.executeToolCall({
    toolName: "assistant_action_search",
    argumentsText: JSON.stringify({ query: "books", limit: 1 }),
    context,
    toolSet
  });
  assert.equal(firstPage.ok, true);
  assert.equal(firstPage.result.total, 2);
  assert.equal(firstPage.result.items.length, 1);
  assert.equal(Object.hasOwn(firstPage.result.items[0], "inputSchema"), false);
  assert.equal(firstPage.result.items[0].input, "q: string", "Each match says its input in one line, without the trusted workspaceSlug");
  assert.equal(typeof firstPage.result.nextCursor, "string");

  const secondPage = await catalog.executeToolCall({
    toolName: "assistant_action_search",
    argumentsText: JSON.stringify({
      query: "books",
      cursor: firstPage.result.nextCursor,
      limit: 1
    }),
    context,
    toolSet
  });
  assert.equal(secondPage.result.items.length, 1);
  assert.equal(secondPage.result.nextCursor, null);

  assert.deepEqual(await catalog.executeToolCall({
    toolName: "assistant_action_contract",
    argumentsText: JSON.stringify({ actionId: "demo.books.delete" }),
    context,
    toolSet
  }), {
    ok: false,
    error: {
      code: "assistant_action_unknown",
      message: "Action is not available.",
      status: 404
    }
  });

  const contract = await catalog.executeToolCall({
    toolName: "assistant_action_contract",
    argumentsText: JSON.stringify({ actionId: "demo.books.list", version: 1 }),
    context,
    toolSet
  });
  assert.equal(contract.ok, true);
  assert.equal(contract.result.actionId, "demo.books.list");
  assert.equal(Object.hasOwn(contract.result.inputSchema.properties, "workspaceSlug"), false);
  assert.equal(contract.result.outputSchema.properties.ok["x-json-rest-schema"].castType, "boolean");

  assert.deepEqual(await catalog.executeToolCall({
    toolName: "assistant_action_execute",
    argumentsText: JSON.stringify({
      actionId: "demo.books.list",
      version: 1,
      input: { workspaceSlug: "other", q: "octavia" }
    }),
    context,
    toolSet
  }), {
    ok: true,
    result: {
      actionId: "demo.books.list",
      version: 1,
      result: { ok: true }
    }
  });
  assert.deepEqual(executions[0].input, {
    workspaceSlug: "library",
    q: "octavia"
  });
  assert.equal(executions[0].context.channel, "automation");
});

test("an action runs without its contract read first, and input it refuses comes back with the contract to get it right", async () => {
  const executions = [];
  const catalog = createServiceToolCatalog(createActions([
    action({
      id: "demo.tariffs.update",
      kind: "command",
      input: schema({
        tariffId: { type: "string", required: true },
        amount: { type: "number", required: true },
        note: { type: "string", required: false, nullable: true }
      }, "create"),
      execute: async (input) => { executions.push(input); return { ok: true }; }
    }),
    action({ id: "demo.tariffs.list" })
  ]), { maxDirectTools: 0 });
  const context = { actor: { id: "7" }, surface: "admin" };
  const toolSet = catalog.resolveToolSet(context);
  const call = (toolName, payload) => catalog.executeToolCall({ toolName, argumentsText: JSON.stringify(payload), context, toolSet });

  const search = await call("assistant_action_search", { query: "tariffs update" });
  assert.deepEqual(search.result.items.map(item => [item.actionId, item.input]),
    [["demo.tariffs.update", "tariffId: string (required), amount: number (required), note: string or null"]]);

  assert.deepEqual(await call("assistant_action_execute", { actionId: "demo.tariffs.update", input: { tariffId: "t1", amount: 12 } }),
    { ok: true, result: { actionId: "demo.tariffs.update", version: 1, result: { ok: true } } });
  assert.deepEqual(executions, [{ tariffId: "t1", amount: 12 }], "No contract read was needed for input the model already knew");

  const refused = await call("assistant_action_execute", { actionId: "demo.tariffs.update", input: { tariffId: "t1" } });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "ACTION_VALIDATION_FAILED");
  assert.match(refused.error.message, /amount/u);
  const contract = await call("assistant_action_contract", { actionId: "demo.tariffs.update" });
  assert.deepEqual(refused.error.contract, contract.result, "The refusal carries the contract the next call needs");
  assert.equal(executions.length, 1, "Refused input never runs the action");

  const unknown = await call("assistant_action_execute", { actionId: "demo.tariffs.missing", input: {} });
  assert.equal(unknown.error.code, "assistant_action_unknown");
  assert.equal(Object.hasOwn(unknown.error, "contract"), false);
});

test("operation search and unfiltered browsing discover collections despite different user terminology", async () => {
  const catalog = createServiceToolCatalog(createActions([
    action({ id: "library.books.list", extensions: { assistant: { description: "List books." } } }),
    action({ id: "warehouse.assets.list", extensions: { assistant: { description: "List assets." } } }),
    action({ id: "warehouse.assets.view" }),
    action({ id: "private.assets.list", permission: { require: "all", permissions: ["private.read"] } })
  ]), { maxDirectTools: 1 });
  const context = { actor: { id: "7" }, surface: "admin" };
  const toolSet = catalog.resolveToolSet(context);
  const searchTool = catalog.toOpenAiToolSchema(toolSet.tools[0]);
  assert.match(searchTool.function.description, /Search before claiming a capability is unavailable/u);
  assert.match(searchTool.function.parameters.properties.query.description, /every word must match/u);
  assert.match(searchTool.function.parameters.properties.query.description, /Omit query to browse/u);

  const missedSearch = await catalog.executeToolCall({
    toolName: "assistant_action_search",
    argumentsText: JSON.stringify({ query: "vehicles" }),
    context,
    toolSet
  });
  assert.deepEqual(missedSearch, { ok: true, result: { items: [], nextCursor: null, total: 0 } });

  const collectionSearch = await catalog.executeToolCall({
    toolName: "assistant_action_search",
    argumentsText: JSON.stringify({ query: "list" }),
    context,
    toolSet
  });
  assert.equal(collectionSearch.ok, true);
  assert.deepEqual(collectionSearch.result.items.map((item) => item.actionId), [
    "library.books.list", "warehouse.assets.list"
  ]);

  const browsedActions = [];
  let cursor;
  do {
    const page = await catalog.executeToolCall({
      toolName: "assistant_action_search",
      argumentsText: JSON.stringify({ limit: 1, ...(cursor ? { cursor } : {}) }),
      context,
      toolSet
    });
    assert.equal(page.ok, true);
    assert.equal(page.result.total, 3);
    browsedActions.push(...page.result.items.map((item) => item.actionId));
    cursor = page.result.nextCursor;
  } while (cursor);
  assert.deepEqual(browsedActions, ["library.books.list", "warehouse.assets.list", "warehouse.assets.view"]);
});

test("discovery mode bounds authorized always-available tools", () => {
  const definitions = Array.from({ length: 10 }, (_, index) => action({
    id: `demo.clock-${String(index + 1).padStart(2, "0")}.read`,
    extensions: {
      assistant: {
        alwaysAvailable: true
      }
    }
  }));
  definitions.push(action({
    id: "demo.clock-denied.read",
    permission: { require: "all", permissions: ["clock.read"] },
    extensions: {
      assistant: {
        alwaysAvailable: true
      }
    }
  }));

  const toolSet = createServiceToolCatalog(createActions(definitions), {
    maxDirectTools: 0
  }).resolveToolSet({ actor: { id: "7" }, surface: "admin" });

  assert.deepEqual(toolSet.tools.slice(0, 3).map((entry) => entry.name), [
    "assistant_action_search",
    "assistant_action_contract",
    "assistant_action_execute"
  ]);
  assert.equal(toolSet.tools.length, 11);
  assert.deepEqual(
    toolSet.tools.slice(3).map((entry) => entry.actionId),
    definitions.slice(0, 8).map((entry) => entry.id)
  );
  assert.equal(toolSet.tools.some((entry) => entry.actionId === "demo.clock-denied.read"), false);

  const roomy = createServiceToolCatalog(createActions(definitions), { maxDirectTools: 0, maxAlwaysAvailableTools: 10 });
  assert.deepEqual(roomy.resolveToolSet({ actor: { id: "7" }, surface: "admin" }).tools.slice(3).map((entry) => entry.actionId),
    definitions.slice(0, 10).map((entry) => entry.id), "A surface can offer more actions beside discovery");
});

// A surface's slots (maxAlwaysAvailableTools) only say which actions are listed beside discovery: one with more
// always-available actions starts, lists the priority ones first and the rest by id, so its prompt stays the same
// byte for byte, and its other actions stay reachable through discovery's search and execute.
test("always-available actions beyond a surface's slots stay reachable through discovery, priority ones listed first, in a stable order", async () => {
  const ran = [];
  const definitions = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].map((letter) => action({
    id: `demo.inbox-${letter}.read`,
    extensions: { assistant: { alwaysAvailable: true } },
    execute: async () => { ran.push(letter); return { ok: true }; }
  }));
  definitions.push(action({ id: "demo.urgent.read", extensions: { assistant: { alwaysAvailable: true, priority: true } } }));
  const listed = (registered) => createServiceToolCatalog(createActions(registered), { maxDirectTools: 0 })
    .resolveToolSet({ actor: { id: "7" }, surface: "admin" }).tools.slice(3).map((entry) => entry.actionId);
  const expected = ["demo.urgent.read", ...["a", "b", "c", "d", "e", "f", "g"].map((letter) => `demo.inbox-${letter}.read`)];
  assert.deepEqual(listed(definitions), expected, "The priority action, then the rest by id, in 8 slots");
  assert.deepEqual(listed([...definitions].reverse()), expected, "The same, whatever order the actions were registered in");

  const catalog = createServiceToolCatalog(createActions(definitions), { maxDirectTools: 0 });
  const context = { actor: { id: "7" }, surface: "admin" };
  const toolSet = catalog.resolveToolSet(context);
  assert.deepEqual(catalog.discoveryOnlyActions("admin"), ["demo.inbox-h.read", "demo.inbox-i.read", "demo.inbox-j.read"]);
  const search = await catalog.executeToolCall({ toolName: "assistant_action_search",
    argumentsText: JSON.stringify({ query: "inbox-j" }), context, toolSet });
  assert.ok(search.result.items.some((item) => item.actionId === "demo.inbox-j.read"), "Discovery finds an action beyond the slots");
  const run = await catalog.executeToolCall({ toolName: "assistant_action_execute",
    argumentsText: JSON.stringify({ actionId: "demo.inbox-j.read", version: 1, input: {} }), context, toolSet });
  assert.equal(run.ok, true);
  assert.deepEqual(ran, ["j"]);
  assert.throws(() => createServiceToolCatalog(createActions(definitions), { maxAlwaysAvailableTools: 0 }),
    { message: "maxAlwaysAvailableTools must be a whole number from 1 to 100." });
});

test("discovery pages stay within configured bounds, and a contract or result over the limit comes cut, not refused", async () => {
  const definitions = Array.from({ length: 25 }, (_, index) => action({
    id: `demo.items.action-${String(index + 1).padStart(2, "0")}`
  }));
  const discoveryCatalog = createServiceToolCatalog(createActions(definitions), {
    maxDirectTools: 1
  });
  const context = { actor: { id: "7" }, surface: "admin" };
  const discoveryToolSet = discoveryCatalog.resolveToolSet(context);
  const page = await discoveryCatalog.executeToolCall({
    toolName: "assistant_action_search",
    argumentsText: JSON.stringify({ limit: 100 }),
    context,
    toolSet: discoveryToolSet
  });
  assert.equal(page.ok, true);
  assert.equal(page.result.items.length, 20);
  assert.equal(typeof page.result.nextCursor, "string");

  const largeContractFields = Object.fromEntries(
    Array.from({ length: 30 }, (_, index) => [
      `field${index}`,
      { type: "string", required: false, description: "x".repeat(40) }
    ])
  );
  const contractCatalog = createServiceToolCatalog(createActions([action({
    id: "demo.large.contract",
    input: schema(largeContractFields)
  })]), {
    maxDirectTools: 0,
    maxToolResultBytes: 500
  });
  const contractToolSet = contractCatalog.resolveToolSet(context);
  const contract = await contractCatalog.executeToolCall({
    toolName: "assistant_action_contract",
    argumentsText: JSON.stringify({ actionId: "demo.large.contract" }),
    context,
    toolSet: contractToolSet
  });
  assert.equal(contract.ok, true);
  assert.equal(contract.result.toolResultPart.offset, 0);
  assert.equal(typeof contract.result.toolResultPart.resultId, "string");
  assert.ok(Buffer.byteLength(JSON.stringify(contract.result)) <= 500);

  const resultCatalog = createServiceToolCatalog(createActions([action({
    id: "demo.large.read",
    output: schema({ value: { type: "string", required: true } }, "replace"),
    execute: async () => ({ value: "x".repeat(1000) })
  })]), {
    maxToolResultBytes: 600
  });
  const resultToolSet = resultCatalog.resolveToolSet(context);
  const cut = await resultCatalog.executeToolCall({
    toolName: resultToolSet.tools[0].name,
    context,
    toolSet: resultToolSet
  });
  assert.equal(cut.ok, true);
  assert.equal(cut.result.toolResultPart.total, JSON.stringify({ value: "x".repeat(1000) }).length);
  assert.equal(JSON.stringify({ value: "x".repeat(1000) }).startsWith(cut.result.toolResultPart.text), true);
  assert.ok(Buffer.byteLength(JSON.stringify(cut.result)) <= 600);
});

test("each tool set carries its catalog's size limits for the calls made with it", () => {
  const context = { actor: { id: "7" }, surface: "admin" };
  const actions = createActions([action()]);
  const large = createServiceToolCatalog(actions, { maxToolArgumentBytes: 64 * 1024 });
  assert.deepEqual(large.resolveToolSet(context).limits, { maxToolArgumentBytes: 64 * 1024, maxToolResultBytes: 48 * 1024 });
  assert.equal(large.resolveToolSet(context, { discoveryOnly: true }).limits, large.limits);
  assert.equal(createServiceToolCatalog(actions).resolveToolSet(context).limits.maxToolArgumentBytes, 32 * 1024);
});

test("assistant tools reject unknown tools and return safe action failures", async () => {
  const actions = createActions([action({
    execute: async () => {
      const error = new Error("Database exploded with secret detail.");
      error.statusCode = 500;
      error.code = "DATABASE_FAILED";
      throw error;
    }
  })]);
  const catalog = createServiceToolCatalog(actions);
  const context = { actor: { id: "7" }, surface: "admin" };
  const toolSet = catalog.resolveToolSet(context);

  assert.deepEqual(await catalog.executeToolCall({ toolName: "missing", context, toolSet }), {
    ok: false,
    error: { code: "assistant_tool_unknown", message: "Unknown tool." }
  });
  assert.deepEqual(await catalog.executeToolCall({
    toolName: toolSet.tools[0].name,
    context,
    toolSet
  }), {
    ok: false,
    error: { code: "DATABASE_FAILED", message: "Tool call failed.", status: 500, changedNothing: true }
  });
});

test("malformed tool arguments fail without running the action", async () => {
  let executions = 0;
  const actions = createActions([action({
    kind: "command",
    input: schema({ title: { type: "string" } }),
    execute: async () => {
      executions += 1;
      return { ok: true };
    }
  })]);
  const catalog = createServiceToolCatalog(actions);
  const context = { actor: { id: "7" }, surface: "admin" };
  const toolSet = catalog.resolveToolSet(context);
  const toolName = toolSet.tools[0].name;

  for (const argumentsText of ['{"title":"x"', "[]", '"x"', "null", "7"]) {
    assert.deepEqual(await catalog.executeToolCall({ toolName, context, toolSet, argumentsText }), {
      ok: false,
      error: { code: "assistant_tool_arguments_invalid", message: "Tool arguments must be a JSON object.", status: 400 }
    }, argumentsText);
  }
  assert.equal(executions, 0);

  assert.equal((await catalog.executeToolCall({ toolName, context, toolSet, argumentsText: "  " })).ok, true);
  assert.equal(executions, 1);
});

test("tool arguments over the catalogue's byte limit are refused before they are read or run", async () => {
  let executions = 0;
  const catalog = createServiceToolCatalog(createActions([action({
    kind: "command",
    input: schema({ title: { type: "string" } }),
    execute: async () => {
      executions += 1;
      return { ok: true };
    }
  })]), { maxToolArgumentBytes: 16 });
  const context = { actor: { id: "7" }, surface: "admin" };
  const toolSet = catalog.resolveToolSet(context);
  const toolName = toolSet.tools[0].name;
  const atLimit = JSON.stringify({ title: "é".repeat(2) });
  assert.equal(Buffer.byteLength(atLimit), 16);
  assert.deepEqual(await catalog.executeToolCall({ toolName, context, toolSet, argumentsText: atLimit }), { ok: true, result: { ok: true } });
  const refusal = {
    ok: false,
    error: {
      code: "assistant_tool_arguments_too_large",
      message: "Tool arguments exceed the assistant size limit. Narrow the request and try again.",
      status: 413
    }
  };
  assert.deepEqual(await catalog.executeToolCall({ toolName, context, toolSet, argumentsText: JSON.stringify({ title: "é".repeat(3) }) }), refusal);
  assert.deepEqual(await catalog.executeToolCall({ toolName, context, toolSet, argumentsText: `{"title":"${"x".repeat(20)}"` }), refusal,
    "the size is checked before the JSON is read");
  assert.equal(executions, 1);
});

test("an action search cursor made for another query, or malformed, is refused", async () => {
  const catalog = createServiceToolCatalog(createActions([
    action({ id: "demo.books.list" }),
    action({ id: "demo.books.view" }),
    action({ id: "demo.authors.list" })
  ]), { maxDirectTools: 0, discoveryPageSize: 1 });
  const context = { actor: { id: "7" }, surface: "admin" };
  const toolSet = catalog.resolveToolSet(context);
  const search = argumentsText => catalog.executeToolCall({ toolName: "assistant_action_search", argumentsText: JSON.stringify(argumentsText), context, toolSet });
  const first = await search({ query: "Books" });
  assert.equal(first.ok, true);
  const cursor = first.result.nextCursor;
  assert.equal((await search({ query: " books ", cursor })).ok, true, "the cursor holds for the same query, normalised");

  const refusal = {
    ok: false,
    error: { code: "assistant_action_cursor_invalid", message: "Action search cursor is invalid for this query.", status: 400 }
  };
  const encoded = value => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  for (const [arguments_, reason] of [
    [{ query: "authors", cursor }, "another query"],
    [{ cursor }, "no query"],
    [{ query: "books", cursor: "not-a-cursor" }, "not base64 JSON"],
    [{ query: "books", cursor: encoded({ v: 2, offset: 1, query: "books" }) }, "another version"],
    [{ query: "books", cursor: encoded({ v: 1, offset: -1, query: "books" }) }, "a negative offset"],
    [{ query: "books", cursor: encoded({ v: 1, offset: 1.5, query: "books" }) }, "a fractional offset"]
  ]) {
    assert.deepEqual(await search(arguments_), refusal, reason);
  }
});

test("a catalogue needs the action runtime, and a policy that is a function", () => {
  const actions = createActions([action()]);
  for (const runtime of [undefined, {}, { listDefinitions() {} }, { execute() {} }]) {
    assert.throws(() => createServiceToolCatalog(runtime), { name: "TypeError", message: "createServiceToolCatalog requires runtime.actions." });
  }
  for (const isActionAvailable of [true, null, "yes", {}]) {
    assert.throws(() => createServiceToolCatalog(actions, { isActionAvailable }),
      { name: "TypeError", message: "isActionAvailable must be a synchronous action policy." }, String(isActionAvailable));
  }
  assert.doesNotThrow(() => createServiceToolCatalog(actions, { isActionAvailable: () => true }));
});

test("wildcard and empty surfaces match named surfaces without bypassing permissions", async () => {
  for (const [surfaces, allowed] of [
    [["*"], ["admin", "app", "console", "custom"]],
    [["admin"], ["admin"]],
    [["admin", "console"], ["admin", "console"]]
  ]) {
    const catalog = createServiceToolCatalog(createActions([action({
      surfaces, permission: { require: "all", permissions: ["books.read"] }
    })]));
    for (const surface of ["admin", "app", "console", "custom"]) {
      const context = { actor: { id: "7" }, surface, permissions: ["books.read"] };
      const toolSet = catalog.resolveToolSet(context);
      assert.deepEqual(toolSet.tools.map((entry) => entry.name),
        allowed.includes(surface) ? ["demo_books_list", "assistant_result_read"] : []);
      assert.equal(catalog.resolveToolSet({ ...context, permissions: [] }).tools.length, 0);
      if (toolSet.tools.length) {
        const denied = await catalog.executeToolCall({ toolName: toolSet.tools[0].name, toolSet,
          context: { ...context, permissions: [] } });
        assert.deepEqual(denied, { ok: false, error: { code: "assistant_action_unknown", message: "Action is not available.", status: 404 } });
      }
    }
  }
});

test("explicit assistant exclusion wins over otherwise valid contracts", async () => {
  let executed = false;
  const catalog = createServiceToolCatalog(createActions([action({
    extensions: { assistant: { exclude: "Use the authenticated password form." } },
    execute: async () => { executed = true; return { ok: true }; }
  })]));
  const context = { actor: { id: "7" }, surface: "admin" };
  const toolSet = catalog.resolveToolSet(context);
  assert.equal(toolSet.tools.length, 0);
  const result = await catalog.executeToolCall({ toolName: "demo_books_list", argumentsText: "{}", context, toolSet });
  assert.deepEqual(result, { ok: false, error: { code: "assistant_tool_unknown", message: "Unknown tool." } });
  assert.equal(executed, false);

  // Discovery neither lists the excluded action nor runs it; a second action keeps the discovery tools offered.
  const discovering = createServiceToolCatalog(createActions([action({
    extensions: { assistant: { exclude: "Use the authenticated password form." } },
    execute: async () => { executed = true; return { ok: true }; }
  }), action({ id: "demo.books.read" })]), { maxDirectTools: 0 });
  const discoverySet = discovering.resolveToolSet(context);
  const discover = (toolName, input) => discovering.executeToolCall({ toolName, argumentsText: JSON.stringify(input), context, toolSet: discoverySet });
  assert.deepEqual((await discover("assistant_action_search", {})).result.items.map(item => item.actionId), ["demo.books.read"]);
  const unavailable = { ok: false, error: { code: "assistant_action_unknown", message: "Action is not available.", status: 404 } };
  assert.deepEqual(await discover("assistant_action_contract", { actionId: "demo.books.list" }), unavailable);
  assert.deepEqual(await discover("assistant_action_execute", { actionId: "demo.books.list", version: 1, input: {} }), unavailable);
  assert.equal(executed, false);
});


test("catalogue retains unrestricted matching for externally supplied empty surface metadata", () => {
  // The kernel disallows registering an empty list, but catalogue adapters historically accept it.
  const catalog = createServiceToolCatalog({
    listDefinitions: () => [action({ surfaces: [] })],
    execute: async () => ({ ok: true })
  });
  for (const surface of ["admin", "app", "console", "custom"]) {
    assert.deepEqual(catalog.resolveToolSet({ actor: { id: "7" }, surface }).tools.map((entry) => entry.name),
      ["demo_books_list", "assistant_result_read"]);
    assert.equal(catalog.resolveToolSet({ surface }).tools.length, 0);
  }
});

test("synchronous failure observers preserve thrown identity and exclude unknown descriptors", async () => {
  const originalFailure = Object.assign(new Error("Private database failure"), { statusCode: 500, code: "DATABASE_FAILED" });
  const observerFailure = new Error("Observer stopped this tool call");
  let executions = 0;
  const actions = createActions([action({
    execute: async () => { executions++; throw originalFailure; }
  })]);
  const catalog = createServiceToolCatalog(actions);
  const context = { actor: { id: "7" }, surface: "admin" };
  const toolSet = catalog.resolveToolSet(context);
  const failures = [];
  const onFailure = error => { failures.push(error); throw observerFailure; };
  assert.deepEqual(await catalog.executeToolCall({ toolName: "missing", context, toolSet, onFailure }), {
    ok: false,
    error: { code: "assistant_tool_unknown", message: "Unknown tool." }
  });
  assert.deepEqual(failures, [], "unknown exposed descriptors return before the failure observer");
  assert.equal(executions, 0);
  await assert.rejects(catalog.executeToolCall({ toolName: toolSet.tools[0].name, context, toolSet, onFailure }),
    error => error === observerFailure);
  assert.equal(failures.length, 1);
  assert.equal(failures[0], originalFailure, "the callback receives the exact caught application error");
  assert.equal(executions, 1);
  assert.deepEqual(await catalog.executeToolCall({ toolName: toolSet.tools[0].name, context, toolSet }), {
    ok: false,
    error: { code: "DATABASE_FAILED", message: "Tool call failed.", status: 500, changedNothing: true }
  });
  assert.equal(executions, 2);
  assert.equal(failures.length, 1, "no-callback safe failure conversion keeps its original behavior");
});

test("unsaved actions say so, are offered directly only to a caller that keeps them, run unlogged and are never discoverable", async () => {
  const runs = [];
  const run = (actionId) => async (_input, context) => {
    runs.push({ actionId, logged: isExecutionLogged(context) });
    return { ok: true };
  };
  const definitions = [
    action({ id: "demo.surveys.open", execute: run("demo.surveys.open"),
      extensions: { assistant: { unsaved: true, description: "List the surveys open to this person." } } }),
    action({ id: "demo.books.list", execute: run("demo.books.list") })
  ];
  const context = { actor: { id: "7" }, surface: "admin" };
  const catalog = createServiceToolCatalog(createActions(definitions));
  const discoveryNames = ["assistant_action_search", "assistant_action_contract", "assistant_action_execute"];
  const call = (toolSet, toolName, payload = {}) => catalog.executeToolCall({ toolName, argumentsText: JSON.stringify(payload), context, toolSet });

  const offered = catalog.resolveToolSet(context, { offerUnsaved: true });
  const privateTool = offered.tools.find((entry) => entry.actionId === "demo.surveys.open");
  assert.equal(privateTool.unsaved, true, "The catalogue says the tool is unsaved, so an app test can assert it");
  assert.equal(offered.tools.find((entry) => entry.actionId === "demo.books.list").unsaved, false);
  assert.equal(privateTool.description,
    "List the surveys open to this person. Private: its call and result are kept only for this reply, so call it again when a later message needs them.");
  assert.deepEqual(offered.withheld, []);
  assert.deepEqual(await call(offered, privateTool.name), { ok: true, result: { ok: true } });
  assert.deepEqual(await call(offered, "demo_books_list"), { ok: true, result: { ok: true } });
  assert.deepEqual(runs.splice(0), [{ actionId: "demo.surveys.open", logged: false }, { actionId: "demo.books.list", logged: true }],
    "Only the unsaved action's execution is marked unlogged");

  const notKept = catalog.resolveToolSet(context);
  assert.deepEqual(notKept.tools.map((entry) => entry.actionId ?? entry.name), ["demo.books.list", "assistant_result_read"]);
  assert.deepEqual(notKept.withheld, [{ name: privateTool.name, actionId: "demo.surveys.open",
    reason: "This assistant does not keep unsaved tool calls out of what it saves, so it is not offered here." }]);
  assert.equal(catalog.resolveToolSet(context, { unsavedRefusal: "This host saves its own history." }).withheld[0].reason,
    "This host saves its own history.", "A caller names its own reason");
  assert.equal((await call(notKept, privateTool.name)).error.code, "assistant_tool_unknown");
  assert.equal((await catalog.executeToolCall({ toolName: privateTool.name, argumentsText: "{}", context })).error.code,
    "assistant_tool_unknown", "A call without a tool set never reaches it");

  const discovery = catalog.resolveToolSet(context, { discoveryOnly: true, offerUnsaved: true });
  assert.deepEqual(discovery.tools.map((entry) => entry.name), discoveryNames);
  assert.equal(discovery.withheld[0].reason, "Only the discovery tools are offered here, and an unsaved action is never discoverable.");
  const found = await call(discovery, "assistant_action_search", { query: "surveys" });
  assert.equal(found.result.total, 0);
  assert.equal(JSON.stringify((await call(discovery, "assistant_action_search", {})).result).includes("surveys"), false);
  assert.equal((await call(discovery, "assistant_action_contract", { actionId: "demo.surveys.open", version: 1 })).error.code, "assistant_action_unknown");
  assert.equal((await call(discovery, "assistant_action_execute", { actionId: "demo.surveys.open", version: 1, input: {} })).ok, false);
  assert.deepEqual(runs, [], "Discovery never runs an unsaved action");

  const crowded = createServiceToolCatalog(createActions(definitions), { maxDirectTools: 1 });
  assert.deepEqual(crowded.resolveToolSet(context, { offerUnsaved: true }).tools.map((entry) => entry.name), [...discoveryNames, privateTool.name],
    "Beside discovery an unsaved action is offered directly");
  assert.deepEqual(crowded.resolveToolSet(context).tools.map((entry) => entry.name), ["demo_books_list", "assistant_result_read"],
    "A withheld action does not tip a caller into discovery");
  const many = createServiceToolCatalog(createActions(Array.from({ length: 9 }, (_, index) => action({
    id: `demo.private-${index + 1}.read`, extensions: { assistant: { unsaved: true } } }))), { maxDirectTools: 0 });
  // Discovery never finds an unsaved action, so the slots never hold one back: all nine are offered directly.
  const bounded = many.resolveToolSet(context, { offerUnsaved: true });
  assert.equal(bounded.tools.length, discoveryNames.length + 9);
  assert.deepEqual(bounded.withheld, []);

  const misdeclared = createServiceToolCatalog(createActions([action({ id: "demo.surveys.open", extensions: { assistant: { unsaved: "yes" } } })]));
  assert.throws(() => misdeclared.resolveToolSet(context), {
    name: "TypeError",
    message: 'Action "demo.surveys.open" sets extensions.assistant.unsaved to "yes": it must be true or false.'
  }, "A malformed declaration stops the catalogue instead of dropping the action");
  assert.throws(() => catalog.resolveToolSet(context, { offerUnsaved: "yes" }), /offerUnsaved must be a boolean/);
});

test("a wrong transformResult or a legacy assistantTool field stops the catalogue instead of dropping the action", () => {
  const actor = { actor: { id: "7" }, surface: "admin" };
  const wrongTransform = createServiceToolCatalog(createActions([action({ id: "demo.surveys.list", extensions: { assistant: { transformResult: "x" } } })]));
  assert.throws(() => wrongTransform.resolveToolSet(actor), {
    name: "TypeError",
    message: 'Action "demo.surveys.list" sets extensions.assistant.transformResult, which must be a function when provided.'
  });
  // The kernel's action catalogue drops unknown fields, so a runtime that lists raw definitions brings this one.
  const legacy = createServiceToolCatalog({ listDefinitions: () => [{ ...action({ id: "demo.surveys.read" }), assistantTool: {} }], execute: async () => ({}) });
  assert.throws(() => legacy.resolveToolSet(actor), /"demo\.surveys\.read" assistantTool is not supported\. Use extensions\.assistant instead\./u);
});

test("a tool call's server fault is logged with its tool, action and error, though the model is told only that it failed; a refusal is not", async () => {
  let failure = null;
  const actions = createActions([action({ execute: async () => { throw failure; } })]);
  const logged = [];
  const logger = { error: (fields, message) => logged.push({ fields, message }), warn() {}, info() {}, debug() {} };
  const catalog = createServiceToolCatalog(actions, { logger });
  const context = { actor: { id: "7" }, surface: "admin" };
  const toolSet = catalog.resolveToolSet(context);
  const call = () => catalog.executeToolCall({ toolName: "demo_books_list", argumentsText: "{}", context, toolSet });

  failure = new TypeError("Cannot read properties of undefined (reading 'type')");
  // A failed query changed nothing, so the turn goes on (#507).
  assert.deepEqual(await call(), { ok: false, error: { code: "assistant_tool_failed", message: "Tool call failed.", status: 500, changedNothing: true } });
  assert.equal(logged.length, 1);
  assert.equal(logged[0].message, "Assistant tool call failed");
  assert.equal(logged[0].fields.tool, "demo_books_list");
  assert.equal(logged[0].fields.actionId, "demo.books.list");
  assert.equal(logged[0].fields.status, 500);
  assert.equal(logged[0].fields.err, failure, "the error itself, with its stack");

  failure = new NotFoundError("Not found.");
  await call();
  assert.equal(logged.length, 1, "a refusal is the action's answer, not a fault");

  // Without a logger, the catalogue still answers as before.
  const silent = createServiceToolCatalog(actions);
  failure = new TypeError("boom");
  assert.equal((await silent.executeToolCall({ toolName: "demo_books_list", argumentsText: "{}", context, toolSet: silent.resolveToolSet(context) })).error.status, 500);
});
