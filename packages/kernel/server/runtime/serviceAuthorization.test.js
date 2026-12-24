import assert from "node:assert/strict";
import test from "node:test";
import { requireAuth } from "./serviceAuthorization.js";

test("requireAuth allows public mode without actor", () => {
  assert.doesNotThrow(() =>
    requireAuth(
      {
        context: {}
      },
      {
        require: "none"
      }
    )
  );
});

test("requireAuth accepts actor context", () => {
  const actor = requireAuth({
    context: {
      actor: {
        id: 7
      }
    }
  });

  assert.equal(actor.id, "7");
});

test("requireAuth accepts non-numeric actor ids", () => {
  const actor = requireAuth({
    context: {
      actor: {
        id: "user-7"
      }
    }
  });

  assert.equal(actor.id, "user-7");
});

test("requireAuth throws when actor is missing", () => {
  assert.throws(
    () => requireAuth({ context: {} }),
    (error) => error?.statusCode === 401 && error?.code === "AUTHENTICATION_REQUIRED"
  );
});

test("requireAuth enforces all permissions", () => {
  assert.throws(
    () =>
      requireAuth(
        {
          context: {
            actor: { id: 1 },
            permissions: ["workspace.settings.view"]
          }
        },
        {
          require: "all",
          permissions: ["workspace.settings.update"]
        }
      ),
    (error) => error?.statusCode === 403 && error?.code === "PERMISSION_DENIED"
  );
});

test("requireAuth allows wildcard permission for any mode", () => {
  assert.doesNotThrow(() =>
    requireAuth(
      {
        context: {
          actor: { id: 1 },
          permissions: ["*"]
        }
      },
      {
        require: "any",
        permissions: ["workspace.settings.view", "workspace.settings.update"]
      }
    )
  );
});

test("requireAuth allows namespace wildcard permissions", () => {
  assert.doesNotThrow(() =>
    requireAuth(
      {
        context: {
          actor: { id: 1 },
          permissions: ["crud.contacts.*"]
        }
      },
      {
        require: "all",
        permissions: ["crud.contacts.update"]
      }
    )
  );
});

test("requireAuth reads the request's user when the context has no actor", () => {
  const actor = requireAuth({ context: { requestMeta: { request: { user: { id: "u-9" } } } } }, { require: "authenticated" });

  assert.equal(actor.id, "u-9");
});

test("requireAuth refuses options whose permission list nothing would check", () => {
  const context = { context: { actor: { id: "u-1" }, permissions: [] } };
  for (const options of [
    { permissions: ["workspace.settings.update"] },
    { require: "authenticated", permissions: ["workspace.settings.update"] },
    { require: "none", permissions: ["workspace.settings.update"] }
  ]) {
    assert.throws(() => requireAuth(context, options), {
      name: "TypeError",
      message: /requireAuth options list permissions .*require: "all"/u
    }, JSON.stringify(options));
  }
  for (const options of [{ require: "all" }, { require: "any", permissions: [] }, { require: "all", permission: ["x"] }]) {
    assert.throws(() => requireAuth(context, options), {
      name: "TypeError",
      message: /requireAuth options\.require ".*" needs at least one permission in options\.permissions/u
    }, JSON.stringify(options));
  }
});
