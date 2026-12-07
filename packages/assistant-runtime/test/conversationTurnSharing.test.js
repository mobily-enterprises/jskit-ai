import assert from "node:assert/strict";
import test from "node:test";
import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { EventProvider } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createCapabilityRuntime } from "@jskit-ai/kernel/shared/capabilities";
import { createConversationRuntime, createMemoryConversationStorage } from "@jskit-ai/assistant-core/server/conversation";
import { AssistantFeature } from "../src/server/AssistantProvider.js";

// An application that supplies its own conversations (assistant.conversations) keeps a conversation's running turn,
// its Stop and its steers in its storage's turn leases, so a request on any server finds them. A storage without
// them stops a staging or production server at startup, naming what to add, unless the application says it runs as
// one server only.

/** A storage whose own adapter keeps turn leases beside its records. */
function storageWithTurnLeases() {
  const records = createMemoryConversationStorage();
  const leases = new Map();
  return {
    read: records.read,
    write: records.write,
    deleteConversation: records.deleteConversation,
    async readTurnLease(scope) { return structuredClone(leases.get(scope) ?? null); },
    async writeTurnLease(scope, version, lease) {
      if ((leases.get(scope)?.version ?? 0) !== version) return false;
      leases.set(scope, { version: version + 1, lease: structuredClone(lease) });
      return true;
    }
  };
}

async function start(t, { storage, env, logger = silentLogger }) {
  const conversations = createConversationRuntime({ storage, authorize: () => true });
  t.after(() => conversations.close());
  const host = createCapabilityRuntime({ providers: [EventProvider, ActionProvider, AssistantFeature], inputs: {
    "runtime.logger": logger, "runtime.config": {}, "runtime.env": env,
    "runtime.http": { router: { register() {} } },
    "assistant.conversations": conversations
  } });
  await host.start();
  t.after(() => host.shutdown());
}

test("a production server whose supplied conversations keep no turn leases refuses to start, naming the methods and the acknowledgement", async t => {
  await assert.rejects(start(t, { storage: createMemoryConversationStorage(), env: { APP_ENV: "production", NODE_ENV: "production" } }), {
    message: "assistant.conversations keeps its conversations in a storage without readTurnLease() and writeTurnLease(), so a conversation's " +
      "running turn, its Stop and its steers stay in the memory of the server running it, and a request that reaches another server does " +
      "not find them. With APP_ENV=production, add readTurnLease(scope) and writeTurnLease(scope, version, lease) to the storage given to " +
      "createConversationRuntime (verifyConversationStorageContract from @jskit-ai/assistant-core/testing/conversation-storage checks them), " +
      "or, when the application runs as one server only, set JSKIT_ASSISTANT_CONVERSATIONS_STAGING_OR_PRODUCTION_ACK=true."
  });
});

test("a staging server starts with turn leases, or with the one-server acknowledgement", async t => {
  await start(t, { storage: storageWithTurnLeases(), env: { APP_ENV: "staging", NODE_ENV: "production" } });
  await start(t, { storage: createMemoryConversationStorage(),
    env: { APP_ENV: "staging", NODE_ENV: "production", JSKIT_ASSISTANT_CONVERSATIONS_STAGING_OR_PRODUCTION_ACK: "true" } });
});

test("a development server starts without turn leases, and its log names the gap", async t => {
  const warnings = [];
  const logger = { ...silentLogger, warn: (fields, message) => warnings.push({ fields, message }) };
  await start(t, { storage: createMemoryConversationStorage(), env: { APP_ENV: "development" }, logger });
  const warning = warnings.find(entry => entry.fields?.missingTurnLeaseMethods);
  assert.deepEqual(warning.fields.missingTurnLeaseMethods, ["readTurnLease", "writeTurnLease"]);
  assert.match(warning.message, /Add them before running more than one server\.$/u);
});
