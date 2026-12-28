import assert from "node:assert/strict";
import test from "node:test";
import { requireAuth } from "./serviceAuthorization.js";

test("requireAuth allows public mode without actor", () => {
  assert.equal(requireAuth({ context: {} }, { require: "none" }), null);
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
  const actor = requireAuth(
    { context: { actor: { id: 1 }, permissions: ["*"] } },
    { require: "any", permissions: ["workspace.settings.view", "workspace.settings.update"] }
  );
  assert.deepEqual(actor, { id: "1" });
});

test("requireAuth allows namespace wildcard permissions", () => {
  const actor = requireAuth(
    { context: { actor: { id: 1 }, permissions: ["crud.contacts.*"] } },
    { require: "all", permissions: ["crud.contacts.update"] }
  );
  assert.deepEqual(actor, { id: "1" });
});

test("requireAuth in any mode allows one matching permission, and answers 403 when none matches", () => {
  const options = { require: "any", permissions: ["workspace.settings.view", "workspace.settings.update"] };
  assert.deepEqual(requireAuth({ context: { actor: { id: 1 }, permissions: ["workspace.settings.update"] } }, options), { id: "1" });
  assert.throws(() => requireAuth({ context: { actor: { id: 1 }, permissions: ["crud.contacts.view"] } }, options), {
    statusCode: 403,
    code: "PERMISSION_DENIED",
    message: "Forbidden."
  });
});

test("requireAuth refuses an unknown require mode", () => {
  for (const require of ["admin", "some"]) {
    assert.throws(() => requireAuth({ context: { actor: { id: 1 } } }, { require }), {
      name: "TypeError",
      message: "requireAuth options.require must be one of: none, authenticated, all, any."
    });
  }
});

test("requireAuth answers its 401 and 403 with the caller's own message and code", () => {
  const options = { message: "Sign in to see invoices.", code: "INVOICES_LOCKED" };
  assert.throws(() => requireAuth({ context: {} }, options), {
    statusCode: 401,
    code: "INVOICES_LOCKED",
    message: "Sign in to see invoices."
  });
  assert.throws(
    () => requireAuth(
      { context: { actor: { id: 1 }, permissions: [] } },
      { ...options, require: "all", permissions: ["invoices.view"] }
    ),
    { statusCode: 403, code: "INVOICES_LOCKED", message: "Sign in to see invoices." }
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
