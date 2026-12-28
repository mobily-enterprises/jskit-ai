import assert from "node:assert/strict";
import test from "node:test";
import { retireOpenCodeConversationHistory } from "../src/server/conversation/openCodeNativeHistory.js";

const workdir = "/work/project";
const binding = { conversationId: "ses_root", workdir };

function message(sessionID, id, role, text, created) {
  return { info: { id, sessionID, role, time: { created } }, parts: [{ id: `prt_${id}`, type: "text", text }] };
}

// OpenCode's sessions, as its storage and control clients read and change them: a family of a root and its children.
function openCode() {
  const sessions = new Map();
  const add = (id, { parentID, directory = workdir, status = "idle", messages = [] } = {}) =>
    sessions.set(id, { info: { id, directory, ...(parentID ? { parentID } : {}), time: { created: 1_000, updated: 2_000 } }, status, messages });
  const notFound = () => Object.assign(new Error("Session not found."), { statusCode: 404 });
  const deleted = [];
  // Each page holds one message, newest first, as `before` cursors read OpenCode's history.
  const page = (id, before) => {
    const messages = sessions.get(id).messages;
    const end = before ? Number(before) : messages.length;
    return { data: end > 0 ? [messages[end - 1]] : [], nextCursor: end > 1 ? String(end - 1) : null };
  };
  const storageClient = {
    async readConversationStorage(id) { if (!sessions.has(id)) throw notFound(); return structuredClone(sessions.get(id).info); },
    async listConversationChildren(id) {
      return [...sessions.values()].filter(session => session.info.parentID === id).map(session => structuredClone(session.info));
    },
    async readConversationStoragePage(id, { before }) { return structuredClone(page(id, before)); }
  };
  const controlClient = {
    async sessionStatus(id) { return { type: sessions.get(id)?.status || "idle" }; },
    async messages(id) { return { data: structuredClone(sessions.get(id).messages), nextCursor: null }; },
    async deleteSession(id) {
      deleted.push(id);
      // Deleting a session deletes its children with it.
      const family = [id];
      for (let index = 0; index < family.length; index += 1) {
        for (const session of sessions.values()) if (session.info.parentID === family[index]) family.push(session.info.id);
      }
      for (const member of family) sessions.delete(member);
    }
  };
  return { sessions, add, deleted, storageClient, controlClient, page };
}

// The host preserves every conversation's full export before it allows deletion.
function preservingHost(preserved = []) {
  return async inventory => {
    for (const { conversationId } of inventory.conversations) {
      const records = [];
      await inventory.exportConversation(conversationId, async record => { records.push(record); });
      preserved.push({ conversationId, records });
    }
    return { preserved: true, exclusive: true };
  };
}

test("retiring an OpenCode family exports every conversation in full, then deletes the family once", async () => {
  const native = openCode();
  native.add("ses_root", { messages: [message("ses_root", "msg_a1", "user", "Plan the trip.", 1),
    message("ses_root", "msg_a2", "assistant", "Here is the plan.", 2)] });
  native.add("ses_child", { parentID: "ses_root", messages: [message("ses_child", "msg_b1", "assistant", "Checked the trains.", 3)] });
  const preserved = [];
  const retired = await retireOpenCodeConversationHistory(native.storageClient, native.controlClient, binding,
    { beforeDelete: preservingHost(preserved) });
  assert.deepEqual(retired, { ok: true, alreadyAbsent: false, conversationIds: ["ses_child", "ses_root"] });
  assert.deepEqual(native.deleted, ["ses_root"]);
  assert.equal(native.sessions.size, 0);
  assert.deepEqual(preserved.map(({ conversationId, records }) => [conversationId, records.map(record => record.type === "thread"
    ? ["thread", record.thread.id] : ["message", record.message.info.id, record.text[0]?.text])]), [
    ["ses_child", [["thread", "ses_child"], ["message", "msg_b1", "Checked the trains."]]],
    ["ses_root", [["thread", "ses_root"], ["message", "msg_a2", "Here is the plan."], ["message", "msg_a1", "Plan the trip."]]]
  ]);
  // A family already gone is retired with nothing to delete.
  assert.deepEqual(await retireOpenCodeConversationHistory(native.storageClient, native.controlClient, binding,
    { beforeDelete: preservingHost() }), { ok: true, alreadyAbsent: true, conversationIds: [] });
  assert.deepEqual(native.deleted, ["ses_root"]);
});

test("retiring an OpenCode family refuses one it cannot inspect exactly, and deletes nothing", async () => {
  const idle = "OpenCode retirement requires an idle native family in the exact saved directory.";
  for (const [label, prepare, message] of [
    ["a working root", native => { native.add("ses_root", { status: "busy" }); }, idle],
    ["a root in another directory", native => { native.add("ses_root", { directory: "/work/other" }); }, idle],
    ["a working child", native => { native.add("ses_root"); native.add("ses_child", { parentID: "ses_root", status: "busy" }); }, idle],
    ["a child in another directory", native => { native.add("ses_root"); native.add("ses_child", { parentID: "ses_root", directory: "/work/other" }); },
      "OpenCode child directory differs from its saved owner."],
    ["a cyclic family", native => {
      native.add("ses_root", { parentID: "ses_child" });
      native.add("ses_child", { parentID: "ses_root" });
    }, "OpenCode native family is cyclic or exceeds its inventory limit."],
    ["a family over its inventory limit", native => {
      native.add("ses_root");
      for (let index = 0; index < 1000; index += 1) native.add(`ses_child_${index}`, { parentID: "ses_root" });
    }, "OpenCode native family is cyclic or exceeds its inventory limit."]
  ]) {
    const native = openCode();
    prepare(native);
    let asked = false;
    await assert.rejects(retireOpenCodeConversationHistory(native.storageClient, native.controlClient, binding,
      { beforeDelete: async () => { asked = true; return { preserved: true, exclusive: true }; } }), { message }, label);
    assert.equal(asked, false, `${label}: the host is not asked to preserve it`);
    assert.deepEqual(native.deleted, [], `${label}: nothing is deleted`);
  }
});

test("retiring an OpenCode family refuses an export OpenCode cannot page exactly, and deletes nothing", async () => {
  const pages = "OpenCode returned an incomplete or invalid native message page.";
  const messages = [message("ses_root", "msg_a1", "user", "Plan the trip.", 1), message("ses_root", "msg_a2", "assistant", "Here is the plan.", 2)];
  for (const [label, readPage, refusal] of [
    ["two messages on a page", () => ({ data: structuredClone(messages), nextCursor: null }), pages],
    ["an empty page with a cursor", () => ({ data: [], nextCursor: "1" }), pages],
    ["a blank cursor", () => ({ data: [structuredClone(messages[1])], nextCursor: "" }), pages],
    ["a cursor over 8192 characters", () => ({ data: [structuredClone(messages[1])], nextCursor: "x".repeat(8193) }), pages],
    ["no message list", () => ({ nextCursor: null }), pages],
    ["a repeated message", (before) => ({ data: [structuredClone(messages[1])], nextCursor: before ? null : "1" }),
      "OpenCode returned an invalid or duplicate native message."],
    ["another session's message", () => ({ data: [message("ses_other", "msg_x", "user", "Elsewhere.", 1)], nextCursor: null }),
      "OpenCode returned an invalid or duplicate native message."],
    ["a message without a role", () => ({ data: [{ ...structuredClone(messages[1]), info: { id: "msg_a2", sessionID: "ses_root" } }], nextCursor: null }),
      "OpenCode returned an invalid or duplicate native message."],
    ["a repeated cursor", (before) => ({ data: [message("ses_root", before ? "msg_a1" : "msg_a2", "user", "Words.", 1)], nextCursor: "1" }),
      "OpenCode repeated a native history cursor."]
  ]) {
    const native = openCode();
    native.add("ses_root", { messages });
    native.storageClient.readConversationStoragePage = async (_id, { before }) => readPage(before);
    await assert.rejects(retireOpenCodeConversationHistory(native.storageClient, native.controlClient, binding,
      { beforeDelete: preservingHost() }), { message: refusal }, label);
    assert.deepEqual(native.deleted, [], `${label}: nothing is deleted`);
    assert.equal(native.sessions.size, 1);
  }
  // A conversation that starts working while the host preserves it is not exported, and not deleted.
  const native = openCode();
  native.add("ses_root", { messages });
  await assert.rejects(retireOpenCodeConversationHistory(native.storageClient, native.controlClient, binding, {
    beforeDelete: async inventory => {
      native.sessions.get("ses_root").status = "busy";
      return preservingHost()(inventory);
    } }), { message: "OpenCode native export requires the exact idle conversation." });
  assert.deepEqual(native.deleted, []);
});
