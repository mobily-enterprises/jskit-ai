import { normalizeNullableText } from "./normalize.js";
import {
  CONVERSATION_LOG_PAGE_ROLES,
  conversationLogPageTurns,
  conversationLogPageWindow
} from "../../shared/conversation/pagination.js";

/** The time a transcript records when its owner supplies no clock. */
function currentDate() {
  return new Date();
}

/**
 * Conversation policy, independent of database, filesystem, identity and HTTP.
 * @param {object} options
 * @param {import("../types.js").ConversationStorage} options.storage
 * @param {() => Date} [options.clock]
 * @param {boolean} [options.applicationTurns]
 */
export function createConversationTranscript({ storage, clock = currentDate, applicationTurns = false }) {
  // readable-check: allow method-probe - input validation: the application's storage adapter must offer read and write
  if (typeof storage?.read !== "function" || typeof storage?.write !== "function") {
    throw new TypeError("Conversation storage requires read(scope, callback) and write(scope, callback).");
  }

  // With `afterTurnId`, only the turns after it (those a summary doesn't cover).
  async function readConversationLog(scope, { presentation = false, afterTurnId = "" } = {}) {
    if (typeof presentation !== "boolean") throw new TypeError("Transcript presentation requires an explicit boolean.");
    return storage.read(scope, async (transaction) => {
      const read = afterTurnId ? transaction.readTurnsAfter(afterTurnId)
        : Promise.all((await transaction.listTurnIds()).map((id) => transaction.readTurn(id)));
      const turns = (await read).filter(hasMessages);
      return presentation ? turns.filter(turn => !isCompletedEnvelopeTurn(turn)) : turns;
    });
  }

  async function readConversationLogPage(scope, { beforeTurnId = "", limit = 0, presentation = false, pageUnit = "turns" } = {}) {
    if (typeof presentation !== "boolean") throw new TypeError("Transcript presentation requires an explicit boolean.");
    if (!["turns", "messages"].includes(pageUnit)) throw new TypeError("Transcript pageUnit must be turns or messages.");
    return storage.read(scope, async (transaction) => {
      // Every page counts and cuts only the turns it can show, so a turn without messages never shortens a page.
      const shown = await shownTurns(transaction, presentation);
      const ids = shown.facts.map(fact => fact.turnId);
      const before = normalizeNullableText(beforeTurnId);
      const requestedLimit = Number.parseInt(String(limit || ""), 10);
      const pageLimit = Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 100) : 0;
      let page;
      if (pageUnit === "messages") {
        const window = conversationLogPageWindow(shown.facts, { beforeTurnId: before, limit: pageLimit });
        page = {
          conversationLog: conversationLogPageTurns(await shown.read(ids.slice(window.startTurn, window.endTurn)), window),
          hasMoreBefore: window.hasMoreBefore,
          nextBeforeTurnId: window.nextBeforeTurnId
        };
      } else {
        const end = before && ids.includes(before) ? ids.indexOf(before) : ids.length;
        const start = pageLimit ? Math.max(0, end - pageLimit) : 0;
        const selected = ids.slice(start, end);
        page = {
          conversationLog: await shown.read(selected),
          hasMoreBefore: start > 0,
          nextBeforeTurnId: start > 0 ? ids[start] : ""
        };
      }
      const turns = page.conversationLog;
      return {
        conversationLog: turns,
        pagination: {
          ...(pageUnit === "messages" ? { pageUnit } : {}),
          beforeTurnId: before,
          count: turns.length,
          hasMoreBefore: page.hasMoreBefore,
          limit: pageLimit,
          newestTurnId: turns.at(-1)?.turnId || "",
          nextBeforeTurnId: page.nextBeforeTurnId,
          oldestTurnId: turns[0]?.turnId || "",
          totalTurnCount: ids.length
        }
      };
    });
  }

  async function tailTurn(transaction) {
    const ids = await transaction.listTurnIds();
    return ids.length ? transaction.readTurn(ids.at(-1)) : null;
  }

  async function append(scope, role, { text = "", messageId = "", at = "", attachments = [], data, turnMetadata = null, requireOpenTurn = false, outputId = "", turnId: requestedTurnId = "" } = {}) {
    const messageText = normalizeNullableText(text);
    const id = normalizeNullableText(messageId);
    if (!messageText && !(role === "user" && Array.isArray(attachments) && attachments.length)) return null;
    return storage.write(scope, async (transaction) => {
      if (id && await transaction.hasMessage(id)) return null;
      const createdAt = new Date(at || clock());
      const targetId = ["assistant", "commentary", "thinking"].includes(role) ? normalizeNullableText(requestedTurnId) : "";
      const target = targetId ? await transaction.readTurn(targetId) : null;
      if (targetId && !target) throw new Error("The native output's original turn no longer exists.");
      const tail = target || (["assistant", "commentary", "thinking"].includes(role) ? await tailTurn(transaction) : null);
      const open = (tail?.user || applicationTurns && tail?.system?.origin === "application") && !tail.assistant ? tail : null;
      if (requireOpenTurn && !open) return null;
      const thinkingOnly = role === "thinking" && !open && at && tail &&
        !tail.system && !tail.user && !tail.assistant && !tail.commentary?.length &&
        tail.thinking?.some((message) => message.at === createdAt.toISOString());
      const turnId = target?.turnId || open?.turnId || (thinkingOnly ? tail.turnId : await transaction.nextTurnId());
      await transaction.appendMessage(turnId, {
        role, text: messageText, messageId: id, at: createdAt.toISOString(),
        ...(["assistant", "commentary", "thinking"].includes(role) && normalizeNullableText(outputId) ? { outputId: normalizeNullableText(outputId) } : {}),
        ...(role === "user" ? { attachments, turnMetadata } : {}),
        ...(data !== undefined ? { data: structuredClone(data) } : {})
      });
      return transaction.readTurn(turnId);
    });
  }

  // The first turn whose submitted (user or application) message has this ID.
  async function findSubmittedTurn(scope, messageId) {
    const id = normalizeNullableText(messageId);
    if (!id) return null;
    return storage.read(scope, async (transaction) => {
      const submitted = turn => hasMessages(turn) && (turn.user || turn.system)?.messageId === id ? turn : null;
      // readable-check: allow method-probe - optional operation: a storage transaction may find a message's turn directly
      if (typeof transaction.findMessageTurnId === "function") {
        const turnId = await transaction.findMessageTurnId(id);
        if (!turnId) return null;
        const turn = submitted(await transaction.readTurn(turnId));
        if (turn) return turn;
      }
      for (const turnId of await transaction.listTurnIds()) {
        const turn = submitted(await transaction.readTurn(turnId));
        if (turn) return turn;
      }
      return null;
    });
  }

  // The turn whose reply (its first assistant message) has this ID.
  async function findAssistantTurn(scope, messageId) {
    const id = normalizeNullableText(messageId);
    if (!id) return null;
    return storage.read(scope, async (transaction) => {
      const answered = turn => hasMessages(turn) && turn.assistant?.messageId === id ? turn : null;
      // readable-check: allow method-probe - optional operation: a storage transaction may find a message's turn directly
      if (typeof transaction.findMessageTurnId === "function") {
        const turnId = await transaction.findMessageTurnId(id);
        return turnId ? answered(await transaction.readTurn(turnId)) : null;
      }
      for (const turnId of await transaction.listTurnIds()) {
        const turn = answered(await transaction.readTurn(turnId));
        if (turn) return turn;
      }
      return null;
    });
  }

  const conversationMessageIdExists = (scope, messageId) => storage.read(scope, (transaction) => transaction.hasMessage(normalizeNullableText(messageId)));

  const writeConversationUserMessage = (scope, input) => append(scope, "user", input);

  const writeConversationAssistantMessage = (scope, input) => append(scope, "assistant", input);

  const writeConversationCommentaryMessage = (scope, input) => append(scope, "commentary", input);

  const writeConversationThinkingMessage = (scope, input) => append(scope, "thinking", input);

  const writeConversationSystemMessage = (scope, input) => append(scope, "system", input);

  async function upsertConversationAssistantMessage(scope, { turnId = "", text = "" } = {}) {
    const messageText = normalizeNullableText(text);
    if (!messageText) return null;
    return storage.write(scope, async (transaction) => {
      const id = normalizeNullableText(turnId);
      await transaction.replaceAssistant(id, { role: "assistant", text: messageText, at: new Date(clock()).toISOString() });
      return transaction.readTurn(id);
    });
  }

  return Object.freeze({
    readConversationLog,
    findSubmittedTurn,
    findAssistantTurn,
    readConversationLogPage,
    conversationMessageIdExists,
    writeConversationUserMessage,
    writeConversationAssistantMessage,
    writeConversationCommentaryMessage,
    writeConversationThinkingMessage,
    writeConversationSystemMessage,
    upsertConversationAssistantMessage
  });
}

/**
 * The turns a message or presentation page chooses among, oldest first: those holding messages and,
 * for presentation, no completed envelope. With the transaction's optional listTurnFacts() a page
 * reads only the turns it returns; without it, every turn is read once.
 * @param {object} transaction
 * @param {boolean} presentation
 */
async function shownTurns(transaction, presentation) {
  const shown = fact => fact.hasMessages && !(presentation && fact.completedEnvelope);
  // readable-check: allow method-probe - optional operation: a storage transaction may list each turn's page facts without copying it
  if (typeof transaction.listTurnFacts === "function") {
    return { facts: (await transaction.listTurnFacts()).filter(shown), read: ids => Promise.all(ids.map(id => transaction.readTurn(id))) };
  }
  const turns = (await Promise.all((await transaction.listTurnIds()).map(id => transaction.readTurn(id)))).filter(hasMessages);
  const byId = new Map(turns.map(turn => [turn.turnId, turn]));
  return { facts: turns.map(conversationTurnFacts).filter(shown), read: async ids => ids.map(id => byId.get(id)) };
}

/**
 * What a page read chooses a turn by, from the turn as readTurn returns it. A storage transaction's
 * optional listTurnFacts() returns exactly these for every turn, in listTurnIds order, without
 * copying any.
 * @param {object} turn
 */
export function conversationTurnFacts(turn) {
  return {
    turnId: turn.turnId,
    roles: CONVERSATION_LOG_PAGE_ROLES.filter(role => turn[role]),
    hasMessages: hasMessages(turn),
    completedEnvelope: isCompletedEnvelopeTurn(turn)
  };
}

export function hasMessages(turn) {
  return Boolean(turn && (turn.system || turn.user || turn.assistant || turn.commentary?.length || turn.thinking?.length));
}

// Only the future server-owned application response marker identifies a private carrier.
export function isCompletedEnvelopeTurn(turn) {
  return turn?.metadata?.runtime?.origin === "application" && turn.metadata.runtime.completedEnvelope === true;
}
