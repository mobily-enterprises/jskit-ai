import assert from "node:assert/strict";
import test from "node:test";
import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { EventProvider } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { CrudContractsProvider } from "../../crud-core/src/server/crudContracts.js";
import { UsersFeature } from "../patterns/user-administration-server/example/packages/users/src/server/UsersFeature.js";

function valueProvider(id, capability, value) {
  return defineProvider({ id, provides: { value: capability }, setup: () => ({ value }) });
}

// The user-administration-server pattern's global example (`@app/users`) started beside stand-ins for what it
// requires, answering its action catalogue.
async function startGlobalExample(t) {
  let actions;
  const runtime = createCapabilityRuntime({
    inputs: { "runtime.logger": silentLogger },
    providers: [
      EventProvider,
      ActionProvider,
      CrudContractsProvider,
      valueProvider("test.http", "runtime.http", { router: { register() {} } }),
      valueProvider("test.resources", "runtime.resources", {
        own() {
          throw new Error("The example serves users-core's table; it owns none.");
        },
        declareSystemScope() {
          return () => ({});
        }
      }),
      valueProvider("test.users-owner", "users.profiles", Object.freeze({
        pageLimits: () => Object.freeze({ request: 100, server: 1000 })
      })),
      UsersFeature,
      defineProvider({
        id: "test.observer",
        requires: { value: "runtime.actions" },
        setup({ value }) {
          actions = value;
          return {};
        }
      })
    ]
  });
  await runtime.start();
  t.after(() => runtime.shutdown());
  return actions;
}

test("the global user administration example refuses a signed-in user who lacks its permissions", async (t) => {
  const actions = await startGlobalExample(t);
  const actionIds = actions.listDefinitions().map((entry) => entry.id);
  assert.deepEqual(actionIds, ["crud.users.list", "crud.users.view"]);

  const caller = (permissions) => ({ channel: "api", surface: "home", actor: { id: "5" }, permissions });
  // Before, the example named no permission, so any signed-in person listed and viewed every user's email.
  for (const actionId of actionIds) {
    await assert.rejects(
      actions.authorize({ actionId, context: caller([]) }),
      (error) => error.status === 403 && error.code === "ACTION_PERMISSION_DENIED",
      `${actionId} refuses a signed-in user without its permission`
    );
  }
  await actions.authorize({ actionId: "crud.users.list", context: caller(["crud.users.list"]) });
  await actions.authorize({ actionId: "crud.users.view", context: caller(["crud.users.view"]) });
});
