import { codexAppServerTurnStatusIsSuccessfulComplete, codexAppServerTurnStatusIsProviderFailure } from "./codexTurnState.js";
import { CODEX_APP_SERVER_DETACHED_TURN_TIMEOUT_MS, createCodexAppServerDetachedTurnWatcher } from "./codexDetachedTurn.js";
import { prepareCodexAppServerConversationThread } from "./codexConversationTurns.js";
import { codexAppServerDeliveredTurn, sendCodexAppServerPrompt } from "./codexProviderTurns.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

function ignoreDetachedConversationEvent() {}

export async function acquireCodexAppServerDetachedThread(provider, requestedThreadId, threadSettings, input = {}) {
  let thread = null;
  if (requestedThreadId) {
    thread = await provider.resumeThread(requestedThreadId, threadSettings);
  }
  if (!thread) {
    thread = await provider.startThread({
      ...threadSettings,
      ...(input.ephemeral === true ? { ephemeral: true } : {})
    });
  }
  return thread;
}

export function codexAppServerDetachedThreadId(thread, requestedThreadId) {
  const threadId = normalizeText(thread.id || thread.response?.thread?.id || requestedThreadId);
  if (!threadId) {
    throw new Error("Codex app-server did not return a detached chat thread id.");
  }
  return threadId;
}

export async function dispatchCodexAppServerDetachedTurn({ provider, prompt, threadId }, authorized) {
  const delivery = await sendCodexAppServerPrompt({ provider, prompt, threadId }, authorized);
  return { delivery, ...codexAppServerDeliveredTurn(delivery) };
}

export async function runDetachedCodexAppServerTurn({
  provider,
  threadId,
  timeoutMs,
  onEvent: emitDetachedEvent,
  onFailure
} = {}, operation) {
  const watcher = createCodexAppServerDetachedTurnWatcher(provider, threadId, {
    onEvent: (classification) => {
      emitDetachedEvent({
        classification,
        threadId,
        turnId: classification.turnId,
        type: "notification"
      });
    },
    timeoutMs
  });
  const waitForResult = watcher.wait();
  void waitForResult.catch(() => null);
  const throwWatcherFailure = async (fallbackError, status = "", {
    waitForDetail = false
  } = {}) => {
    if (waitForDetail) {
      watcher.failAfterDetailGrace(fallbackError);
    } else {
      watcher.failNow(fallbackError);
    }
    const error = await waitForResult.then(
      () => fallbackError,
      (watcherError) => watcherError
    );
    throw await onFailure(error, status);
  };
  const { delivery, status, turnId } = await operation(throwWatcherFailure);
  watcher.setTurnId(turnId);
  emitDetachedEvent({
    status,
    threadId,
    turnId,
    type: "turn"
  });
  if (codexAppServerTurnStatusIsProviderFailure(status)) {
    const error = new Error(codexAppServerDeliveredTurn(delivery).error || `Codex app-server turn ${status}.`);
    await throwWatcherFailure(error, status, {
      waitForDetail: true
    });
  }
  if (codexAppServerTurnStatusIsSuccessfulComplete(status)) {
    await watcher.completeNow(status);
  }
  let result = null;
  try {
    result = await waitForResult;
  } catch (error) {
    throw await onFailure(error, status);
  }
  return result;
}

/**
 * A detached conversation: one prompt on a resumed or fresh native thread, watched until its turn completes.
 * A run carrying an executionProfile is refused: a Helper runs as a scoped turn (runScopedTurn).
 * @param {object} dependencies
 * @param {object} dependencies.conversationPreparation The application's conversation preparation.
 * @param {import("./codexConversations.js").CodexConversationResult} dependencies.codexAppServerConversationResult
 * @param {import("./codexConversations.js").CodexConversationContextReader} dependencies.codexAppServerConversationContext
 * @param {string} dependencies.errorPrefix
 */
export function createCodexDetachedConversation({
  conversationPreparation,
  codexAppServerConversationResult,
  codexAppServerConversationContext,
  errorPrefix
}) {
  async function runDetachedCodexAppServerConversation(sessionId, input = {}, options = {}) {
    // A helper runs as a scoped turn now: a detached run with an executionProfile is refused before anything is
    // admitted, started or written, never run as an ordinary turn with tools.
    if (input.executionProfile !== undefined && input.executionProfile !== null) {
      return codexAppServerConversationResult(() => {
        throw Object.assign(new Error("Detached Codex helper turns were removed. Run a helper as a scoped turn (runScopedTurn)."), {
          code: `${errorPrefix}codex_detached_helper_removed`, messageCode: "assistant.codex.detachedHelperRemoved", messageParams: {}
        });
      });
    }
    const preparation = conversationPreparation.detached(sessionId, input);
    const { admission } = preparation;
    if (admission.ok === false) return admission;
    try {
      return await codexAppServerConversationResult(async () => {
        const unavailable = preparation.result;
        if (unavailable) return unavailable;
        const prompt = preparation.prompt;
        const context = await codexAppServerConversationContext(sessionId, input, options);
        if (context.ok === false) return context;
        const { provider } = context;
        const emitDetachedEvent = options.onEvent || ignoreDetachedConversationEvent;
        const execution = preparation.execution(context);
        const threadSettings = await prepareCodexAppServerConversationThread(
          provider, execution.threadPreparation, conversationPreparation.isolation
        );
        const requestedThreadId = normalizeText(input.threadId || input.codexSessionId);
        const thread = await acquireCodexAppServerDetachedThread(provider, requestedThreadId, threadSettings, input);
        const threadId = codexAppServerDetachedThreadId(thread, requestedThreadId);
        emitDetachedEvent({ threadId, type: "thread" });
        const requestedTimeoutMs = Number(input.timeoutMs || 0);
        let turnId = "";
        const result = await runDetachedCodexAppServerTurn({
          provider, threadId, onEvent: emitDetachedEvent,
          timeoutMs: requestedTimeoutMs > 0 ? requestedTimeoutMs : CODEX_APP_SERVER_DETACHED_TURN_TIMEOUT_MS,
          onFailure: (error, status) => execution.failure(error, status)
        }, async failDispatch => {
          let dispatched;
          try {
            dispatched = await dispatchCodexAppServerDetachedTurn({ provider, prompt, threadId }, execution.authorized);
          } catch (error) {
            await failDispatch(error);
          }
          turnId = dispatched.turnId;
          return dispatched;
        });
        emitDetachedEvent({ status: result.status || "completed", text: result.text,
          threadId, turnId: result.turnId || turnId, type: "completed" });
        return { ok: true, text: result.text, threadId, turnId: result.turnId || turnId };
      });
    } finally {
      admission.release();
    }
  }

  return Object.freeze({ runDetachedCodexAppServerConversation });
}

/** @typedef {ReturnType<typeof createCodexDetachedConversation>} CodexDetachedConversation */
