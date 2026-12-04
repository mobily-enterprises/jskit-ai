import { isRecord } from "@jskit-ai/kernel/shared/support/normalize";
import { normalizeThinkingMessageText } from "./thinkingText.js";
import { conversationWithdrawnDraft } from "./turns.js";
import { conversationLogPageStart, normalizeConversationLogPagination } from "./pagination.js";

const MAX_AUTHOR_NAME = 160;

/**
 * A message author as a message keeps it, `{ id, name }` with a non-empty id and a trimmed name of at most 160
 * characters, or null for anything else.
 * @param {unknown} value
 * @returns {{ id: string, name: string } | null}
 */
function conversationMessageAuthor(value) {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id.trim()) return null;
  return { id: value.id.trim(), name: typeof value.name === "string" ? value.name.trim().slice(0, MAX_AUTHOR_NAME) : "" };
}

function normalizeConversationMessage(message = {}, { normalizeAttachments = value => Array.isArray(value) ? value : [] } = {}) {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return null;
  }
  const role = String(message.role || "").trim();
  const text = role === "thinking"
    ? normalizeThinkingMessageText(message.text)
    : String(message.text || "").trim();
  if (!role || !text) {
    return null;
  }
  const attachments = normalizeAttachments(message.attachments);
  const withdrawn = conversationWithdrawnDraft(message.withdrawn);
  const author = conversationMessageAuthor(message.author);
  return {
    at: String(message.at || "").trim(),
    ...(attachments.length ? { attachments } : {}),
    ...(author ? { author } : {}),
    ...(String(message.messageId || "").trim()
      ? { messageId: String(message.messageId).trim() }
      : {}),
    role,
    text,
    ...(message.receipt === false ? { receipt: false } : {}),
    ...(withdrawn ? { withdrawn } : {})
  };
}

function chronologicalConversationActivity(messages = []) {
  return [...messages].sort((left, right) => (
    String(left?.at || "").localeCompare(String(right?.at || ""))
  ));
}

function normalizeConversationTurn(turn = {}, index = 0, options = {}) {
  if (!turn || typeof turn !== "object" || Array.isArray(turn)) {
    return null;
  }
  const user = normalizeConversationMessage(turn.user, options);
  const assistant = normalizeConversationMessage(turn.assistant, options);
  const normalizedCommentary = Array.isArray(turn.commentary)
    ? turn.commentary.map(message => normalizeConversationMessage(message, options)).filter(Boolean)
    : [];
  const system = normalizeConversationMessage(turn.system, options);
  const normalizedThinking = Array.isArray(turn.thinking)
    ? turn.thinking.map(message => normalizeConversationMessage(message, options)).filter(Boolean)
    : [];
  const activityFromMessages = Array.isArray(turn.messages)
    ? turn.messages
      .map(message => normalizeConversationMessage(message, options))
      .filter((message) => ["commentary", "thinking"].includes(message?.role))
    : [];
  const activity = activityFromMessages.length
    ? activityFromMessages
    : chronologicalConversationActivity([...normalizedThinking, ...normalizedCommentary]);
  const commentary = activity.filter((message) => message.role === "commentary");
  const thinking = activity.filter((message) => message.role === "thinking");
  if (!system && !user && !assistant && !activity.length) {
    return null;
  }
  return {
    assistant,
    commentary,
    messages: [system, user, ...activity, assistant].filter(Boolean),
    ...(isRecord(turn.metadata) ? { metadata: turn.metadata } : {}),
    ...(system ? { system } : {}),
    thinking,
    turnId: String(turn.turnId || index + 1).trim(),
    user
  };
}

function applyConversationLogPatch(payload = {}, patch = null, options = {}) {
  if (patch?.type !== "upsert-turn" || !isRecord(patch.turn)) {
    return null;
  }
  const source = isRecord(payload) ? payload : {};
  const turns = Array.isArray(source.conversationLog) ? source.conversationLog : [];
  const turnId = String(patch.turn.turnId || "").trim();
  if (!turnId) {
    return null;
  }
  const existingIndex = turns.findIndex((turn) => String(turn?.turnId || "").trim() === turnId);
  const existing = turns[existingIndex];
  const updated = { ...existing, ...patch.turn };
  if (existing) {
    // An upsert adds delivered messages. An older partial turn must not remove
    // a saved answer or progress; authoritative history arrives through a fresh read.
    for (const role of ["system", "user", "assistant"]) {
      if (existing[role] && !updated[role]) {
        updated[role] = existing[role];
      }
    }
    const existingTurn = normalizeConversationTurn(existing, 0, options);
    const patchedTurn = normalizeConversationTurn(patch.turn, 0, options);
    for (const role of ["thinking", "commentary"]) {
      const messages = new Map();
      for (const message of [...(existingTurn?.[role] || []), ...(patchedTurn?.[role] || [])]) {
        // Timestamped progress without a message ID updates one saved file as
        // its text grows. Match that identity instead of retaining each version.
        const key = message.messageId || JSON.stringify(message.at
          ? [message.role, message.at]
          : [message.role, "", message.text]);
        messages.set(key, message);
      }
      updated[role] = chronologicalConversationActivity([...messages.values()]);
    }
    // A request turn can hold several saved replies (native continuations).
    // Keep each one; the latest reply still closes the message list.
    const replies = new Map();
    for (const message of [existing, patch.turn].flatMap(turn => Array.isArray(turn.messages)
      ? turn.messages.filter(message => message?.role === "assistant") : [turn.assistant].filter(Boolean))) {
      replies.set(message.messageId || JSON.stringify(message.at ? [message.at] : ["", message.text]), message);
    }
    if (!replies.size && updated.assistant) replies.set("", updated.assistant);
    const orderedReplies = chronologicalConversationActivity([...replies.values()]);
    updated.messages = [
      updated.system,
      updated.user,
      ...chronologicalConversationActivity([...updated.thinking, ...updated.commentary, ...orderedReplies.slice(0, -1)]),
      orderedReplies.at(-1)
    ].filter(Boolean);
  }
  const nextTurns = (existingIndex >= 0
    ? turns.map((turn, index) => index === existingIndex ? updated : turn)
    : [...turns, patch.turn]
  ).sort((left, right) => String(left?.turnId || "").localeCompare(
    String(right?.turnId || ""),
    undefined,
    {
      numeric: true
    }
  ));
  const pagination = normalizeConversationLogPagination(source.pagination);
  const limit = Number.parseInt(String(options.limit || ""), 10);
  const limitedTurns = Number.isFinite(limit) && limit > 0
    ? nextTurns.slice(pagination.pageUnit === "messages" ? conversationLogPageStart(nextTurns, limit) : -limit)
    : nextTurns;
  const wasTrimmed = limitedTurns.length < nextTurns.length;
  const hasMoreBefore = pagination.hasMoreBefore || wasTrimmed;
  const oldestTurnId = String(limitedTurns[0]?.turnId || "").trim();
  const beforeCursor = oldestTurnId === pagination.oldestTurnId
    ? pagination.nextBeforeTurnId || oldestTurnId
    : oldestTurnId;
  return {
    ...source,
    conversationLog: limitedTurns,
    pagination: {
      ...pagination,
      count: limitedTurns.length,
      hasMoreBefore,
      newestTurnId: String(limitedTurns.at(-1)?.turnId || "").trim(),
      nextBeforeTurnId: hasMoreBefore ? beforeCursor : "",
      oldestTurnId
    }
  };
}

export { conversationMessageAuthor, normalizeConversationMessage, normalizeConversationTurn, applyConversationLogPatch };
