import assert from "node:assert/strict";
import test from "node:test";
import { createConversationTurnDelivery } from "../src/server/conversation/conversationTurnDelivery.js";

// A native goal command's delivery, below the runtime: what reaches the native sender, and what is refused before it
// does. A goal never carries continuity or local files, which conversationGoals refuses before delivery for a runtime's
// own conversation; these are the delivery's own last checks, for any caller that reaches it.

/**
 * The delivery of one goal command, `set`, for a runtime's own conversation, or a host-bound one with `bound`.
 * `changeover` is what the continuity changeover gives the native sender; `attachments` resolves files; `dispatch`
 * runs the native engine. Access is allowed, and nothing is saved: a refused delivery writes nothing.
 */
function goalDelivery({ bound = false, changeover = {}, attachments, dispatch, attachmentIds = [] } = {}) {
  const dispatched = [];
  const delivery = createConversationTurnDelivery({
    storage: { async write() { assert.fail("A refused goal command saves nothing."); }, async read() { return null; } },
    streams: {}, events: { async access() {} },
    reads: { nativeHistory: async () => null, readTranscript: async () => [], findSubmittedTurn: async () => null },
    delivery: { nativeChangeover: (_entry, _context, _request, dispatchPrepared) => ({
      send: ({ input }) => dispatchPrepared({ ...input, ...changeover })
    }) },
    attachments: attachments || { resolve: () => assert.fail("This goal reads no attachment.") },
    persistCommentary: false, maximumContinuity: 10_000, maximumAttachmentBytes: 1024 * 1024
  });
  const entry = { id: "conversation", ...(bound ? { conversation: {
    prepareInput: async input => input, transcript: { history: async () => [] } } } : {}) };
  const active = { engine: "claude", segmentId: "claude:session-1", controller: new AbortController(), rejectionSaves: new Map(),
    nativeTurns: new Set(), driver: { attachmentTypes: ["text", "image", "localFile"], canonicalTranscript: false } };
  const request = { operation: "goal", context: {}, at: "2026-12-01T00:00:00.000Z", deliveryTiming() {},
    admission: Promise.withResolvers(),
    input: { messageId: "goal-1", origin: "user", text: "/goal Finish the checks", attachments: attachmentIds.map(attachmentId => ({ attachmentId })),
      goal: { action: "set", objective: "Finish the checks", expectedSegmentId: "claude:session-1", expectedGoalId: null } } };
  const deliver = () => delivery.deliverNative(entry, active, request, async prepared => {
    dispatched.push(prepared.input.messageId);
    return dispatch ? dispatch(prepared) : assert.fail("A refused goal command reaches no native engine.");
  });
  return { deliver, request, dispatched };
}

test("a goal that would carry a continuity briefing is refused: the briefing goes in a chat message first", async () => {
  const f = goalDelivery({ changeover: { contextText: "Earlier turns this engine has not seen." } });
  await assert.rejects(f.deliver(), { statusCode: 409, code: "conversation_briefing_before_terminal",
    message: "Send a chat message to deliver the saved continuity briefing before starting a native terminal or goal.",
    messageCode: "assistant.conversation.briefingBeforeTerminal" });
  assert.deepEqual(f.dispatched, []);
});

test("a goal whose attachment resolves to a local file is refused: a goal takes only extracted text or image bytes", async () => {
  const receipt = { attachmentId: "plan", fileName: "plan.pdf", size: 4, reference: "uploads/plan.pdf" };
  const f = goalDelivery({ attachmentIds: ["plan"], attachments: { resolve: async () => ({ attachments: [receipt],
    localFiles: [{ ...receipt, contentType: "application/pdf", path: "/attachments/plan.pdf" }] }) } });
  await assert.rejects(f.deliver(), { statusCode: 400, code: "conversation_goal_attachment_content_unsupported",
    message: "Native goals require extracted text or supported image bytes for attachments.",
    messageCode: "assistant.conversation.goalAttachmentContentUnsupported" });
  assert.deepEqual(f.dispatched, []);
});

test("a bound goal its host reports delivered, with no authored message stored, keeps the native result and says the receipt is unavailable", async () => {
  const native = { value: { ok: true, delivered: true, duplicate: true, messageId: "goal-1" } };
  const f = goalDelivery({ bound: true, dispatch: async () => native });
  await f.deliver();
  assert.deepEqual(f.dispatched, ["goal-1"]);
  const { nativeResult, error } = await f.request.admission.promise;
  assert.equal(nativeResult, native, "the host's own result, unchanged");
  assert.deepEqual({ statusCode: error.statusCode, code: error.code, message: error.message },
    { statusCode: 409, code: "conversation_receipt_unavailable", message: "The native receipt has no stored authored message." });
  assert.equal(f.request.accepted, undefined, "no canonical receipt was invented");
  assert.equal(f.request.finished, true);
});

test("an instruction whose native turn began finishing before it was sent is refused as never sent", async () => {
  const delivery = createConversationTurnDelivery({ storage: null, streams: {}, events: { async access() {} }, reads: {}, delivery: {},
    attachments: {}, persistCommentary: false, maximumContinuity: 1, maximumAttachmentBytes: 1 });
  const request = { operation: "send", context: {}, input: { messageId: "late", text: "Also check berth 7." } };
  const active = { controller: new AbortController(), finishing: true };
  await assert.rejects(delivery.beforeDispatch({ id: "conversation" }, active, request),
    { statusCode: 409, code: "conversation_steer_turn_finished", delivery: "not-sent",
      message: "The native turn finished before this instruction was sent. Send it as a new message.",
      messageCode: "assistant.conversation.turnFinishedBeforeSend" });
  active.finishing = false;
  await delivery.beforeDispatch({ id: "conversation" }, active, request);
});
