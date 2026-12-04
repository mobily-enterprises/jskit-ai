import { normalizeObject, normalizeRecordId, normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import {
  isAssistantProgressOnlyText,
  parseJsonObject
} from "@jskit-ai/assistant-core/shared";
import { conversationMessageAuthor, conversationTurnsFromMessages, conversationWithdrawnDraft } from "@jskit-ai/assistant-core/shared/conversation";
import { useJskitText } from "../i18n.js";

const CONVERSATION_MESSAGE_STATUS = Object.freeze({
  streaming: "inProgress",
  done: "completed",
  error: "failed",
  canceled: "interrupted"
});

const TOOL_STATUS_KEY = "jskit.assistant.runtime.tool.status.";

/** A tool event's status in the active language; an unknown status is shown as given. */
function toolStatusText(status) {
  const { hasMessage, t } = useJskitText();
  const key = `${TOOL_STATUS_KEY}${status}`;
  return hasMessage(key) ? t(key) : String(status ?? "");
}

/**
 * The conversation's turns as the transcript shows them to its reader: each message's tool progress, and a person's
 * message by another person (in a conversation a workspace shares) with its author marked as not the reader's.
 * @param {object[]} messages
 * @param {object[]} [toolEvents]
 * @param {{ showToolActivity?: boolean, readerId?: string | null }} [options]
 */
function mapAssistantConversationTurns(messages, toolEvents = [], { showToolActivity = true, readerId = null } = {}) {
  const { t } = useJskitText();
  return conversationTurnsFromMessages(messages.map((message) => ({
    ...message,
    ...(message.author ? { author: { ...message.author, mine: message.author.id === String(readerId ?? "") } } : {}),
    messageId: String(message.id),
    status: CONVERSATION_MESSAGE_STATUS[message.status],
    progressUpdates: showToolActivity ? toolEvents
      .filter((event) => event.messageId === message.id)
      .map((event) => ({ id: event.id,
        text: t("jskit.assistant.runtime.tool.progress", { name: event.name, status: toolStatusText(event.status) }) })) : []
  })));
}

/**
 * A new local id with a prefix that says what it names.
 * @param {string} prefix
 */
function buildId(prefix) {
  // readable-check: allow method-probe - platform object: crypto.randomUUID exists only in a secure browser context
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }

  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeToolName(value) {
  return normalizeText(value) || "tool";
}

function interruptPendingToolEvents(toolEvents) {
  return (Array.isArray(toolEvents) ? toolEvents : []).map((toolEvent) => {
    if (normalizeText(toolEvent?.status).toLowerCase() !== "pending") {
      return toolEvent;
    }

    return {
      ...toolEvent,
      status: "interrupted"
    };
  });
}

function mapTranscriptEntriesToAssistantState(entries) {
  const sourceEntries = Array.isArray(entries) ? entries : [];
  const messages = [];
  const toolEventsById = new Map();
  let latestUserId = null;
  let currentAssistantId = null;
  const pendingAssociation = [];
  // A withdrawn draft saved on the redo's progress, which is not shown, waits for its turn's answer.
  let progressDraft = null;

  function ensureToolEvent(toolCallId, toolName) {
    const key = normalizeText(toolCallId) || buildId("tool_call");
    if (toolEventsById.has(key)) {
      return toolEventsById.get(key);
    }

    const next = {
      id: key,
      name: normalizeToolName(toolName),
      arguments: "",
      status: "pending",
      result: null,
      error: null
    };
    toolEventsById.set(key, next);
    return next;
  }

  for (const entry of sourceEntries) {
    const role = normalizeText(entry?.role).toLowerCase();
    const kind = normalizeText(entry?.kind).toLowerCase();
    const metadata = normalizeObject(entry?.metadata);
    const transcriptId = normalizeRecordId(entry?.id, { fallback: null });
    const messageId = transcriptId ? `transcript_${transcriptId}` : buildId("transcript");

    if (role === "user") progressDraft = null;
    if (kind === "commentary") progressDraft ||= conversationWithdrawnDraft(metadata.withdrawn);
    if (kind === "chat" && (role === "user" || role === "assistant")) {
      const text = entry?.contentText == null ? "" : String(entry.contentText);
      if (role === "assistant" && isAssistantProgressOnlyText(text)) {
        continue;
      }
      const withdrawn = role === "assistant" ? conversationWithdrawnDraft(metadata.withdrawn) || progressDraft : null;
      // The person who wrote a message of a conversation a workspace shares.
      const author = role === "user" ? conversationMessageAuthor(normalizeObject(metadata.conversationRuntime).author) : null;
      if (role === "assistant") progressDraft = null;

      messages.push({
        id: messageId,
        storedId: transcriptId,
        role,
        kind: "chat",
        text,
        ...(Array.isArray(metadata.attachments) ? { attachments: metadata.attachments } : {}),
        ...(withdrawn ? { withdrawn } : {}),
        ...(author ? { author } : {}),
        status: "done"
      });
      if (role === "user") {
        latestUserId = messageId;
        currentAssistantId = null;
        pendingAssociation.length = 0;
      } else {
        currentAssistantId = messageId;
        for (const event of pendingAssociation) event.messageId = messageId;
        pendingAssociation.length = 0;
      }
      continue;
    }

    if (kind === "tool_call") {
      const toolCallId = normalizeText(metadata.toolCallId) || `tool_call_${messageId}`;
      const toolEvent = ensureToolEvent(toolCallId, metadata.tool);
      toolEvent.arguments = String(entry?.contentText || "");
      toolEvent.status = "pending";
      toolEvent.messageId = currentAssistantId || latestUserId;
      pendingAssociation.push(toolEvent);
      continue;
    }

    if (kind === "tool_result") {
      const parsedResult = parseJsonObject(entry?.contentText);
      const toolCallId = normalizeText(metadata.toolCallId || parsedResult.toolCallId) || `tool_result_${messageId}`;
      const toolEvent = ensureToolEvent(toolCallId, metadata.tool || parsedResult.tool);
      const failed = parsedResult.ok === false || metadata.ok === false;
      toolEvent.status = failed ? "failed" : "done";
      toolEvent.result = failed ? null : parsedResult.result;
      toolEvent.error = failed ? parsedResult.error || metadata.error || null : null;
    }
  }

  return {
    messages,
    pendingToolEvents: interruptPendingToolEvents([...toolEventsById.values()])
  };
}

export {
  buildId,
  interruptPendingToolEvents,
  mapTranscriptEntriesToAssistantState,
  mapAssistantConversationTurns,
  normalizeToolName,
  toolStatusText
};
