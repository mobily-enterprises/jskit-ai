// The refusals the conversation runtime gives its callers, and the error texts its saved state keeps.
import { resolveActor } from "@jskit-ai/kernel/server/actions/actionContributorHelpers";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";

/**
 * A refusal for the caller. code is its own value, or one a client branches on
 * shared with other sentences; messageCode names this sentence so a client can
 * show it in the user's language.
 */
function failure(message, code, statusCode = 409, { messageCode, messageParams } = {}) {
  return new AppError(statusCode, message, { code, ...(messageCode ? { messageCode, messageParams } : {}) });
}

/** A native delivery result keeps its own sentence and messageCode when it has one. */
function deliveryFailure(delivered) {
  const code = delivered?.code || "conversation_delivery_uncertain";
  return delivered?.error
    ? failure(delivered.error, code, 409, delivered)
    : failure("Native delivery could not be confirmed.", code, 409, { messageCode: "assistant.conversation.deliveryUnconfirmed" });
}

// Error texts that conversation state keeps, including saved records written by
// earlier releases and the API engine's turn failures. A snapshot or event names
// them so a client can show them in the user's language; any other error text is
// shown as sent.
const STATE_ERROR_MESSAGES = Object.freeze([
  { message: "This conversation exceeds the configured API history limit. Start another conversation or increase the limit.",
    messageCode: "assistant.conversation.apiHistoryLimit" },
  { message: "The model reached its output token limit before completing the answer. Increase maxOutputTokens in the conversation limits.",
    messageCode: "assistant.conversation.outputTokenLimit" },
  { message: "The model stream ended without confirming its application tool calls.", messageCode: "assistant.conversation.toolCallsUnconfirmed" },
  { message: "The model stream ended without confirming a completed answer.", messageCode: "assistant.conversation.answerUnconfirmed" },
  { message: "Application tool progress text exceeds the configured API limit.", messageCode: "assistant.conversation.toolProgressLimit" },
  { message: "The assistant exceeded the configured final reply limit.", messageCode: "assistant.conversation.finalReplyLimit" },
  { message: "Conversation updates exceed the configured history budget. Renew the context with a continuity briefing before continuing.",
    messageCode: "assistant.conversation.historyBudgetExceeded" },
  { message: "The continuity briefing exceeds the configured history budget.", messageCode: "assistant.conversation.briefingBudgetExceeded" },
  { message: "Assistant provider is not configured.", messageCode: "assistant.provider.notConfigured" },
  { message: "The previous submission was interrupted. Check delivery before submitting it again.",
    messageCode: "assistant.conversation.submissionInterrupted" },
  { message: "The application restarted before this answer completed. The request was not replayed.",
    messageCode: "assistant.conversation.restartInterrupted" },
  { message: "The server running this answer stopped before it completed. The request was not replayed.",
    messageCode: "assistant.conversation.serverStopped" },
  { message: "Copied into a stopped development environment. This request was not replayed.",
    messageCode: "assistant.conversation.copiedInterrupted" },
  { message: "The application operation result could not be saved. Restore storage access and retry saving.",
    messageCode: "assistant.conversation.operationResultUnsaved" },
  { message: "Conversation progress could not be saved. Restore access to its storage before continuing.",
    messageCode: "assistant.conversation.progressUnsaved" },
  { message: "The conversation request exceeded its time limit.", messageCode: "assistant.conversation.requestTimedOut" },
  { message: "Work stopped.", messageCode: "assistant.conversation.workStopped" },
  { message: "The answer a check sent back was rewritten without any words to show.", messageCode: "assistant.conversation.rewriteEmpty" },
  { message: "Stopped by user.", messageCode: "assistant.conversation.stoppedByUser" }
]);

// What stopped a turn, by its `by` field: its sentence, which names no time, and the code and parameters a client
// translates it with. The stop's UTC moment stays a field (`at`), for a client to show in its viewer's time zone.
const STOPS = Object.freeze({
  person: { messageCode: "assistant.conversation.stoppedBy", sentence: ({ name }) => `Stopped by ${name}.`, params: ({ name }) => ({ name }) },
  // A signed-in person with no display name: an email or an id is never shown to the others who see the conversation.
  someone: { messageCode: "assistant.conversation.stoppedBySomeone", sentence: () => "Stopped by someone.", params: () => ({}) },
  // A new message in the conversation stopped the answer being written (a surface that interrupts), naming its sender.
  message: { messageCode: "assistant.conversation.stoppedByMessage", sentence: ({ name }) => `Stopped by ${name}'s message.`,
    params: ({ name }) => ({ name }) },
  someoneMessage: { messageCode: "assistant.conversation.stoppedBySomeoneMessage", sentence: () => "Stopped by a new message.",
    params: () => ({}) },
  application: { messageCode: "assistant.conversation.stoppedByApplication", sentence: () => "Stopped by the application.", params: () => ({}) },
  timeLimit: { messageCode: "assistant.conversation.requestTimedOut", sentence: () => "The conversation request exceeded its time limit.",
    params: () => ({}) },
  shutdown: { messageCode: "assistant.conversation.stoppedOnClose", sentence: () => "Stopped when the application shut down.", params: () => ({}) }
});

function stopKind(stopped) {
  if (!stopped || !["person", "message", "application", "timeLimit", "shutdown"].includes(stopped.by) || typeof stopped.at !== "string") return null;
  if (stopped.by !== "person" && stopped.by !== "message") return STOPS[stopped.by];
  if (stopped.name === undefined) return stopped.by === "message" ? STOPS.someoneMessage : STOPS.someone;
  return typeof stopped.name === "string" && stopped.name ? STOPS[stopped.by] : null;
}

/**
 * The code, parameters and stop fields a state's error is shown with: a stop's from its fields, when the error is that
 * stop's sentence; a known saved sentence's code otherwise. A sentence alone never says who stopped a turn.
 * @param {string} error
 * @param {{ by: string, name?: string, at: string } | null} [stopped] The stop the error came with, if any.
 */
function stateErrorFields(error, stopped = null) {
  const kind = stopKind(stopped);
  if (kind && kind.sentence(stopped) === error) return { errorMessageCode: kind.messageCode, errorMessageParams: kind.params(stopped), stopped };
  const known = STATE_ERROR_MESSAGES.find(entry => entry.message === error);
  return known ? { errorMessageCode: known.messageCode, errorMessageParams: {} } : {};
}

/**
 * Why a turn stopped, as every engine's stopped turn says it: the signed-in person of the Stop request's context, or
 * what stopped it when no person did, and the moment. The name is the person's display name from the server's
 * context, never the request's input, and never an email or an id, which everyone who sees the conversation would
 * read: a person without one is "someone" (no `name`). Who and when are fields (`stopped`); the sentence names no time.
 * @param {object | undefined} context The Stop request's context; none when the runtime closes.
 * @param {{ timeLimit?: boolean, byMessage?: boolean }} [options] timeLimit: the application's time limit stopped the
 *   turn; byMessage: the context's person stopped it by sending a new message, not by pressing Stop.
 * @returns {{ message: string, messageCode: string, messageParams: Record<string, string>,
 *   stopped: { by: "person" | "message" | "application" | "timeLimit" | "shutdown", name?: string, at: string } }}
 */
function conversationStop(context, { timeLimit = false, byMessage = false } = {}) {
  const at = new Date().toISOString();
  const person = context ? resolveActor(context) : null;
  const name = String(person?.displayName || "").trim();
  const by = byMessage ? "message" : "person";
  const stopped = timeLimit ? { by: "timeLimit", at } : !context ? { by: "shutdown", at } : !person ? { by: "application", at }
    : name ? { by, name, at } : { by, at };
  const kind = stopKind(stopped);
  return { message: kind.sentence(stopped), messageCode: kind.messageCode, messageParams: kind.params(stopped), stopped };
}

/**
 * Whether `stop` is a stop as conversationStop words it: its sentence is its kind's sentence for its fields.
 * @param {unknown} stop
 */
function isConversationStop(stop) {
  const kind = stopKind(stop?.stopped);
  return Boolean(kind) && kind.sentence(stop.stopped) === stop.message;
}

/**
 * The abort reason a stop ends a turn's work with: its sentence, and who and when as its `stopped` field.
 * @param {ReturnType<typeof conversationStop>} stop
 */
function stopReason(stop) {
  return Object.assign(new Error(stop.message), { stopped: stop.stopped, messageCode: stop.messageCode, messageParams: stop.messageParams });
}

/**
 * What an engine records for the end of a turn the runtime stopped running: a stop's sentence and fields (see
 * stopReason), or a failure's message with no `stopped`, which an engine records as that failure, never as anyone's
 * stop. None when there is no reason.
 * @param {unknown} reason The runtime's abort reason, or the failure that ended the turn.
 * @returns {{ message: string, stopped?: { by: string, name?: string, at: string } } | null}
 */
function turnEnding(reason) {
  if (reason?.stopped) return { message: reason.message, stopped: reason.stopped };
  const message = String(reason?.message || "").trim();
  return message ? { message } : null;
}

export { conversationStop, isConversationStop, deliveryFailure, failure, stateErrorFields, stopReason, turnEnding };
