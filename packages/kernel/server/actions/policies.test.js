import assert from "node:assert/strict";
import test from "node:test";
import { createSchema } from "json-rest-schema";

import { resolveActorId, resolveAuditActorId } from "./actionContributorHelpers.js";
import {
  ensureActionPermissionAllowed,
  ensureActionSurfaceAllowed,
  normalizeActionInput,
  normalizeActionOutput
} from "./policies.js";

test("plain json-rest-schema action schemas validate input without reshaping it", async () => {
  const definition = {
    id: "tests.schema",
    version: 1,
    input: {
      schema: createSchema({
        workspaceSlug: {
          type: "string",
          required: true,
          minLength: 1
        }
      }),
      mode: "replace"
    }
  };

  const result = await normalizeActionInput(definition, { workspaceSlug: "  ACME  " });
  assert.deepEqual(result, { workspaceSlug: "ACME" });
});

test("json-rest-schema input validation surfaces plain field keys", async () => {
  const definition = {
    id: "tests.schema.errors",
    version: 1,
    input: {
      schema: createSchema({
        name: {
          type: "string",
          required: true,
          maxLength: 1
        }
      }),
      mode: "replace"
    }
  };

  await assert.rejects(
    () => normalizeActionInput(definition, { name: "too long" }),
    (error) => {
      assert.equal(error.code, "ACTION_VALIDATION_FAILED");
      assert.deepEqual(error.details?.fieldErrors, { name: "Use no more than 1 character." });
      return true;
    }
  );
});

test("action output validation preserves valid json-rest-schema output", async () => {
  const definition = {
    id: "tests.output",
    version: 1,
    output: {
      schema: createSchema({
        ok: {
          type: "boolean",
          required: true
        }
      }),
      mode: "replace"
    }
  };

  await assert.rejects(
    () => normalizeActionOutput(definition, { ok: 2 }),
    (error) => error.message === "Action output validation failed." && error.code === undefined && Boolean(error.cause)
  );

  const result = await normalizeActionOutput(definition, { ok: true });
  assert.deepEqual(result, { ok: true });
});

test("a patch-mode action input accepts a partial input, without its required fields", async () => {
  const definition = {
    id: "tests.json-rest-schema",
    version: 1,
    input: {
      schema: createSchema({
        name: {
          type: "string",
          required: true,
          minLength: 1,
          messages: {
            minLength: "Name is required."
          }
        }
      }),
      mode: "patch"
    }
  };

  assert.deepEqual(await normalizeActionInput(definition, {}), {});
  await assert.rejects(
    () => normalizeActionInput({ ...definition, input: { ...definition.input, mode: "replace" } }, {}),
    (error) => error.code === "ACTION_VALIDATION_FAILED" && Object.keys(error.details?.fieldErrors || {}).join() === "name"
  );
});

test("json-rest-schema action validators surface field errors", async () => {
  const definition = {
    id: "tests.json-rest-schema.errors",
    version: 1,
    input: {
      schema: createSchema({
        name: {
          type: "string",
          required: true,
          minLength: 1,
          messages: {
            minLength: "Name is required."
          }
        }
      }),
      mode: "patch"
    }
  };

  await assert.rejects(
    () => normalizeActionInput(definition, { name: "   " }),
    (error) => {
      assert.equal(error.code, "ACTION_VALIDATION_FAILED");
      assert.equal(error.details?.fieldErrors?.name, "Name is required.");
      return true;
    }
  );
});

test("action permission denies unauthenticated access when required", () => {
  assert.throws(
    () =>
      ensureActionPermissionAllowed(
        {
          id: "tests.secure",
          permission: {
            require: "authenticated"
          }
        },
        {
          permissions: []
        }
      ),
    (error) => error?.statusCode === 401 && error?.code === "ACTION_AUTHENTICATION_REQUIRED"
  );
});

test("action permission reads the request's user when the context has no actor", () => {
  assert.doesNotThrow(() => ensureActionPermissionAllowed(
    {
      id: "tests.secure",
      permission: {
        require: "authenticated"
      }
    },
    {
      permissions: [],
      requestMeta: { request: { user: { id: 5 } } }
    }
  ));
});

test("action permission refuses a context that names only whom work is done for, which audit fields still record", () => {
  // Background work done for user 5 is not signed in as user 5.
  const context = { permissions: [], onBehalfOf: { id: 5 } };
  assert.throws(
    () => ensureActionPermissionAllowed({ id: "tests.secure", permission: { require: "authenticated" } }, context),
    (error) => error?.statusCode === 401 && error?.code === "ACTION_AUTHENTICATION_REQUIRED"
  );
  assert.equal(resolveActorId(context), null);
  assert.equal(resolveAuditActorId(context), "5");
  assert.equal(resolveAuditActorId({ actor: { id: 7 }, onBehalfOf: { id: 5 } }), "7", "A signed-in user is who a write is made for");
  assert.equal(resolveAuditActorId({}), null);
});

test("action permission enforces required permissions", () => {
  assert.throws(
    () =>
      ensureActionPermissionAllowed(
        {
          id: "tests.secure.perm",
          permission: {
            require: "all",
            permissions: ["workspace.settings.update"]
          }
        },
        {
          actor: {
            id: 7
          },
          permissions: ["workspace.settings.view"]
        }
      ),
    (error) => error?.statusCode === 403 && error?.code === "ACTION_PERMISSION_DENIED"
  );

  assert.doesNotThrow(() =>
    ensureActionPermissionAllowed(
      {
        id: "tests.secure.perm",
        permission: {
          require: "all",
          permissions: ["workspace.settings.update"]
        }
      },
      {
        actor: {
          id: 7
        },
        permissions: ["workspace.settings.update"]
      }
    )
  );

  assert.doesNotThrow(() =>
    ensureActionPermissionAllowed(
      {
        id: "tests.secure.perm",
        permission: {
          require: "all",
          permissions: ["workspace.settings.update"]
        }
      },
      {
        actor: {
          id: 7
        },
        permissions: ["workspace.settings.*"]
      }
    )
  );

  assert.doesNotThrow(() =>
    ensureActionPermissionAllowed(
      {
        id: "tests.secure.perm",
        permission: {
          require: "all",
          permissions: ["workspace.settings.update"]
        }
      },
      {
        actor: {
          id: "user-7"
        },
        permissions: ["workspace.settings.update"]
      }
    )
  );
});

test("an action declared for every surface runs on any surface, or none", () => {
  const definition = { id: "tests.anywhere", surfaces: ["*"] };
  for (const surface of ["app", "admin", "", undefined]) {
    assert.doesNotThrow(() => ensureActionSurfaceAllowed(definition, { surface }), String(surface));
  }
  assert.throws(
    () => ensureActionSurfaceAllowed({ id: "tests.app-only", surfaces: ["app"] }, { surface: "admin" }),
    { statusCode: 403, code: "ACTION_SURFACE_FORBIDDEN", details: { actionId: "tests.app-only", surface: "admin" } }
  );
});

test("an action permission's own message and code replace the default refusals", () => {
  const definition = {
    id: "tests.billing",
    permission: {
      require: "all",
      permissions: ["billing.manage"],
      message: "Ask a billing admin.",
      code: "BILLING_ADMIN_REQUIRED"
    }
  };
  assert.throws(
    () => ensureActionPermissionAllowed(definition, { permissions: [] }),
    { statusCode: 401, message: "Ask a billing admin.", code: "BILLING_ADMIN_REQUIRED", details: { actionId: "tests.billing" } }
  );
  assert.throws(
    () => ensureActionPermissionAllowed(definition, { actor: { id: 7 }, permissions: ["billing.view"] }),
    { statusCode: 403, message: "Ask a billing admin.", code: "BILLING_ADMIN_REQUIRED" }
  );
  assert.throws(
    () => ensureActionPermissionAllowed({ id: "tests.billing", permission: { require: "authenticated" } }, {}),
    { statusCode: 401, message: "Authentication required.", code: "ACTION_AUTHENTICATION_REQUIRED" }
  );
});
