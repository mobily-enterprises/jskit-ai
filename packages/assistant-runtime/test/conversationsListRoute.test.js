import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createRouter } from "../../kernel/server/http/lib/router.js";
import { registerRoutes as registerFastifyRoutes } from "../../kernel/server/http/lib/routeRegistration.js";
import { registerApiErrorHandler } from "../../kernel/server/http/errorHandling.js";
import { createAssistantActions } from "../src/server/actions.js";
import { registerRoutes } from "../src/server/registerRoutes.js";
import { createChatService } from "../src/server/services/chatService.js";
import { createTranscriptService } from "../src/server/services/transcriptService.js";
import { createTestAssistantStore } from "./support/assistantStore.js";
import { assistantDatabase } from "./support/chatStreamServer.js";

const config = Object.freeze({
  surfaceDefinitions: { assistant: { enabled: true, requiresWorkspace: false } },
  assistantSurfaces: { assistant: { settingsSurfaceId: "assistant", configScope: "global" } }
});

// The saved-conversations list as an application serves it: the assistant's SQL repositories on SQLite, its chat
// service and actions, and its routes on Fastify, with the signed-in user "1".
async function listApp(t) {
  const db = await assistantDatabase();
  const store = await createTestAssistantStore(db);
  const app = Fastify();
  t.after(async () => {
    await app.close();
    await store.close();
    await db.destroy();
  });

  const transcriptService = createTranscriptService({ conversationsRepository: store.conversations, messagesRepository: store.messages });
  const chatService = createChatService({
    transcriptService,
    turnRequests: store.turnRequests, turnLeases: store.turnLeases,
    appConfig: config
  });
  const actions = createActionCatalogue();
  actions.register({ contributorId: "test.assistant", domain: "assistant", actions: createAssistantActions({ config, chatService, assistantConfigService: {} }) });
  actions.registerContextContributor({ id: "test.actor", contribute: () => ({ actor: { id: "1" } }) });
  const router = createRouter();
  registerRoutes(router, { config });
  registerApiErrorHandler(app);
  registerFastifyRoutes(app, { routes: router.list(), actions });
  return { app, conversations: store.conversations, transcriptService };
}

test("the saved-conversations list answers its conversations over HTTP, without their runtime metadata", async (t) => {
  const { app, conversations } = await listApp(t);
  const saved = await conversations.create({ createdByUserId: "1", surfaceId: "assistant", title: "Order follow-up",
    metadata: { runtime: { systemPrompt: "Answer briefly." } } });

  const response = await app.inject({ method: "GET", url: "/api/assistant/assistant/conversations", headers: { "x-jskit-surface": "assistant" } });

  // Before, the route serialized each item with the conversation's read schema, which requires metadata: a 500.
  assert.equal(response.statusCode, 200, response.body);
  const { data } = response.json();
  assert.deepEqual(data.map((item) => [item.type, item.id, item.attributes.title]), [["assistant-conversations", saved.id, "Order follow-up"]]);
  assert.equal(Object.hasOwn(data[0].attributes, "metadata"), false);
  assert.equal(data[0].attributes.createdByUserId, "1");
});

test("a conversation's messages are refused for an id that is no record id, naming the field", async (t) => {
  const { transcriptService } = await listApp(t);
  const surface = { targetSurfaceId: "assistant", runtimeSurfaceRequiresWorkspace: false, sharedConversations: false };
  for (const conversationId of ["", "  ", "not-an-id", null]) {
    await assert.rejects(transcriptService.getConversationMessagesForUser(surface, null, { id: "1" }, conversationId), {
      status: 400, code: "validation_failed",
      details: { fieldErrors: { conversationId: "conversationId must be a valid record id." },
        fieldErrorCodes: { conversationId: { code: "assistant.runtime.conversation.idInvalid", params: {} } } }
    }, JSON.stringify(conversationId));
  }
});
