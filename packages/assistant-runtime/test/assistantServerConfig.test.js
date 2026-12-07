import assert from "node:assert/strict";
import test from "node:test";
import {
  assertConversationVisibility,
  resolveAssistantAiConfig,
  resolveAssistantServerConfig
} from "../src/server/support/assistantServerConfig.js";

test("assistant server config resolves per-surface AI config without app-level global fallback", () => {
  const appConfig = {
    assistantServer: {
      admin: {
        aiConfigPrefix: "ADMIN_ASSISTANT",
        provider: "anthropic",
        apiKey: "config-key",
        baseUrl: "https://config.example.test",
        model: "claude-config",
        timeoutMs: 45_000,
        barredActionIds: ["demo.admin.secret"],
        toolSkipActionPrefixes: ["demo.hidden."]
      }
    },
    assistant: {
      provider: "openai",
      apiKey: "global-key"
    }
  };
  const env = {
    ADMIN_ASSISTANT_AI_PROVIDER: "deepseek",
    ADMIN_ASSISTANT_AI_API_KEY: "surface-key",
    AI_PROVIDER: "openai",
    AI_API_KEY: "global-env-key"
  };

  assert.deepEqual(resolveAssistantServerConfig(appConfig, "admin"), {
    aiIntegrationId: "",
    aiIntegrationIds: [],
    aiConfigPrefix: "ADMIN_ASSISTANT",
    provider: "anthropic",
    apiKey: "config-key",
    baseUrl: "https://config.example.test",
    model: "claude-config",
    timeoutMs: 45_000,
    barredActionIds: ["demo.admin.secret"],
    toolSkipActionPrefixes: ["demo.hidden."],
    maxToolArgumentBytes: null,
    maxToolResultBytes: null,
    maxToolCalls: null,
    maxAlwaysAvailableTools: null,
    answerChecks: true,
    conversations: "private",
    whileAnswering: "interrupt",
    memory: "none",
    settingsUpdatePermission: null
  });
  assert.deepEqual(resolveAssistantAiConfig({ appConfig, env }, "admin"), {
    aiConfigPrefix: "ADMIN_ASSISTANT",
    ai: {
      enabled: true,
      provider: "deepseek",
      apiKey: "surface-key",
      baseUrl: "https://config.example.test",
      model: "claude-config",
      timeoutMs: 45_000
    }
  });
});

test("assistant server config requires explicit aiConfigPrefix for each surface", () => {
  assert.throws(
    () =>
      resolveAssistantAiConfig(
        {
          appConfig: {},
          env: {
            AI_PROVIDER: "anthropic",
            AI_API_KEY: "global-env-key"
          }
        },
        "admin"
      ),
    /requires assistantServer\.admin\.aiConfigPrefix/
  );
});

for (const [key, fallback] of [["maxToolArgumentBytes", "32 KiB"], ["maxToolResultBytes", "48 KiB"]]) {
  test(`assistantServer.<surface>.${key} raises a surface's tool ${key === "maxToolArgumentBytes" ? "argument" : "result"} limit up to 1 MiB`, () => {
    const resolve = value => resolveAssistantServerConfig({ assistantServer: { writer: { [key]: value } } }, "writer");
    assert.equal(resolve(undefined)[key], null, `Absent, the surface keeps the catalogue's ${fallback}`);
    assert.equal(resolve(128 * 1024)[key], 128 * 1024);
    assert.equal(resolve(1024 * 1024)[key], 1024 * 1024);
    for (const invalid of [0, -1, 1.5, "65536", 1024 * 1024 + 1, Number.POSITIVE_INFINITY, null, true]) {
      assert.throws(() => resolve(invalid), {
        name: "TypeError",
        message: new RegExp(`^assistantServer\\.writer\\.${key} must be`, "u")
      }, String(invalid));
    }
  });
}

test("assistantServer.<surface>.answerChecks turns a surface's answer checks off or on, and is on when absent", () => {
  const resolve = value => resolveAssistantServerConfig({ assistantServer: { planner: { answerChecks: value } } }, "planner");
  assert.equal(resolve(undefined).answerChecks, true, "Absent, a reply a check finds wrong is sent back, as before");
  assert.equal(resolve(true).answerChecks, true);
  assert.equal(resolve(false).answerChecks, false);
  for (const invalid of ["false", "off", 0, 1, null, {}]) {
    assert.throws(() => resolve(invalid), {
      name: "TypeError",
      message: "assistantServer.planner.answerChecks must be true or false."
    }, String(invalid));
  }
});

test("assistantServer.<surface>.maxAlwaysAvailableTools sets the actions a surface offers beside discovery, from 1 to 100", () => {
  const resolve = value => resolveAssistantServerConfig({ assistantServer: { planner: { maxAlwaysAvailableTools: value } } }, "planner");
  assert.equal(resolve(undefined).maxAlwaysAvailableTools, null, "Absent, the surface keeps the catalogue's 8");
  assert.equal(resolve(1).maxAlwaysAvailableTools, 1);
  assert.equal(resolve(12).maxAlwaysAvailableTools, 12);
  assert.equal(resolve(100).maxAlwaysAvailableTools, 100);
  for (const invalid of [0, -1, 1.5, "8", 101, null, true]) {
    assert.throws(() => resolve(invalid), {
      name: "TypeError",
      message: "assistantServer.planner.maxAlwaysAvailableTools must be a whole number of actions from 1 to 100."
    }, String(invalid));
  }
});

test("assistantServer.<surface>.maxToolCalls sets a surface's application tool calls a turn, from 1 to 1000", () => {
  const resolve = value => resolveAssistantServerConfig({ assistantServer: { planner: { maxToolCalls: value } } }, "planner");
  assert.equal(resolve(undefined).maxToolCalls, null, "Absent, the surface keeps the runtime's 32");
  assert.equal(resolve(1).maxToolCalls, 1);
  assert.equal(resolve(120).maxToolCalls, 120);
  assert.equal(resolve(1000).maxToolCalls, 1000);
  for (const invalid of [0, -1, 1.5, "64", 1001, Number.POSITIVE_INFINITY, null, true]) {
    assert.throws(() => resolve(invalid), {
      name: "TypeError",
      message: "assistantServer.planner.maxToolCalls must be a whole number of tool calls from 1 to 1000."
    }, String(invalid));
  }
});

test("assistantServer.<surface>.conversations is private when absent, shared only on a workspace surface of the assistant's own tables", () => {
  const appConfig = (conversations, requiresWorkspace = true) => ({
    surfaceDefinitions: { app: { requiresWorkspace } },
    assistantSurfaces: { app: { settingsSurfaceId: "app" } },
    assistantServer: { app: { ...(conversations === undefined ? {} : { conversations }) } }
  });
  assert.equal(resolveAssistantServerConfig(appConfig(undefined), "app").conversations, "private");
  assert.equal(resolveAssistantServerConfig(appConfig("private"), "app").conversations, "private");
  assert.equal(resolveAssistantServerConfig(appConfig("shared"), "app").conversations, "shared");
  assert.throws(() => resolveAssistantServerConfig(appConfig("workspace"), "app"),
    /assistantServer\.app\.conversations must be "private" or "shared"/);

  assert.doesNotThrow(() => assertConversationVisibility(appConfig("shared")));
  assert.doesNotThrow(() => assertConversationVisibility(appConfig("private", false)));
  assert.throws(() => assertConversationVisibility(appConfig("shared", false)),
    /assistantServer\.app\.conversations is "shared", but its runtime surface has no workspace/);
  assert.throws(() => assertConversationVisibility(appConfig("shared"), { hosted: true }),
    /the application supplies assistant\.conversations/);
});

test("assistantServer.<surface>.whileAnswering interrupts when absent, or waits", () => {
  const resolve = value => resolveAssistantServerConfig({ assistantServer: { app: value === undefined ? {} : { whileAnswering: value } } }, "app");
  assert.equal(resolve(undefined).whileAnswering, "interrupt");
  assert.equal(resolve("interrupt").whileAnswering, "interrupt");
  assert.equal(resolve("wait").whileAnswering, "wait");
  assert.throws(() => resolve("queue"), /assistantServer\.app\.whileAnswering must be "interrupt" or "wait"/);
});
