import assert from "node:assert/strict";
import test from "node:test";
import { createAuthExtensions } from "@jskit-ai/auth-core/server/authExtensions";
import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { createBootstrapRuntime, EventProvider } from "@jskit-ai/kernel/server/runtime";
import { ConsoleFeature } from "../src/server/ConsoleFeature.js";

test("ConsoleFeature assembles owner access, settings, routes, actions, and bootstrap explicitly", async () => {
  const routes = [];
  const authExtensions = createAuthExtensions();
  const bootstrap = createBootstrapRuntime();
  let actions = null;
  let console = null;
  let consoleSettings = null;
  const probe = defineProvider({
    id: "test.console.probe",
    requires: {
      actionCatalogue: "runtime.actions",
      consoleCapability: "console.core",
      settingsCapability: "console.settings"
    },
    setup({ actionCatalogue, consoleCapability, settingsCapability }) {
      actions = actionCatalogue;
      console = consoleCapability;
      consoleSettings = settingsCapability;
      return {};
    }
  });
  const runtime = createCapabilityRuntime({
    inputs: {
      "runtime.logger": silentLogger,
      "auth.extensions": authExtensions,
      "runtime.bootstrap": bootstrap,
      // The console feature's handle is only kept by its repository, so a resource runtime that hands out stubs will do.
      "runtime.resources": {
        own(featureId, owns) {
          return Object.fromEntries(owns.map((entry) => [(entry.resource ?? entry).name, {}]));
        }
      },
      "runtime.http": {
        router: {
          register(method, path) {
            routes.push(`${method} ${path}`);
          }
        }
      }
    },
    providers: [EventProvider, ActionProvider, ConsoleFeature, probe]
  });

  await runtime.start();

  assert.equal(typeof console.services.access.requireConsoleOwner, "function");
  assert.equal(typeof console.services.settings.updateSettings, "function");
  assert.equal(typeof consoleSettings.getSingleton, "function");
  assert.equal(Object.hasOwn(console, "repositories"), false);
  assert.deepEqual(routes, [
    "GET /api/console/settings",
    "PATCH /api/console/settings"
  ]);
  assert.deepEqual(
    actions.listDefinitions().map((definition) => definition.id),
    ["console.settings.read", "console.settings.update"]
  );
  const [read, update] = actions.listDefinitions();
  const assistantExclusion = "Application-owned console settings require an explicit assistant field allowlist; arbitrary configuration is not model-safe.";
  for (const definition of [read, update]) {
    assert.equal(definition.permission.require, "authenticated", definition.id);
    assert.deepEqual(definition.surfaces, ["console"], definition.id);
    assert.deepEqual(definition.channels, ["api", "automation", "internal"], definition.id);
    assert.equal(definition.extensions.assistant.exclude, assistantExclusion, definition.id);
  }
  assert.deepEqual([read.kind, update.kind], ["query", "command"]);
  assert.deepEqual(read.events, [], "a read announces nothing");
  assert.equal(read.extensions.realtime, undefined);
  assert.deepEqual(update.extensions.realtime, { event: "console.settings.changed", audience: "all_users" });
  assert.equal(update.events.length, 1);
  const changed = update.events[0]({ context: {} });
  assert.deepEqual(
    { type: changed.type, source: changed.source, entity: changed.entity, operation: changed.operation, entityId: changed.entityId, realtime: changed.realtime },
    { type: "entity.changed", source: "console", entity: "settings", operation: "updated", entityId: "1", realtime: { event: "console.settings.changed", audience: "all_users" } },
    "an update announces the settings changed to every user"
  );
  assert.deepEqual(bootstrap.diagnostics().contributorIds, ["console.bootstrap"]);
  assert.deepEqual(authExtensions.diagnostics().serviceDecoratorIds, [
    "console.core.authServiceDecorator"
  ]);
});

test("ConsoleFeature refuses the console owner's account deletion on account.deletion-check", async () => {
  let events = null;
  const probe = defineProvider({
    id: "test.console.events",
    requires: { eventRuntime: "runtime.events", consoleCapability: "console.core" },
    setup({ eventRuntime }) {
      events = eventRuntime;
      return {};
    }
  });
  const runtime = createCapabilityRuntime({
    inputs: {
      "runtime.logger": silentLogger,
      "auth.extensions": createAuthExtensions(),
      "runtime.bootstrap": createBootstrapRuntime(),
      // The console settings record, owned by user 7.
      "runtime.resources": {
        own(featureId, owns) {
          const row = {
            id: "1",
            ownerUserId: "7",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z"
          };
          const handle = { async get() { return row; } };
          return Object.fromEntries(owns.map((entry) => [(entry.resource ?? entry).name, handle]));
        }
      },
      "runtime.http": { router: { register() {} } }
    },
    providers: [EventProvider, ActionProvider, ConsoleFeature, probe]
  });

  await runtime.start();

  await assert.rejects(
    events.publish({ type: "account.deletion-check", userId: "7", email: "owner@example.com" }),
    { status: 409, code: "console.owner.deletionRefused" }
  );
  await events.publish({ type: "account.deletion-check", userId: "8", email: "member@example.com" });
});
