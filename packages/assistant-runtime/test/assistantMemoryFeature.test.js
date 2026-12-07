import assert from "node:assert/strict";
import test from "node:test";
import { createSchema } from "json-rest-schema";
import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { EventProvider } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { AssistantFeature } from "../src/server/AssistantProvider.js";
import { APP_CONFIG } from "./support/assistantMemoryFixture.js";

// The assistant memory is opt-in: an application whose surfaces keep it gets its two actions, its route pair and the
// tools on those surfaces alone; the rest of the assistant is as it was.

function valueProvider(id, capability, value) {
  return defineProvider({ id, provides: { value: capability }, setup: () => ({ value }) });
}

async function startAssistant(t, config, extraProviders = []) {
  const routes = [];
  let actions;
  let assistant;
  const runtime = createCapabilityRuntime({
    inputs: { "runtime.logger": silentLogger },
    providers: [
      EventProvider, ActionProvider,
      valueProvider("test.config", "runtime.config", config),
      valueProvider("test.repositories", "assistant.repositories",
        { config: {}, conversations: {}, messages: {}, turnRequests: {}, turnLeases: {}, memories: {} }),
      valueProvider("test.env", "runtime.env", {}),
      valueProvider("test.http", "runtime.http", { router: { register(method, path) { routes.push(`${method} ${path}`); } } }),
      valueProvider("test.workspaces", "workspaces.core", { scope: {
        params: { schema: createSchema({ workspaceSlug: { type: "string", required: true } }), mode: "patch" },
        buildInputFromRouteParams: params => ({ workspaceSlug: params.workspaceSlug }),
        resolveWorkspace: context => context.workspace
      } }),
      ...extraProviders,
      AssistantFeature,
      defineProvider({
        id: "test.observer",
        requires: { actionCatalogue: "runtime.actions", assistantRuntime: "assistant.runtime" },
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
  return { routes, actions, assistant };
}

const memoryRoutes = routes => routes.filter(route => route.endsWith("/memory"));
const memoryActionIds = actions => actions.listDefinitions().map(entry => entry.id).filter(id => id.startsWith("assistant_memory."));
const toolNames = (assistant, surface) => assistant.toolCatalog.resolveToolSet({ actor: { id: "1" }, surface }).tools.map(tool => tool.name);

test("a surface that keeps the memory gets its actions, its route pair and its tools; a privacy-class surface none", async t => {
  const { routes, actions, assistant } = await startAssistant(t, APP_CONFIG);
  assert.deepEqual(memoryActionIds(actions), ["assistant_memory.read", "assistant_memory.write"]);
  assert.deepEqual(memoryRoutes(routes), ["GET /api/w/:workspaceSlug/assistant/:surfaceId/memory",
    "PUT /api/w/:workspaceSlug/assistant/:surfaceId/memory"]);
  assert.deepEqual(toolNames(assistant, "assistant").filter(name => name.startsWith("assistant_memory")),
    ["assistant_memory_read", "assistant_memory_write"]);
  assert.deepEqual(toolNames(assistant, "teacher").filter(name => name.startsWith("assistant_memory")), []);
});

test("an application whose surfaces keep no memory gets no memory action, route or tool", async t => {
  const { assistantServer: _memory, ...config } = APP_CONFIG;
  const { routes, actions, assistant } = await startAssistant(t, config);
  assert.deepEqual(memoryActionIds(actions), []);
  assert.deepEqual(memoryRoutes(routes), []);
  assert.deepEqual(toolNames(assistant, "assistant").filter(name => name.startsWith("assistant_memory")), []);
});

test("an application that supplies its own conversations cannot keep the memory: boot refuses it", async () => {
  const runtime = createCapabilityRuntime({
    inputs: { "runtime.logger": silentLogger },
    providers: [
      EventProvider, ActionProvider,
      valueProvider("test.config", "runtime.config", APP_CONFIG),
      valueProvider("test.env", "runtime.env", {}),
      valueProvider("test.http", "runtime.http", { router: { register() {} } }),
      valueProvider("test.conversations", "assistant.conversations", { open() {} }),
      AssistantFeature
    ]
  });
  await assert.rejects(runtime.start(), /assistantServer\.assistant\.memory is "workspace", but the application supplies assistant\.conversations/u);
});
