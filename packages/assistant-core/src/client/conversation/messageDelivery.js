import { reactive, toRaw, toValue, watch } from "vue";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { useJskitText } from "../i18n.js";
import { failureText } from "./failureText.js";

const { t } = useJskitText();

function turnMatchesOptimisticMessage(turn = {}, optimistic = {}) {
  const authored = optimistic.origin === "application" ? turn.system : turn.user;
  const canonicalMessageId = normalizeText(authored?.messageId);
  const optimisticMessageId = normalizeText(optimistic.id);
  if (canonicalMessageId && optimisticMessageId) {
    return canonicalMessageId === optimisticMessageId;
  }
  if (normalizeText(authored?.text) !== optimistic.text) {
    return false;
  }
  const userAtMs = Date.parse(String(authored?.at || ""));
  return Number.isFinite(userAtMs) && userAtMs >= optimistic.createdAtMs - 5000;
}

// An accepted send answers with the conversation route's receipt whichever settles it first: the route's own answer,
// the message's transcript turn or an accept() made before the answer came, the last two from what they know.
function acceptedReceipt(messageId, turnId) {
  return { ok: true, status: "accepted", messageId, ...(turnId ? { turnId } : {}) };
}

function unmatchedOptimisticMessages(turns = [], optimisticMessages = [], { receiptsOnly = false } = {}) {
  const conversationTurns = Array.isArray(turns) ? turns : [];
  const matchedTurnIndexes = new Set();
  return (Array.isArray(optimisticMessages) ? optimisticMessages : []).filter((message) => {
    const turnIndex = conversationTurns.findIndex((turn, index) => (
      !matchedTurnIndexes.has(index) && turnMatchesOptimisticMessage(turn, message) &&
      (!receiptsOnly || message.status === "accepted" ||
        (message.origin === "application" ? turn.system : turn.user)?.receipt !== false)
    ));
    if (turnIndex < 0) {
      return true;
    }
    matchedTurnIndexes.add(turnIndex);
    return false;
  });
}

/**
 * One delivery state per conversation. The caller owns transport and receipts; the shared assistant element renders
 * pending, failed and uncertain turns. A delivery made without `deliver` takes one with each `send()`.
 * @param {{ deliver?: (payload: object) => unknown }} [options]
 */
function createAssistantMessageDelivery({ deliver: defaultDeliver } = {}) {
  const state = reactive({ messages: [], sending: false });
  const acceptanceCallbacks = new WeakMap();
  let deliveryTail = null;
  let pendingSends = new Map();

  function find(messageId) {
    return state.messages.find((message) => message.id === messageId) || null;
  }

  function remove(messageId) {
    state.messages = state.messages.filter((message) => message.id !== messageId);
  }

  function reconcile(turns) {
    const unmatched = unmatchedOptimisticMessages(turns, state.messages, { receiptsOnly: true });
    const retained = new Set(unmatched.map(message => message.id));
    for (const message of state.messages) {
      if (!retained.has(message.id)) accept(message.id);
    }
    state.messages = unmatched;
  }

  function turns(savedTurns = []) {
    const shown = [
      ...savedTurns.map(turn => {
        const message = state.messages.find(message => message.status !== "accepted" &&
          turnMatchesOptimisticMessage(turn, message) &&
          (message.origin === "application" ? turn.system : turn.user)?.receipt === false);
        if (!message) return turn;
        const pending = optimisticTurn(message);
        return { ...turn, optimistic: pending.optimistic, ...(pending.system ? { system: pending.system } : {}) };
      })
    ];
    // Pending and uncertain messages follow the saved history. A failed message
    // never reached the conversation, so it keeps its own time: newer saved turns
    // and the working indicator stay below it instead of looking blocked by it.
    for (const message of unmatchedOptimisticMessages(savedTurns, state.messages)) {
      const turn = optimisticTurn(message);
      const later = message.status !== "failed" ? -1 : shown.findIndex(saved => !saved.optimistic &&
        Date.parse((saved.user || saved.system)?.at || "") > message.createdAtMs);
      if (later < 0) shown.push(turn);
      else shown.splice(later, 0, turn);
    }
    return shown;
  }

  function optimisticTurn(message) {
    const role = message.origin === "application" ? "system" : "user";
    const authored = {
      attachments: message.attachments,
      at: message.createdAt,
      messageId: message.id,
      role,
      text: message.text
    };
    const status = message.status === "uncertain" ? {
      role: "system", text: t("jskit.assistant.delivery.notConfirmed"),
      delivery: { messageId: message.id, error: message.error, checking: message.checking === true }
    } : null;
    return {
      optimistic: { error: message.error, id: message.id, status: message.status,
        ...(message.status === "pending" && message.waiting ? { waiting: message.waiting } : {}),
        ...(message.cancelling ? { cancelling: true } : {}), ...(message.cancelError ? { cancelError: message.cancelError } : {}) },
      turnId: message.id,
      [role]: authored,
      ...(status ? { system: role === "system" ? { ...authored, ...status, text: `${authored.text}\n\n${status.text}` } : status } : {})
    };
  }

  async function send(payload, {
    messageId = crypto.randomUUID(),
    deliver = defaultDeliver,
    isCurrent = () => true,
    receiptTurns = null,
    onAccepted,
    uncertainOnError = false,
    queue = false
  } = {}) {
    if ((state.sending && !queue) || pendingSends.has(messageId) || find(messageId)?.status === "uncertain" ||
        find(messageId)?.cancelling || (!normalizeText(payload?.message) && !payload?.displayAttachments?.length)) return false;
    if (typeof deliver !== "function") throw new TypeError("Message delivery requires a deliver function.");
    const snapshot = JSON.parse(JSON.stringify(payload));
    const previous = find(messageId);
    const acknowledge = previous && acceptanceCallbacks.get(toRaw(previous)) || onAccepted;
    const ownerPendingSends = pendingSends;
    const current = () => pendingSends === ownerPendingSends && isCurrent();
    const predecessor = deliveryTail;
    const knownUncertain = new Set(state.messages.filter(entry => entry.status === "uncertain").map(entry => entry.id));
    const settled = Promise.withResolvers();
    deliveryTail = settled.promise;
    ownerPendingSends.set(messageId, settled);
    const now = new Date();
    const message = {
      attachments: snapshot.displayAttachments || [],
      createdAt: now.toISOString(),
      createdAtMs: now.getTime(),
      error: "",
      id: messageId,
      payload: snapshot,
      status: "pending",
      text: String(snapshot.displayMessage || snapshot.message || "").trim()
    };
    if (typeof acknowledge === "function") acceptanceCallbacks.set(message, acknowledge);
    state.messages = [...state.messages.filter((entry) => entry.id !== messageId), message];
    state.sending = true;
    let stopReceipt;
    try {
      if (predecessor) await predecessor;
      if (!current()) return false;
      // A queued message cancelled while it waited is never delivered.
      if (find(messageId)?.cancelling) return false;
      if (uncertainOnError && state.messages.some(entry => entry.id !== messageId && entry.status === "uncertain" && !knownUncertain.has(entry.id))) {
        fail(messageId, t("jskit.assistant.delivery.checkPrevious"));
        return false;
      }
      let receipt;
      if (receiptTurns !== null) {
        receipt = Promise.withResolvers();
        settled.receipt = receipt;
        stopReceipt = watch([current, () => toValue(receiptTurns)], ([isCurrent, turns]) => {
          const receiptTurn = turns?.find(turn => turn.user?.messageId === messageId && turn.user.receipt !== false);
          if (!isCurrent) receipt.resolve(false);
          else if (receiptTurn) receipt.resolve(acceptedReceipt(messageId, receiptTurn.turnId));
        }, { immediate: true });
      }
      const submitted = deliver({ ...snapshot, messageId });
      const response = await (receipt ? Promise.race([submitted, receipt.promise]) : submitted);
      if (!current()) return false;
      if (response === false || response?.ok === false) {
        fail(messageId, response?.error || t("jskit.assistant.delivery.notSent"), response?.status === "uncertain" ? "uncertain" : "failed");
      } else {
        accept(messageId);
      }
      return response;
    } catch (error) {
      if (!current()) return false;
      if (find(messageId)?.status === "accepted") return acceptedReceipt(messageId);
      fail(messageId, error, uncertainOnError || error?.status === "uncertain" ? "uncertain" : "failed");
      throw error;
    } finally {
      // readable-check: allow optional-call - optional operation: a send without receiptTurns starts no receipt watcher
      stopReceipt?.();
      ownerPendingSends.delete(messageId);
      if (pendingSends === ownerPendingSends) {
        state.sending = ownerPendingSends.size > 0;
        if (!state.sending) deliveryTail = null;
      }
      settled.resolve();
    }
  }

  function fail(messageId, error, status = "failed") {
    const message = find(messageId);
    if (message && message.status !== "accepted") {
      // A server or client error renders in the active language; its English is the fallback.
      const text = error && typeof error === "object" ? failureText(error) : "";
      message.error = String(text || error?.message || error || t("jskit.assistant.delivery.notSent")).trim();
      message.status = status;
    }
  }

  function accept(messageId) {
    const message = find(messageId);
    if (message) { message.status = "accepted"; message.error = ""; }
    pendingSends.get(messageId)?.receipt?.resolve(acceptedReceipt(messageId));
    if (message) {
      const entry = toRaw(message);
      const acknowledge = acceptanceCallbacks.get(entry);
      acceptanceCallbacks.delete(entry);
      // readable-check: allow optional-call - optional operation: a message restored from history has no acceptance callback
      acknowledge?.();
    }
  }

  // Explains why a pending message is held locally, or clears that reason.
  function wait(messageId, reason = "") {
    const message = find(messageId);
    if (message?.status === "pending") message.waiting = String(reason || "").trim();
  }

  function rejectUnsent(messageId, error) {
    if (find(messageId)?.status !== "uncertain") return false;
    fail(messageId, error);
    return true;
  }

  function restoreUncertain(request, savedTurns = []) {
    const messageId = normalizeText(request?.messageId);
    if (!messageId || savedTurns.some(turn => (turn.user || turn.system)?.messageId === messageId &&
        (turn.user || turn.system).receipt !== false) ||
        find(messageId)?.status === "accepted") return false;
    if (!find(messageId)) {
      const payload = JSON.parse(JSON.stringify({ message: request.text || "", displayAttachments: request.attachments || [] }));
      const createdAt = request.at || new Date().toISOString();
      state.messages = [...state.messages, { id: messageId, payload, text: payload.message, origin: request.origin,
        attachments: payload.displayAttachments, createdAt, createdAtMs: Date.parse(createdAt),
        status: "uncertain", error: "" }];
    }
    // The server's English stays the fallback when its sentence has no translation.
    const error = request.error
      ? failureText({ message: request.error, messageCode: request.errorMessageCode, messageParams: request.errorMessageParams,
        ...(request.stopped ? { stopped: request.stopped } : {}) })
      : "";
    fail(messageId, error || t("jskit.assistant.delivery.unconfirmed"), "uncertain");
    pendingSends.get(messageId)?.receipt?.resolve({ ok: false, status: "uncertain", error: request.error });
    return true;
  }

  // Cancel of a pending, uncertain or failed message waits for the server: the
  // message stays, shown as cancelling, until the caller removes it on the
  // server's agreement or reports that the server could not be reached.
  function cancel(messageId) {
    const message = find(messageId);
    if (!message || message.status === "accepted" || message.cancelling) return false;
    message.cancelling = true;
    message.cancelError = "";
    return true;
  }

  function cancelFailed(messageId, error = "") {
    const message = find(messageId);
    if (!message) return;
    message.cancelling = false;
    message.cancelError = String(error || t("jskit.assistant.delivery.cancelUnreachable")).trim();
  }

  // Only a message that never reached the conversation returns to the draft.
  function edit(messageId, draft = "") {
    const message = find(messageId);
    if (message?.status !== "failed" || message.cancelling) return null;
    remove(messageId);
    return draftWithRestoredMessage(message.text, draft);
  }

  function resend(messageId, { queue = false } = {}) {
    const message = find(messageId);
    if (message?.status !== "failed") return false;
    return send(message.payload, { messageId, queue });
  }

  function reset() {
    deliveryTail = null;
    for (const pending of pendingSends.values()) {
      pending.receipt?.resolve(false);
      pending.resolve();
    }
    pendingSends = new Map();
    state.messages = [];
    state.sending = false;
  }

  return { accept, cancel, cancelFailed, edit, find, reconcile, remove, resend, reset, restoreUncertain, rejectUnsent, send, state, turns, wait };
}

// The composer text after a failed or cancelled message returns to it: the
// message leads unless the draft already starts with it.
function draftWithRestoredMessage(text = "", draft = "") {
  return !draft || draft.startsWith(text) ? draft || text : `${text}\n\n${draft}`;
}

export { createAssistantMessageDelivery, draftWithRestoredMessage, failureText, unmatchedOptimisticMessages };
export { retainAssistantConversation } from "./retainedConversation.js";
