import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { createSchema } from "json-rest-schema";

import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { EventProvider } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { attachDirectRequestActionExecutor } from "@jskit-ai/kernel/server/http";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { testEnvironment } from "../../../tooling/test-support/testEnvironment.mjs";
import { AssistantFeature } from "../src/server/AssistantProvider.js";
import { actionIds } from "../src/server/actionIds.js";
import { ASSISTANT_CONVERSATION_SUBSCRIBE } from "../src/shared/conversationRealtime.js";

function valueProvider(id, capability, value) {
  return defineProvider({
    id,
    provides: { value: capability },
    setup() { return { value }; }
  });
}

test("AssistantFeature composes chat, transcripts, settings, routes, and action tools from capabilities", async (t) => {
  const routes = [];
  let actions;
  let assistant;
  const config = {
    surfaceDefinitions: {
      home: { enabled: true, requiresWorkspace: false },
      console: { enabled: true, requiresWorkspace: false, accessPolicyId: "console_owner" }
    },
    assistantSurfaces: {
      home: { settingsSurfaceId: "console", configScope: "global" }
    },
    assistantServer: {
      home: { aiConfigPrefix: "HOME" }
    }
  };
  const runtime = createCapabilityRuntime({
    inputs: { "runtime.logger": silentLogger },
    providers: [
      EventProvider, ActionProvider,
      valueProvider("test.config", "runtime.config", config),
      valueProvider("test.repositories", "assistant.repositories", { config: {}, conversations: {}, messages: {}, turnRequests: {} }),
      valueProvider("test.env", "runtime.env", {}),
      valueProvider("test.http", "runtime.http", {
        router: {
          register(method, path, contract, handler) {
            routes.push({ method, path, contract, handler });
          }
        }
      }),
      AssistantFeature,
      defineProvider({
        id: "test.observer",
        requires: {
          actionCatalogue: "runtime.actions",
          assistantRuntime: "assistant.runtime"
        },
        setup(dependencies) {
          actions = dependencies.actionCatalogue;
          assistant = dependencies.assistantRuntime;
          return {};
        }
      })
    ]
  });

  await runtime.start();
  t.after(() => runtime.shutdown());

  assert.deepEqual(actions.listDefinitions().map((entry) => entry.id), [
    "assistant.chat.stream",
    "assistant.conversation.cancel",
    "assistant.conversations.list",
    "assistant.conversation.messages.list",
    "assistant.settings.read",
    "assistant.settings.update"
  ]);
  assert.equal(typeof assistant.services.chat.streamChat, "function");
  assert.equal(typeof assistant.toolCatalog.resolveToolSet, "function");
  assert.equal(routes.length, 6);
  assert.ok(actions.listDefinitions().every((entry) => !Object.hasOwn(entry, "dependencies")));
});

test("AssistantFeature uses a supplied file runtime without loading database or legacy chat integration", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { registerHooks } from "node:module";
    import { mkdtemp, rm } from "node:fs/promises";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (["@jskit-ai/database-runtime", "@jskit-ai/resource-runtime", "knex"].some(name => specifier === name || specifier.startsWith(name + "/")) ||
          specifier.endsWith("/chatService.js") || specifier.endsWith("/createAssistantRuntime.js")) {
        throw new Error("Unexpected database/legacy import: " + specifier);
      }
      return nextResolve(specifier, context);
    } });
    for (const name of ["@jskit-ai/database-runtime", "@jskit-ai/resource-runtime", "knex"]) {
      await assert.rejects(() => import(name), /Unexpected database/);
    }
    const { AssistantFeature } = await import("@jskit-ai/assistant-runtime/server");
    const { createConversationRuntime, createFileConversationStorage } = await import("@jskit-ai/assistant-core/server/conversation");
    const { ActionProvider } = await import("@jskit-ai/kernel/server/actions");
    const { silentLogger } = await import("@jskit-ai/kernel/server/runtime/logger");
    const { createCapabilityRuntime, defineProvider } = await import("@jskit-ai/kernel/shared/capabilities");
    const directory = await mkdtemp(join(tmpdir(), "assistant-feature-"));
    const runtime = createConversationRuntime({ storage: createFileConversationStorage({ directory }),
      authorize: ({ context }) => context.actor?.id === "42",
      connections: { resolve() { throw new Error("Reading a conversation must not invoke inference."); } } });
    const context = { actor: { id: "42" } };
    const conversation = await runtime.open({ id: "chat", context,
      configuration: { systemPrompt: "Answer briefly.", integrationId: "selected" } });
    const config = { surfaceDefinitions: { home: { enabled: true, requiresWorkspace: false } },
      assistantSurfaces: { home: { settingsSurfaceId: "home", configScope: "global" } } };
    const valueProvider = (capability, value) => defineProvider({ id: capability,
      provides: { value: capability }, setup: () => ({ value }) });
    let registrations = 0, detachments = 0;
    try {
      for (const unrelatedDatabase of [false, true]) {
        const routes = [];
        let assistant, actions;
        const host = createCapabilityRuntime({ inputs: { "runtime.logger": silentLogger }, providers: [ActionProvider,
          valueProvider("runtime.config", config), valueProvider("runtime.env", {}),
          valueProvider("runtime.http", { router: { register(...route) { routes.push(route); } } }),
          valueProvider("assistant.conversations", runtime),
          valueProvider("runtime.realtime", { onConnection(listener) {
            assert.equal(typeof listener, "function"); registrations++;
            return () => { detachments++; };
          } }),
          valueProvider("runtime.events", { publish() {} }),
          ...(unrelatedDatabase ? [valueProvider("runtime.database", { get knex() {
            throw new Error("Supplied conversation storage must not touch the host database.");
          } })] : []),
          AssistantFeature,
          defineProvider({ id: "observer", requires: { assistant: "assistant.runtime", actions: "runtime.actions" },
            setup(values) { ({ assistant, actions } = values); return {}; } })
        ] });
        try {
          await host.start();
          assert.equal(assistant.conversationRuntime, runtime);
          assert.equal(assistant.services.conversations, runtime);
          assert.equal(assistant.services.config, null);
          assert.equal(assistant.services.chat, undefined);
          assert.ok(actions.listDefinitions().some(entry => entry.id === "assistant.conversation.read"));
          assert.ok(!actions.listDefinitions().some(entry => entry.id === "assistant.chat.stream"));
          assert.ok(routes.some(([method, path]) => method === "GET" && path.endsWith("/:conversationId")));
          assert.ok(routes.every(([, path]) => !path.endsWith("/settings") && !path.endsWith("/chat/stream")));
        } finally { await host.shutdown(); }
        assert.equal((await conversation.read()).id, "chat");
      }
      assert.equal(registrations, 2);
      assert.equal(detachments, 2);
    } finally {
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  `], { encoding: "utf8", timeout: 8_000,
    env: testEnvironment() });
  assert.equal(result.error, undefined, "the child ends within its time limit");
  assert.equal(result.status, 0, result.stderr);
});

test("one AssistantFeature composes host access and declared data while settings retain authenticated access", async () => {
  const routes = [], wrapped = [], sent = [], choices = [], observers = new Set();
  let actions, connection, releaseConnection;
  let registrations = 0, releases = 0, requestReads = 0;
  const config = { surfaceDefinitions: { home: { enabled: true, requiresWorkspace: false } },
    assistantSurfaces: { home: { settingsSurfaceId: "home", configScope: "global" } } };
  const conversation = {
    read: async () => ({ id: "persisted-local", status: "ready", conversationLog: [] }),
    async send(input) { sent.push(input); return { messageId: input.messageId, status: "accepted" }; },
    async configure(input) { choices.push({ configuration: input }); return input; },
    async select(input) { choices.push({ selection: input }); return input; },
    async replace(input) { choices.push({ replacement: input }); return input; },
    async subscribe(listener) { observers.add(listener); return () => observers.delete(listener); }
  };
  const conversationRuntime = {
    missingTurnLeaseMethods: [],
    conversationDataSchema: createSchema({ clientId: { type: "string", required: true, minLength: 1 } }),
    conversationConfigurationSchema: createSchema({ effort: { type: "string", required: true, enum: ["low"] } }),
    conversationSelectionSchema: createSchema({ modelChoice: { type: "string", required: true, enum: ["offered"] } }),
    conversationReplacementSchema: createSchema({ choice: { type: "string", required: true, enum: ["renew"] } }),
    async open({ id, context }) {
      assert.equal(id, "persisted-local");
      assert.equal(context.hostAuthorized, true);
      assert.equal(context.actor, null, "Host access must not fabricate an authenticated local actor.");
      return conversation;
    }
  };
  const router = { register(method, path, contract, handler) { routes.push({ method, path, contract, handler }); } };
  function requireHostRequest(request) {
    if (request?.headers?.["x-fixture-access"] !== "allowed") {
      throw Object.assign(new Error("Host request denied."), { statusCode: 403 });
    }
  }
  const access = {
    router: { register(method, path, contract, handler) {
      router.register(method, path, { ...contract, auth: "public" }, (request, reply) => {
        requireHostRequest(request);
        return handler(request, reply);
      });
    } },
    wrapAction(definition) {
      wrapped.push(definition.id);
      return { ...definition, permission: { require: "none" }, execute(input, context, deps) {
        requireHostRequest(context.requestMeta?.request);
        return definition.execute(input, { ...context, hostAuthorized: true }, deps);
      } };
    },
    subscribeActionId: "test.host.conversation.subscribe",
    requestPolicy: "host"
  };
  const host = createCapabilityRuntime({
    providers: [ActionProvider, AssistantFeature, defineProvider({
      id: "test.host.observer", requires: { catalogue: "runtime.actions", assistant: "assistant.runtime" },
      setup({ catalogue, assistant }) {
        actions = catalogue;
        assert.equal(assistant.conversationRuntime, conversationRuntime);
        return {};
      }
    })],
    inputs: {
      "runtime.logger": silentLogger,
      "runtime.config": config, "runtime.env": {}, "runtime.http": { router },
      "assistant.conversations": conversationRuntime, "assistant.conversation.access": access,
      "assistant.settings": {}, "runtime.events": { async publish() {} },
      "runtime.realtime": { onConnection(listener) {
        registrations++;
        connection = listener;
        return () => { releases++; releaseConnection?.(); };
      } }
    }
  });
  await host.start();
  try {
    assert.equal(registrations, 1);
    assert.equal(wrapped.length, 11);
    assert.ok(wrapped.includes(access.subscribeActionId));
    assert.ok(!wrapped.includes(actionIds.conversationSubscribe));
    assert.equal(actions.listDefinitions().length, 13);
    assert.equal(routes.length, 12);
    assert.ok(routes.filter(route => route.path.endsWith("/settings")).every(route => route.contract.auth === "required"));
    assert.ok(routes.filter(route => !route.path.endsWith("/settings")).every(route => route.contract.auth === "public"));
    assert.equal(actions.getDefinition(actionIds.settingsRead).permission.require, "authenticated");
    const sendRoute = routes.find(route => route.path.endsWith("/:conversationId/messages"));
    const body = { messageId: "authored-message", text: "A question", data: { clientId: "original-client" } };
    assert.deepEqual(sendRoute.contract.body.schema.patch(body).errors, {});
    const forged = { ...body, data: { ...body.data, actor: "other-user" } };
    assert.notDeepEqual(sendRoute.contract.body.schema.patch(forged).errors, {});
    const request = { headers: { "x-jskit-surface": "home", "x-fixture-access": "allowed" },
      input: { params: { surfaceId: "home", conversationId: "persisted-local" }, body } };
    attachDirectRequestActionExecutor({ actions, request });
    const reply = { code(status) { this.status = status; return this; }, send(value) { this.value = value; } };
    await sendRoute.handler(request, reply);
    assert.equal(reply.status, 202);
    assert.deepEqual(sent, [body]);
    await assert.rejects(async () => sendRoute.handler({ ...request, headers: {} }, reply), /Host request denied/);
    const context = { channel: "api", surface: "home", requestMeta: { request } };
    await assert.rejects(actions.execute({ actionId: actionIds.conversationSend,
      input: { targetSurfaceId: "home", conversationId: "persisted-local", ...forged }, context }),
    error => error.code === "ACTION_VALIDATION_FAILED");
    await assert.rejects(actions.execute({ actionId: actionIds.conversationRead,
      input: { targetSurfaceId: "home", conversationId: "persisted-local" },
      context: { channel: "api", surface: "home" } }), /Host request denied/);
    await assert.rejects(actions.execute({ actionId: actionIds.settingsRead,
      input: { targetSurfaceId: "home" }, context }), error => error.code === "ACTION_AUTHENTICATION_REQUIRED");
    for (const [suffix, body] of [["configuration", { configuration: { effort: "low" } }],
      ["selection", { selection: { modelChoice: "offered" } }],
      ["replacement", { replacement: { choice: "renew" } }]]) {
      const route = routes.find(route => route.path.endsWith(`/:conversationId/${suffix}`));
      assert.deepEqual(route.contract.body.schema.patch(body).errors, {});
      const choiceRequest = { ...request, input: { ...request.input, body } };
      attachDirectRequestActionExecutor({ actions, request: choiceRequest });
      await route.handler(choiceRequest, reply);
      assert.equal(reply.status, 200);
      await assert.rejects(async () => route.handler({ ...choiceRequest, headers: {} }, reply), /Host request denied/);
    }
    assert.deepEqual(choices, [{ configuration: { effort: "low" } }, { selection: { modelChoice: "offered" } },
      { replacement: { choice: "renew" } }]);
    const socket = Object.assign(new EventEmitter(), { id: "host-socket", connected: true });
    releaseConnection = connection({ socket,
      authenticate() { assert.fail("Explicit host policy must use the revalidating host request facility."); },
      async readRequest() { requestReads++; return { headers: { "x-fixture-access": "allowed" } }; }
    });
    const subscribed = await new Promise(resolve => socket.emit(ASSISTANT_CONVERSATION_SUBSCRIBE, {
      subscriptionId: "host-view", conversationId: "persisted-local", targetSurfaceId: "home", hostSurfaceId: "home"
    }, resolve));
    assert.equal(subscribed.ok, true);
    assert.equal(subscribed.state.id, "persisted-local");
    assert.equal(requestReads, 1);
    assert.equal(observers.size, 1);
    assert.equal(socket.listenerCount(ASSISTANT_CONVERSATION_SUBSCRIBE), 1);
  } finally { await host.shutdown(); }
  assert.equal(releases, 1);
  assert.equal(observers.size, 0);
  assert.equal((await conversation.read()).id, "persisted-local");
});

test("AssistantFeature without conversations or AssistantStoreFeature fails at startup, naming the feature to register", async () => {
  let registrations = 0;
  const host = createCapabilityRuntime({ providers: [EventProvider, ActionProvider, AssistantFeature], inputs: {
    "runtime.logger": silentLogger,
    "runtime.config": {}, "runtime.env": {},
    "runtime.http": { router: { register() { registrations++; } } }
  } });
  await assert.rejects(host.start(), {
    message: "AssistantFeature keeps conversations in assistant.repositories, which no feature provides: register AssistantStoreFeature " +
      "from @jskit-ai/assistant-runtime/server in your server providers, or provide assistant.conversations (createConversationRuntime())."
  });
  assert.equal(registrations, 0);
});

test("AssistantFeature refuses shared conversations on a surface without workspaces at startup, before any route", async () => {
  let registrations = 0;
  const host = createCapabilityRuntime({ providers: [EventProvider, ActionProvider, AssistantFeature], inputs: {
    "runtime.logger": silentLogger,
    "runtime.config": {
      surfaceDefinitions: { home: { enabled: true, requiresWorkspace: false } },
      assistantSurfaces: { home: { settingsSurfaceId: "home" } },
      assistantServer: { home: { conversations: "shared" } }
    },
    "runtime.env": {},
    "runtime.http": { router: { register() { registrations++; } } }
  } });
  await assert.rejects(host.start(), /assistantServer\.home\.conversations is "shared", but its runtime surface has no workspace/);
  assert.equal(registrations, 0);
});

test("AssistantFeature rejects incomplete host access before registering routes or actions", async () => {
  const validAccess = { router: { register() {} }, wrapAction: definition => definition,
    subscribeActionId: "test.host.conversation.subscribe", requestPolicy: "host" };
  for (const [conversationRuntime, access] of [
    [{ open() {} }, { ...validAccess, router: null }],
    [{ open() {} }, { ...validAccess, wrapAction: null }],
    [{ open() {} }, { ...validAccess, requestPolicy: "public" }],
    [{ open() {} }, { ...validAccess, subscribeActionId: actionIds.conversationSubscribe }],
    [null, validAccess]
  ]) {
    let registrations = 0;
    const host = createCapabilityRuntime({ providers: [EventProvider, ActionProvider, AssistantFeature], inputs: {
      "runtime.logger": silentLogger,
      "runtime.config": {}, "runtime.env": {},
      "runtime.http": { router: { register() { registrations++; } } },
      "assistant.conversation.access": access,
      ...(conversationRuntime ? { "assistant.conversations": conversationRuntime } : {})
    } });
    await assert.rejects(host.start(), /assistant\.conversation\.access/);
    assert.equal(registrations, 0);
  }
});

/** Starts `runtime`, and shuts it down once the test ends. */
async function startedFor(t, runtime) {
  await runtime.start();
  t.after(() => runtime.shutdown());
  return runtime;
}

test("AssistantFeature reads assistant.instructions, and fixed instructions past the limit stop it at startup", async (t) => {
  const start = instructions => startedFor(t, createCapabilityRuntime({ providers: [EventProvider, ActionProvider, AssistantFeature], inputs: {
    "runtime.logger": silentLogger, "runtime.config": {}, "runtime.env": {}, "runtime.http": { router: { register() {} } },
    "assistant.repositories": { config: {}, conversations: {}, messages: {}, turnRequests: {} },
    "assistant.instructions": instructions
  } }));
  await start("r".repeat(20000));
  await assert.rejects(start("r".repeat(20001)), { message: /^assistant\.instructions has 20001 characters; the limit is 20000\./u });
  await assert.rejects(start({}), { message: /^assistant\.instructions must be a string or resolve/u });
});

test("AssistantFeature starts when a surface's always-available actions outnumber its slots, and logs those reached through discovery", async (t) => {
  const definition = id => ({ id, version: 1, kind: "query", channels: ["automation"], surfaces: ["home"],
    permission: { require: "authenticated" }, input: { schema: createSchema({}), mode: "patch" },
    output: { schema: createSchema({ ok: { type: "boolean", required: true } }), mode: "patch" },
    extensions: { assistant: { alwaysAvailable: true } }, execute: async () => ({ ok: true }) });
  const logged = [];
  const logger = { ...silentLogger, info: (...entry) => logged.push(entry) };
  const start = slots => startedFor(t, createCapabilityRuntime({ providers: [EventProvider, ActionProvider, defineProvider({
    id: "test.inbox",
    requires: { actions: "runtime.actions" },
    setup({ actions }) {
      actions.register({ contributorId: "test.inbox", domain: "inbox", actions: ["inbox.a.read", "inbox.b.read", "inbox.c.read"].map(definition) });
      return {};
    }
  }), AssistantFeature], inputs: {
    "runtime.logger": logger, "runtime.env": {}, "runtime.http": { router: { register() {} } },
    "runtime.config": { surfaceDefinitions: { home: { enabled: true, requiresWorkspace: false } },
      assistantSurfaces: { home: { settingsSurfaceId: "home", configScope: "global" } },
      assistantServer: { home: { maxAlwaysAvailableTools: slots } } },
    "assistant.repositories": { config: {}, conversations: {}, messages: {}, turnRequests: {} }
  } }));
  await start(3);
  assert.deepEqual(logged, [], "Nothing to report when every always-available action has a slot");
  await start(2);
  assert.equal(logged.length, 1);
  assert.match(JSON.stringify(logged[0]), /inbox\.c\.read/u, "The action beyond the slots is named as reached through discovery");
});

test("AssistantFeature refuses supplied conversations that are no conversation runtime, before any route", async () => {
  let registrations = 0;
  // One without open(), and one that does not say which turn lease methods it lacks: neither came from createConversationRuntime().
  for (const conversations of [{ missingTurnLeaseMethods: [], read() {} }, { async open() {} }]) {
    const host = createCapabilityRuntime({ providers: [EventProvider, ActionProvider, AssistantFeature], inputs: {
      "runtime.logger": silentLogger, "runtime.config": {}, "runtime.env": {},
      "runtime.http": { router: { register() { registrations++; } } },
      "assistant.conversations": conversations
    } });
    await assert.rejects(host.start(), { name: "TypeError", message: "assistant.conversations requires createConversationRuntime()." },
      Object.keys(conversations).join());
  }
  assert.equal(registrations, 0);
});

test("subscription diagnostics are on with JSKIT_REALTIME_DEBUG, else with realtime.debug, and off otherwise", async (t) => {
  const config = { surfaceDefinitions: { home: { enabled: true, requiresWorkspace: false } },
    assistantSurfaces: { home: { settingsSurfaceId: "home", configScope: "global" } } };
  // The level a subscription's first stage is logged at: warn while diagnostics are on, info otherwise.
  async function firstStageLevel({ env = {}, realtimeDebug } = {}) {
    const logged = [];
    const record = level => (fields, message) => { logged.push({ level, fields, message }); };
    let connection;
    const host = createCapabilityRuntime({ providers: [ActionProvider, AssistantFeature], inputs: {
      "runtime.logger": { ...silentLogger, info: record("info"), warn: record("warn") },
      "runtime.config": { ...config, ...(realtimeDebug === undefined ? {} : { realtime: { debug: realtimeDebug } }) },
      "runtime.env": env, "runtime.http": { router: { register() {} } }, "runtime.events": { async publish() {} },
      "assistant.conversations": { missingTurnLeaseMethods: [], async open() { assert.fail("No conversation opens here."); } },
      "runtime.realtime": { onConnection(listener) { connection = listener; return () => {}; } }
    } });
    await startedFor(t, host);
    const socket = Object.assign(new EventEmitter(), { id: "socket", connected: true });
    connection({ socket, async authenticate() { throw Object.assign(new Error("Authentication required."), { status: 401 }); },
      async readRequest() { return {}; } });
    await new Promise(resolve => socket.emit(ASSISTANT_CONVERSATION_SUBSCRIBE, {
      subscriptionId: "view", conversationId: "chat", targetSurfaceId: "home", hostSurfaceId: "home" }, resolve));
    return logged.find(entry => entry.fields?.stage === "authentication")?.level;
  }
  assert.equal(await firstStageLevel(), "info");
  assert.equal(await firstStageLevel({ env: { JSKIT_REALTIME_DEBUG: " On " } }), "warn");
  assert.equal(await firstStageLevel({ realtimeDebug: "yes" }), "warn");
  assert.equal(await firstStageLevel({ realtimeDebug: true }), "warn");
  assert.equal(await firstStageLevel({ env: { JSKIT_REALTIME_DEBUG: "0" }, realtimeDebug: true }), "info",
    "the environment's setting wins over the config's");
});
