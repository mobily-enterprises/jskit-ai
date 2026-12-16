import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createClaudeConversationOwner } from "../src/server/conversation/claudeTurn.js";
import { claudeNativeMessageId } from "../src/server/conversation/claudeHistory.js";
import { hostNoteText } from "../src/server/conversation/afterCompaction.js";
import { eventually } from "./fixtures/eventually.js";

const conversationId = "0b4c5d6e-7f80-4a91-8b2c-3d4e5f607182";

// An owner whose Claude acknowledges and begins every written input at once, as it does an input it reads.
async function claudeOwnerFixture(t, afterCompaction, logger = undefined) {
  const root = await mkdtemp(path.join(os.tmpdir(), "claude-after-compaction-"));
  const context = { key: root, workdir: root };
  const saved = new Map();
  const inputs = [];
  const events = [];
  const owner = createClaudeConversationOwner({ configRoot: root, afterCompaction, ...(logger ? { logger } : {}),
    store: {
      select() {},
      read: (_context, id) => saved.get(id),
      async save(entry) { saved.set(entry.id, JSON.stringify({ turnId: entry.turn?.id, state: entry.turn?.state })); },
      async hasMessage() { return false; },
      readSessionConversations: () => ({ ids: [...saved.keys()], context })
    },
    preparation: {
      context: async () => context,
      entry: () => ({ options: { mainId: conversationId }, check() {} }),
      check() {},
      account: () => ({ identity: "account-a", providerId: "anthropic" }),
      async configuration() { return { systemPrompt: "Host instructions", settings: {}, model: "sonnet" }; },
      async message(_entry, _input, { message }) { return message; }
    },
    process: {
      configure() { return {}; },
      async create(options) {
        const native = { executionId: "execution-0", options,
          async stop() { return { scopeEmpty: true, exited: true }; },
          client: {
            async request() { return {}; },
            async send(message, { messageId }) {
              inputs.push({ message, messageId });
              await options.onEvent({ type: "user", uuid: messageId, session_id: options.sessionId });
            },
            async interrupt() {}
          } };
        await options.onStarted(native.executionId, () => native.stop());
        return native;
      }
    },
    async onEvent(_entry, event) { events.push(event); }
  });
  const entry = await owner.open(context, { mainId: conversationId });
  t.after(async () => {
    for (const retained of owner.entries.values()) await owner.close(retained);
    await rm(root, { recursive: true, force: true });
  });
  const frame = input => entry.process.options.onEvent({ session_id: conversationId, ...input });
  await owner.send(entry, { message: "Plan the release", messageId: "request" });
  return { owner, entry, inputs, events, frame, turnId: claudeNativeMessageId("request") };
}

// Claude's answer that ends the turn's loop.
async function finish(f) {
  await f.frame({ type: "assistant", uuid: "answer", message: { id: "answer-api", stop_reason: "end_turn",
    content: [{ type: "text", text: "Released." }] } });
  await f.frame({ type: "result", subtype: "success", result: "Released." });
  const result = await f.entry.completion.promise;
  assert.equal(result.status, "completed");
  assert.equal(result.turnId, f.turnId);
  assert.equal(f.entry.turn.active, false);
}

test("a compaction mid-turn asks afterCompaction once and steers its text into the same running turn as a host note", async t => {
  const calls = [];
  const f = await claudeOwnerFixture(t, details => {
    calls.push(details);
    return "Re-read the release plan.";
  });
  await f.frame({ type: "system", subtype: "status", status: "compacting" });
  await f.frame({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual" } });
  await eventually(() => f.inputs.length === 2, "the host note was steered");
  assert.deepEqual(calls, [{ conversationId, turnId: f.turnId, trigger: "manual" }]);
  assert.equal(f.inputs[1].message, hostNoteText("Re-read the release plan."));
  assert.equal(f.entry.turn.id, f.turnId, "the note joins the running turn");
  assert.equal(f.entry.turn.active, true);
  assert.equal(f.owner.snapshot(f.entry).phase, "", "the compaction phase ended");
  assert.equal(f.events.filter(event => event.type === "admit-message").length, 1, "only the person's message is recorded");
  assert.equal(f.events.filter(event => event.type === "admitted").length, 1, "the note is not announced as an authored message");
  await finish(f);
  assert.equal(calls.length, 1);
});

test("a compaction without a trigger is automatic; an empty answer steers nothing", async t => {
  const calls = [];
  const f = await claudeOwnerFixture(t, async details => {
    calls.push(details);
    return "";
  });
  await f.frame({ type: "system", subtype: "compact_boundary" });
  await eventually(() => calls.length === 1, "afterCompaction was asked");
  assert.deepEqual(calls, [{ conversationId, turnId: f.turnId, trigger: "auto" }]);
  await finish(f);
  assert.equal(f.inputs.length, 1, "nothing was steered");
});

test("an afterCompaction that throws is logged and leaves the turn to finish untouched", async t => {
  const warnings = [];
  const logger = { debug() {}, info() {}, warn: (...args) => warnings.push(args), error() {} };
  let calls = 0;
  const f = await claudeOwnerFixture(t, () => {
    calls++;
    throw new Error("host down");
  }, logger);
  await f.frame({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto" } });
  await eventually(() => warnings.length === 1, "the failure was logged");
  assert.equal(calls, 1);
  assert.equal(warnings[0][0].error.message, "host down");
  assert.deepEqual({ ...warnings[0][0], error: undefined }, { error: undefined, conversationId, turnId: f.turnId, trigger: "auto" });
  assert.match(warnings[0][1], /afterCompaction failed/u);
  await finish(f);
  assert.equal(f.inputs.length, 1, "nothing was steered");
});
